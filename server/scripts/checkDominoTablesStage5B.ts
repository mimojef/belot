/**
 * checkDominoTablesStage5B — Етап 5Б на Домино: маси и чакални в паметта (dominoWaitingRoomsStore + изгледи + порт за участие).
 *
 *   [1]  Създаване: само от потребител; 2 и 4 играча; всички комбинации на настройките; невалидни/недоверени заявки; гласова резервация; лимит на масите; дублирано създаване
 *   [2]  Само 2 или 4 играча, без отбори, без ботове, без случайни маси: структура на API, статична проверка, старт само при точно запълнена маса
 *   [3]  Сядане: ред на проверките; заключена/премахната/пълна/изтекла; дублирано членство; КОНКУРЕНТНИ присъединявания (точно един печели последното място при всеки ред на пристигане)
 *   [4]  Автоматичен старт: претенция в СЪЩАТА стъпка като последното сядане (2 и 4 играча); без втора претенция; ръчна маса не стартира сама
 *   [5]  Ръчен старт: само създателят, само при пълна маса и ръчен режим; двойно натискане; живият старт заключва масата
 *   [6]  Премахване на седнал играч: само създателят, само ръчен старт, не себе си; забрана за ТАЗИ маса (сядане, право, покана); лимит; повторна команда
 *   [7]  Напускане: обикновен участник освобождава мястото; създателят закрива масата; повторни команди; освободеният сяда другаде
 *   [8]  Изглед и връщане: излизане от изгледа и затваряне на връзката пазят мястото; reconnectMember; списък без скрити данни; чужди профили не отвличат място
 *   [9]  Срок за изчакване: точна граница, закъснял таймер, изтекла маса не стартира, без въртене при жив старт, възстановяване след прекратен старт
 *   [10] Живот на претенцията: claim → hold → release / abort / finalize; един matchId; двойно финализиране; задържаният старт блокира всичко; reconnect остава позволен
 *   [11] Защита между игри и допустимост: порт за участие (твърд ред), fail-closed, освобождаване без наказание (D1), търсач за обратната посока, преграда за платени мачове по подразбиране
 *   [12] Бариера и спиране: затворена бариера отказва създаване/сядане/старт; безопасните действия остават; shutdown
 *   [13] Известия: ред и съдържание; грешка/повторно влизане от получател; без известия при отказ
 *   [14] Модел-базиран (fuzz) тест: случайни последователности от всички действия; инварианти на индекси, състав, срок, претенции и поток от известия
 *   [15] Изолация и документация: чисти модули, без часовник/случайност/логове/база, без отбори/ботове/финанси, нищо не е свързано със сървъра; раздел 40
 *
 * Пускане: npm run check:domino-tables-stage5b (от папка server). Без база, без мрежа, без реален часовник.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join as joinPath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TABLE_WAIT_MINUTES } from '../src/tables/tableWaitTimeout.js'
import {
  DOMINO_ROOM_ERROR_MESSAGES,
  DOMINO_TURN_SECONDS_OPTIONS,
  DOMINO_WAITING_ROOM_LIMITS,
  checkDominoCrossGame,
  createDominoParticipationCheck,
  createDominoWaitingRoomsStore,
  findDominoWaitingCommitment,
  toDominoRoomListView,
  toDominoRoomListViews,
  type DominoParticipationCheck,
  type DominoRoomFailure,
  type DominoStartClaim,
  type DominoTableRequest,
  type DominoWaitingRoomEvent,
} from '../src/games/domino/tables/index.js'
import { C, P, create, createClock, describeEvent, join, makeCtx, memberIds, request, table, type Ctx } from './dominoTablesTestRig.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка ───────────────────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

/** Очаква успех и стеснява типа. */
function good<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assertions += 1
  assert.ok(result.ok === true, `expected success, got ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}

/** Очаква отказ с точния код (и съобщение от таблицата на хранилището, ако е негов код). */
function bad(result: { ok: boolean }, code: string): DominoRoomFailure {
  assertions += 1
  const failure = result as DominoRoomFailure
  assert.ok(failure.ok === false, `expected refusal ${code}, got success`)
  assert.equal(failure.code, code, `expected ${code}, got ${failure.code}`)
  const known = (DOMINO_ROOM_ERROR_MESSAGES as Record<string, string>)[code]
  if (known !== undefined) assert.equal(failure.message, known, `message of ${code}`)
  return failure
}

function noTrace(ctx: Ctx, before: ReturnType<Ctx['store']['stats']>, label: string): void {
  eq(ctx.store.stats(), before, `${label}: a refusal changes nothing`)
  eq(ctx.take(), [], `${label}: a refusal emits no event`)
}

// ── [1] Създаване ───────────────────────────────────────────────────────────

await check('[1] създаване: само от потребител; 2 и 4 играча; всички комбинации; невалидни и недоверени заявки; гласова резервация; лимит; дублиране', () => {
  const empty = makeCtx()
  eq(empty.store.listRooms(), [], 'a fresh store holds no tables: nothing is seeded, generated or random')
  eq(empty.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 })

  // Всички комбинации на настройките от 5А: 2 × 2 × 2 × 5 × 5 = 200.
  let combinations = 0
  for (const capacity of [2, 4] as const) for (const startMode of ['manual', 'auto'] as const) for (const locked of [false, true]) {
    for (const turnSeconds of DOMINO_TURN_SECONDS_OPTIONS) for (const waitMinutes of TABLE_WAIT_MINUTES) {
      const ctx = makeCtx()
      const created = good(create(ctx, 1, { capacity, startMode, locked, turnSeconds, waitMinutes })).room
      eq([created.capacity, created.startMode, created.locked, created.turnSeconds, created.waitMinutes, created.entryFee], [capacity, startMode, locked, turnSeconds, waitMinutes, 5000])
      eq(created.expiresAt, ctx.clock.now() + waitMinutes * 60_000, 'the deadline runs from creation')
      eq(created.createdAt, ctx.clock.now())
      eq(created.creatorProfileId, P(1))
      eq(created.members, [{ profileId: P(1), displayName: 'Player 1', avatarUrl: null, connectionId: C(1), joinedAt: ctx.clock.now() }], 'the creator is the only member, in seat order 1')
      eq(created.authorizedProfileIds, locked ? [P(1)] : [], 'only a locked table records the right to sit; it starts with the creator')
      eq([created.removedProfileIds, created.startState, created.startMatchId, created.voiceEnabled, created.voiceTableId], [[], 'idle', null, false, null])
      ok(Object.isFrozen(created) && Object.isFrozen(created.members) && Object.isFrozen(created.members[0]) && Object.isFrozen(created.authorizedProfileIds), 'the snapshot is frozen: the caller never holds internal state')
      eq(ctx.store.stats(), { rooms: 1, seatedProfiles: 1, boundConnections: 1, expiryTimers: 1 })
      eq(ctx.take(), ['created:p1'])
      combinations += 1
    }
  }
  eq(combinations, 2 * 2 * 2 * 5 * 4)
  eq(good(create(makeCtx(), 1)).room.turnSeconds, 15, 'the default turn time is 15 s')

  // Дублирано създаване: същият профил (нова връзка) и същата връзка (друг профил) — без следа.
  const ctx = makeCtx()
  const first = good(create(ctx, 1)).room
  ctx.take()
  const before = ctx.store.stats()
  bad(ctx.store.createRoom({ connectionId: 'other', profileId: P(1), displayName: 'x', avatarUrl: null, request: request() }), 'domino_room_duplicate_member')
  bad(ctx.store.createRoom({ connectionId: C(1), profileId: P(9), displayName: 'x', avatarUrl: null, request: request() }), 'domino_room_duplicate_member')
  noTrace(ctx, before, 'duplicate creation')
  eq(ctx.store.getRoomByProfileId(P(1))?.id, first.id)

  // Невалидни заявки — отказ без следа, без тихо коригиране.
  const valid = request()
  const invalid: Array<[string, unknown, string | null]> = [
    ['capacity 3', { ...valid, capacity: 3 }, 'capacity'], ['capacity 1', { ...valid, capacity: 1 }, 'capacity'], ['capacity 5', { ...valid, capacity: 5 }, 'capacity'],
    ['capacity "2"', { ...valid, capacity: '2' }, 'capacity'], ['capacity missing', { ...valid, capacity: undefined }, 'capacity'],
    ['teams', { ...valid, teams: true }, 'teams'], ['teamMode', { ...valid, teamMode: '2v2' }, 'teamMode'], ['random', { ...valid, random: true }, 'random'],
    ['matchmaking', { ...valid, matchmaking: true }, 'matchmaking'], ['botCount', { ...valid, botCount: 1 }, 'botCount'], ['players', { ...valid, players: ['x'] }, 'players'],
    ['entryFee 50', { ...valid, entryFee: 50 }, 'entryFee'], ['entryFee string', { ...valid, entryFee: '5000' }, 'entryFee'],
    ['startMode missing', { ...valid, startMode: undefined }, 'startMode'], ['startMode other', { ...valid, startMode: 'random' }, 'startMode'],
    ['turnSeconds 7', { ...valid, turnSeconds: 7 }, 'turnSeconds'], ['waitMinutes 7', { ...valid, waitMinutes: 7 }, 'waitMinutes'],
    ['waitMinutes missing — no table without a deadline', { ...valid, waitMinutes: undefined }, 'waitMinutes'], ['waitMinutes null', { ...valid, waitMinutes: null }, 'waitMinutes'],
    ['locked string', { ...valid, locked: 'yes' }, 'locked'], ['voiceEnabled number', { ...valid, voiceEnabled: 1 }, 'voiceEnabled'],
    ['null', null, null], ['array', [], null], ['string', 'x', null], ['number', 5, null],
  ]
  for (const [label, value, field] of invalid) {
    const failure = bad(ctx.store.createRoom({ connectionId: 'cx', profileId: 'px', displayName: 'x', avatarUrl: null, request: value as DominoTableRequest }), 'domino_room_invalid_request')
    eq(failure.field, field, `${label}: names the field`)
  }
  noTrace(ctx, before, 'invalid requests')
  // Недоверена структура: Proxy и аксесор НЕ изпълняват чужд код.
  let foreign = 0
  const proxy = new Proxy({ ...valid }, { get: () => { foreign += 1; return undefined }, ownKeys: () => { foreign += 1; return [] }, getOwnPropertyDescriptor: () => { foreign += 1; return undefined }, has: () => { foreign += 1; return false } })
  bad(ctx.store.createRoom({ connectionId: 'cx', profileId: 'px', displayName: 'x', avatarUrl: null, request: proxy }), 'domino_room_invalid_request')
  const accessor = { ...valid }
  Object.defineProperty(accessor, 'capacity', { enumerable: true, get() { foreign += 1; return 2 } })
  bad(ctx.store.createRoom({ connectionId: 'cx', profileId: 'px', displayName: 'x', avatarUrl: null, request: accessor }), 'domino_room_invalid_request')
  eq(foreign, 0, 'foreign code (Proxy trap, getter) never ran')
  // Неправилни идентификатори и данни за участника.
  for (const bogus of [{ profileId: '' }, { profileId: 'p'.repeat(129) }, { connectionId: '' }, { connectionId: 5 as unknown as string }, { displayName: 5 as unknown as string }, { avatarUrl: 5 as unknown as string }]) {
    bad(ctx.store.createRoom({ connectionId: 'cx', profileId: 'px', displayName: 'x', avatarUrl: null, request: valid, ...bogus }), 'domino_room_invalid_request')
  }
  noTrace(ctx, before, 'invalid identifiers')

  // Гласова маса (Етап 5Г): резервацията е ВЪТРЕ в хранилището (порт); без порт, при отказ, грешка или невалиден отговор стая с глас не се създава автоматично; масата без глас не резервира нищо.
  const noPort = makeCtx({ voice: false })
  bad(create(noPort, 1, { voiceEnabled: true }), 'domino_room_voice_unavailable')
  eq(noPort.store.stats().rooms, 0)
  const voice = makeCtx()
  voice.voice.mode = 'refuse'
  // Отказът на услугата носи НЕЙНОТО съобщение и код (клиентът различава капацитет от VIP), под кода на масата.
  const refusedVoice = create(voice, 1, { voiceEnabled: true }) as DominoRoomFailure
  eq([refusedVoice.ok, refusedVoice.code, refusedVoice.voiceCode, refusedVoice.message], [false, 'domino_room_voice_unavailable', 'voice_chat_capacity_reached', 'Гласовите маси са заети.'])
  voice.voice.mode = 'throw'
  bad(create(voice, 1, { voiceEnabled: true }), 'domino_room_voice_unavailable')
  eq(voice.errors.length, 1, 'a throwing voice port is reported, never propagated')
  voice.voice.mode = 'bad-shape'
  bad(create(voice, 1, { voiceEnabled: true }), 'domino_room_voice_unavailable')
  voice.voice.mode = 'bad-id'
  bad(create(voice, 1, { voiceEnabled: true }), 'domino_room_voice_unavailable')
  eq(voice.voice.aborted, ['v'.repeat(129)], 'an unusable reservation is returned, never left holding a slot')
  eq(voice.store.stats().rooms, 0)
  voice.voice.mode = 'ok'
  const withVoice = good(create(voice, 1, { voiceEnabled: true }, 'v1')).room
  eq([withVoice.voiceEnabled, withVoice.voiceTableId], [true, 'v1'])
  const plain = makeCtx()
  good(create(plain, 1))
  eq(plain.voice.reserved, [], 'a table without voice reserves nothing')

  // Лимит на чакащите маси (структурна граница на паметта); освободено място връща възможността.
  const limited = makeCtx({ limits: { maxRooms: 3 } })
  for (let i = 1; i <= 3; i += 1) good(create(limited, i))
  bad(create(limited, 4), 'domino_room_limit_reached')
  good(limited.store.leaveRoom(C(2)))
  good(create(limited, 4))
  eq(DOMINO_WAITING_ROOM_LIMITS, { maxRooms: 500, maxRemovedProfiles: 64, maxAuthorizedProfiles: 64 }, 'the default limits (removed/authorized: as the one-table-per-game limits of the other games)')
})

// ── [2] 2 или 4 играча, без отбори, ботове и случайни маси ───────────────────

await check('[2] само 2 или 4 играча, без отбори, без ботове, без случайни маси: структура на API; старт само при точно запълнена маса', () => {
  const ctx = makeCtx()
  eq(Object.keys(ctx.store).sort(), [
    'abortStart', 'authorizeProfile', 'clearDeferredClose', 'closeAllWaiting', 'createRoom', 'detachConnection', 'expireIfDue', 'finalizeStart', 'getRoomByConnectionId', 'getRoomById', 'getRoomByProfileId', 'holdStart',
    'joinRoom', 'kickMember', 'leaveRoom', 'leaveRoomByProfile', 'listRooms', 'reconnectMember', 'releaseProfile', 'releaseStartHold', 'retryAutoStart', 'shutdown', 'startRoom', 'stats',
  ].sort(), 'the whole surface: no way to add a bot, form a team, fill a table or open a random one')
  // 4-местна маса: нито ръчен, нито автоматичен старт с 2 или 3 играчи; старт само при точно 4.
  for (const startMode of ['manual', 'auto'] as const) {
    const four = makeCtx()
    const { id } = table(four, { capacity: 4, startMode }, 3)
    eq(four.store.getRoomById(id)?.startState, 'idle', `${startMode}: 3 of 4 never starts`)
    bad(four.store.startRoom(C(1)), startMode === 'manual' ? 'domino_room_not_full' : 'domino_room_not_manual')
    bad(four.store.retryAutoStart(id), startMode === 'manual' ? 'domino_room_not_manual' : 'domino_room_not_full')
    const last = good(join(four, id, 4))
    eq(four.store.getRoomById(id)?.members.length, 4)
    if (startMode === 'auto') eq(last.start?.profileIds, [P(1), P(2), P(3), P(4)], 'auto: exactly four players')
    else {
      eq(last.start, null)
      eq(good(four.store.startRoom(C(1))).start.profileIds.length, 4, 'manual: exactly four players')
    }
  }
  // 2-местна маса: старт при 2; първият участник сам никога не стартира.
  const two = makeCtx()
  const created = good(create(two, 1, { capacity: 2, startMode: 'manual' })).room
  bad(two.store.startRoom(C(1)), 'domino_room_not_full')
  good(join(two, created.id, 2))
  eq(good(two.store.startRoom(C(1))).start.capacity, 2)
  // Членовете са само реални участници: всяко сядане изисква профил и връзка; няма място без тях.
  for (const bogus of [{ profileId: '' }, { connectionId: '' }, { roomId: '' }]) {
    const fresh = makeCtx()
    const room = good(create(fresh, 1)).room
    bad(fresh.store.joinRoom({ roomId: room.id, connectionId: C(2), profileId: P(2), displayName: 'x', avatarUrl: null, ...bogus }), 'domino_room_invalid_request')
    eq(fresh.store.getRoomById(room.id)?.members.length, 1)
  }
  // Липсват идентичности на участник извън профил: всеки член на всяка маса има профил и (докато е свързан) връзка.
  for (const room of two.store.listRooms()) for (const member of room.members) ok(member.profileId.length > 0 && (member.connectionId === null || member.connectionId.length > 0))
})

// ── [3] Сядане и конкурентни присъединявания ─────────────────────────────────

await check('[3] сядане: ред на проверките; заключена/премахната/пълна/изтекла; дублирано членство; конкурентни присъединявания — точно един печели', () => {
  const ctx = makeCtx()
  const created = good(create(ctx, 1, { capacity: 4 })).room
  ctx.take()
  const joined = good(join(ctx, created.id, 2))
  eq(memberIds(joined.room), [P(1), P(2)], 'seat order = order of arrival')
  eq(joined.start, null, 'a manual table does not start by itself')
  eq(ctx.take(), ['joined:p2'])
  eq(ctx.store.getRoomByConnectionId(C(2))?.id, created.id)
  eq(ctx.store.getRoomByProfileId(P(2))?.id, created.id)

  // Дублирано членство.
  const before = ctx.store.stats()
  bad(join(ctx, created.id, 2, 'new'), 'domino_room_duplicate_member')           // същият профил, друга връзка
  bad(join(ctx, created.id, 3, C(2)), 'domino_room_duplicate_member')            // същата връзка, друг профил
  const other = good(create(ctx, 5)).room
  ctx.take()
  bad(join(ctx, created.id, 5), 'domino_room_duplicate_member')                  // седнал на друга маса
  bad(join(ctx, other.id, 2), 'domino_room_duplicate_member')                    // седнал тук, опит за друга
  bad(join(ctx, 'missing', 6), 'domino_room_not_found')
  bad(ctx.store.joinRoom({ roomId: created.id, connectionId: C(6), profileId: P(6), displayName: 5 as unknown as string, avatarUrl: null }), 'domino_room_invalid_request')
  eq(ctx.store.stats().rooms, before.rooms + 1)
  ctx.take()

  // Ред на проверките (по-ранният отказ печели): дублиране → премахнат → пълна → жив старт → заключена → допустимост.
  const order = makeCtx()
  const t = table(order, { capacity: 2, locked: true }, 1)
  ok(order.store.authorizeProfile(t.id, P(2)))
  good(join(order, t.id, 2))
  order.take()
  bad(join(order, t.id, 2, 'x'), 'domino_room_duplicate_member')                 // дублиране пред пълна
  bad(join(order, t.id, 3), 'domino_room_full')                                  // пълна пред заключена (3 няма право)
  const lockedOnly = makeCtx()
  const lt = table(lockedOnly, { capacity: 4, locked: true }, 1)
  bad(join(lockedOnly, lt.id, 2), 'domino_room_locked')
  lockedOnly.state.verdict = () => ({ ok: false, code: 'x', message: 'y' })
  lockedOnly.calls.length = 0
  bad(join(lockedOnly, lt.id, 2), 'domino_room_locked')
  eq(lockedOnly.calls, [], 'a locked refusal comes before the participation check')
  ok(lockedOnly.store.authorizeProfile(lt.id, P(2)))
  eq(bad(join(lockedOnly, lt.id, 2), 'x').message, 'y', 'a participation refusal passes through unchanged, after every structural check')

  // Конкурентни присъединявания: 5 кандидата за 1 свободно място — при ВСЕКИ ред на пристигане печели точно първият, останалите получават „пълна“.
  const orders: number[][] = []
  const permute = (head: number[], rest: number[]): void => { if (rest.length === 0) { orders.push(head); return } rest.forEach((value, index) => permute([...head, value], rest.filter((_, other) => other !== index))) }
  permute([], [2, 3, 4, 5])
  eq(orders.length, 24)
  for (const arrival of orders) {
    const race = makeCtx()
    const target = good(create(race, 1, { capacity: 2, startMode: 'manual' })).room.id
    const results = arrival.map((i) => join(race, target, i))
    eq(results.map((result) => result.ok), [true, false, false, false], `arrival ${arrival.join(',')}: only the first wins`)
    results.slice(1).forEach((result) => bad(result, 'domino_room_full'))
    eq(memberIds(race.store.getRoomById(target)), [P(1), P(arrival[0]!)])
    eq(race.store.stats(), { rooms: 1, seatedProfiles: 2, boundConnections: 2, expiryTimers: 1 }, 'the losers left no trace (and the table keeps its single deadline timer)')
  }
  // Същото при автоматичен старт: победителят получава претенцията; никой друг.
  for (const arrival of orders) {
    const race = makeCtx()
    const target = good(create(race, 1, { capacity: 2, startMode: 'auto' })).room.id
    const results = arrival.map((i) => join(race, target, i))
    eq(results.map((result) => result.ok), [true, false, false, false])
    eq(results.slice(1).map((result) => (result as DominoRoomFailure).code), ['domino_room_full', 'domino_room_full', 'domino_room_full'], 'a full auto table refuses as full')
    ok(good(results[0]!).start !== null && good(results[0]!).start!.profileIds[1] === P(arrival[0]!))
  }
  // Свободно място при 4 играча: четирима кандидати на 3 места — точно 3 успяват.
  const wide = makeCtx()
  const target = good(create(wide, 1, { capacity: 4, startMode: 'manual' })).room.id
  eq([2, 3, 4, 5, 6].map((i) => join(wide, target, i).ok), [true, true, true, false, false])
  eq(wide.store.getRoomById(target)?.members.length, 4)
})

// ── [4] Автоматичен старт ───────────────────────────────────────────────────

await check('[4] автоматичен старт: претенцията е в СЪЩАТА стъпка като последното сядане (2 и 4 играча); без втора претенция; ръчната маса не стартира сама', () => {
  const two = makeCtx()
  const t = table(two, { capacity: 2, startMode: 'auto', turnSeconds: 20, waitMinutes: 10 }, 1)
  eq(two.store.stats().expiryTimers, 1)
  two.take()
  const last = good(join(two, t.id, 2))
  const claim = last.start!
  ok(claim !== null, 'the last seat of an auto table returns the start claim')
  eq([claim.roomId, claim.trigger, claim.creatorProfileId, claim.capacity, claim.entryFee, claim.turnSeconds, claim.startMode, claim.voiceTableId, claim.profileIds, claim.claimedAt],
    [t.id, 'auto', P(1), 2, 5000, 20, 'auto', null, [P(1), P(2)], two.clock.now()])
  ok(claim.claimId !== claim.matchId && claim.claimId.length > 0 && claim.matchId.length > 0, 'a claim id and a match id, distinct')
  ok(Object.isFrozen(claim) && Object.isFrozen(claim.profileIds), 'the claim is frozen evidence')
  eq([last.room.startState, last.room.startMatchId], ['starting', claim.matchId])
  eq(two.take(), ['joined:p2', 'start:idle>starting'])
  eq(two.store.stats().expiryTimers, 0, 'a live start suspends the deadline')
  // Втора претенция е невъзможна: нито ново сядане, нито повторен опит, нито ръчен старт.
  bad(join(two, t.id, 3), 'domino_room_full')
  bad(two.store.retryAutoStart(t.id), 'domino_room_start_pending')
  bad(two.store.startRoom(C(1)), 'domino_room_start_pending')
  eq(two.take(), [])

  // Четирима: претенция чак при четвъртия; първите трима не стартират.
  const fourVoice = makeCtx()
  const fv = good(create(fourVoice, 1, { capacity: 4, startMode: 'auto', voiceEnabled: true, entryFee: 10000 }, 'v9')).room
  const results = [2, 3, 4].map((i) => join(fourVoice, fv.id, i))
  eq(results.map((result) => (good(result).start === null ? 'wait' : 'claim')), ['wait', 'wait', 'claim'])
  const fourClaim = good(results[2]!).start!
  eq([fourClaim.capacity, fourClaim.profileIds, fourClaim.voiceTableId, fourClaim.entryFee], [4, [P(1), P(2), P(3), P(4)], 'v9', 10000])
  bad(join(fourVoice, fv.id, 5), 'domino_room_full')

  // Ръчна маса не стартира сама, дори пълна.
  const manual = makeCtx()
  const mt = table(manual, { capacity: 2, startMode: 'manual' }, 1)
  const full = good(join(manual, mt.id, 2))
  eq([full.start, full.room.startState, full.room.members.length], [null, 'idle', 2])
  eq(manual.take(), ['created:p1', 'joined:p2'])
  // Автоматична маса: ръчен старт е невалиден, дори от създателя.
  const auto = makeCtx()
  table(auto, { capacity: 4, startMode: 'auto' }, 2)
  bad(auto.store.startRoom(C(1)), 'domino_room_not_manual')
  bad(auto.store.retryAutoStart(good(create(auto, 9, { capacity: 2, startMode: 'manual' })).room.id), 'domino_room_not_manual')
})

// ── [5] Ръчен старт ─────────────────────────────────────────────────────────

await check('[5] ръчен старт: само създателят, само пълна маса и ръчен режим; двойно натискане; живият старт заключва масата', () => {
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 4, startMode: 'manual', waitMinutes: 15 }, 3)
  bad(ctx.store.startRoom(C(1)), 'domino_room_not_full')
  good(join(ctx, t.id, 4))
  bad(ctx.store.startRoom(C(2)), 'domino_room_not_host')   // не е създател
  bad(ctx.store.startRoom('nobody'), 'domino_room_not_found')
  ctx.take()
  const claim = good(ctx.store.startRoom(C(1))).start
  eq([claim.trigger, claim.profileIds, claim.roomId], ['manual', [P(1), P(2), P(3), P(4)], t.id])
  eq(ctx.take(), ['start:idle>starting'])
  // Двойно натискане и състезание: втората команда от създателя и командите на другите — всички отказани, без нова претенция.
  bad(ctx.store.startRoom(C(1)), 'domino_room_start_pending')
  bad(ctx.store.startRoom(C(3)), 'domino_room_start_pending')
  eq(ctx.store.getRoomById(t.id)?.startMatchId, claim.matchId, 'the original claim is untouched')
  eq(ctx.take(), [])
  // Живият старт заключва масата за всичко, което променя състава или срока.
  bad(ctx.store.leaveRoom(C(2)), 'domino_room_start_pending')
  bad(ctx.store.leaveRoom(C(1)), 'domino_room_start_pending')
  bad(ctx.store.kickMember(C(1), P(2)), 'domino_room_start_pending')
  bad(ctx.store.releaseProfile(P(3), 'commitment_conflict'), 'domino_room_start_pending')
  bad(join(ctx, t.id, 5), 'domino_room_full')
  eq(ctx.store.authorizeProfile(t.id, P(5)), false)
  eq(ctx.store.expireIfDue(t.id), false)
  eq(memberIds(ctx.store.getRoomById(t.id)), [P(1), P(2), P(3), P(4)])
  eq(ctx.take(), [])
  // Затворена връзка и връщане са позволени (съставът не се променя) — виж и [8].
  ctx.store.detachConnection(C(3))
  eq(ctx.store.reconnectMember('c3b', P(3))?.members[2]?.connectionId, 'c3b')
})

// ── [6] Премахване на седнал играч ──────────────────────────────────────────

await check('[6] премахване на седнал играч (D4): само създателят, само ръчен старт, не себе си; забрана за ТАЗИ маса; лимит; повторна команда', () => {
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 4, startMode: 'manual', locked: true }, 1)
  for (const i of [2, 3, 4]) { ok(ctx.store.authorizeProfile(t.id, P(i))); good(join(ctx, t.id, i)) }
  eq(ctx.store.getRoomById(t.id)?.authorizedProfileIds, [P(1), P(2), P(3), P(4)])
  ctx.take()
  bad(ctx.store.kickMember(C(2), P(3)), 'domino_room_not_host')                 // не-създател
  bad(ctx.store.kickMember(C(1), P(1)), 'domino_room_invalid_target')           // не себе си
  bad(ctx.store.kickMember(C(1), 'stranger'), 'domino_room_invalid_target')     // не е седнал
  bad(ctx.store.kickMember('nobody', P(2)), 'domino_room_not_found')
  eq(ctx.take(), [])
  const kicked = good(ctx.store.kickMember(C(1), P(3)))
  eq([kicked.member.profileId, memberIds(kicked.room), kicked.room.removedProfileIds], [P(3), [P(1), P(2), P(4)], [P(3)]])
  eq(kicked.room.authorizedProfileIds, [P(1), P(2), P(4)], 'a locked table: the right to sit is revoked too')
  eq(ctx.take(), ['left:p3:removed'])
  // Забраната важи за ТАЗИ маса: сядане, право за сядане (покана), повторно свързване; на други маси — свободен.
  bad(join(ctx, t.id, 3), 'domino_room_removed')
  eq(ctx.store.authorizeProfile(t.id, P(3)), false, 'an invitation cannot give the right back')
  eq(ctx.store.reconnectMember(C(3), P(3)), null, 'no seat to return to')
  eq(ctx.store.getRoomByProfileId(P(3)), null)
  eq(ctx.store.getRoomByConnectionId(C(3)), null)
  eq(ctx.store.stats().seatedProfiles, 3)
  const elsewhere = good(create(ctx, 3, { capacity: 2 })).room
  good(join(ctx, elsewhere.id, 7))
  ctx.take()
  // Повторна команда към вече премахнатия: невалидна цел, без събитие.
  bad(ctx.store.kickMember(C(1), P(3)), 'domino_room_invalid_target')
  eq(ctx.take(), [])
  // Автоматичен старт: премахване не е позволено (D4: само при ръчен старт).
  const auto = makeCtx()
  const at = table(auto, { capacity: 4, startMode: 'auto' }, 2)
  bad(auto.store.kickMember(C(1), P(2)), 'domino_room_removal_unavailable')
  eq(memberIds(auto.store.getRoomById(at.id)), [P(1), P(2)])
  // Лимит на премахнатите за една маса (като Свара): достигнат → отказ без промяна.
  const limited = makeCtx({ limits: { maxRemovedProfiles: 2 } })
  const lt = table(limited, { capacity: 4, startMode: 'manual' }, 1)
  for (const i of [2, 3]) { good(join(limited, lt.id, i)); good(limited.store.kickMember(C(1), P(i))) }
  good(join(limited, lt.id, 4))
  bad(limited.store.kickMember(C(1), P(4)), 'domino_room_removal_limit')
  eq(memberIds(limited.store.getRoomById(lt.id)), [P(1), P(4)])
  // Премахнатият може да седне на ДРУГА маса и да бъде отново седнал там — без следа тук.
  const free = good(create(limited, 2, { capacity: 2 })).room
  eq(memberIds(limited.store.getRoomById(free.id)), [P(2)])
})

// ── [7] Напускане ───────────────────────────────────────────────────────────

await check('[7] напускане: участникът освобождава мястото; създателят закрива масата; повторни команди; освободеният сяда другаде', () => {
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 4, startMode: 'manual', waitMinutes: 5 }, 3)
  ctx.take()
  const left = good(ctx.store.leaveRoom(C(2)))
  eq([left.closed, memberIds(left.room)], [false, [P(1), P(3)]])
  eq(ctx.take(), ['left:p2:left'])
  eq(ctx.store.getRoomByProfileId(P(2)), null)
  eq(ctx.store.getRoomByConnectionId(C(2)), null)
  // Повторна команда: няма място → отказ без събитие и без промяна.
  const before = ctx.store.stats()
  bad(ctx.store.leaveRoom(C(2)), 'domino_room_not_found')
  noTrace(ctx, before, 'a repeated leave')
  // Освободеното място е свободно за друг; напусналият може да седне другаде или обратно тук.
  good(join(ctx, t.id, 4))
  const other = good(create(ctx, 2, { capacity: 2 })).room
  eq(memberIds(ctx.store.getRoomById(other.id)), [P(2)])
  ctx.take()
  // Създателят напуска: масата се затваря, всички се освобождават без наказание (като Свара).
  const closed = good(ctx.store.leaveRoom(C(1)))
  eq(closed.closed, true)
  eq(memberIds(closed.room), [P(1), P(3), P(4)], 'the result shows the table as it was when closed')
  eq(ctx.take(), ['left:p1:left', 'left:p3:room_closed', 'left:p4:room_closed', 'closed:creator_left'])
  eq(ctx.store.getRoomById(t.id), null)
  eq(ctx.store.stats(), { rooms: 1, seatedProfiles: 1, boundConnections: 1, expiryTimers: 1 }, 'the closed table left no index and no timer (only the other table keeps its deadline)')
  for (const i of [1, 3, 4]) { eq(ctx.store.getRoomByProfileId(P(i)), null); eq(ctx.store.getRoomByConnectionId(C(i)), null) }
  bad(join(ctx, t.id, 5), 'domino_room_not_found')
  bad(ctx.store.leaveRoom(C(1)), 'domino_room_not_found')
  eq(ctx.take(), [])
  // Освободен след затваряне — сяда на друга маса и създава нова.
  good(join(ctx, other.id, 3))
  good(create(ctx, 4, { capacity: 2 }))
  // Затворена връзка НЕ е напускане (виж [8]); напускане по затворена връзка е невъзможно (няма връзка).
  const detached = makeCtx()
  const dt = table(detached, { capacity: 2 }, 2)
  detached.store.detachConnection(C(2))
  bad(detached.store.leaveRoom(C(2)), 'domino_room_not_found')
  eq(memberIds(detached.store.getRoomById(dt.id)), [P(1), P(2)])
})

// ── [8] Изглед и връщане ────────────────────────────────────────────────────

await check('[8] изглед и връщане: излизане от изгледа и затваряне на връзката пазят мястото; reconnectMember; списък без скрити данни; чужди профили не отвличат място', () => {
  const voiced = makeCtx()
  const v = good(create(voiced, 1, { capacity: 4, startMode: 'manual', locked: true, voiceEnabled: true, waitMinutes: 30 }, 'secret-voice-id')).room
  ok(voiced.store.authorizeProfile(v.id, P(2)))
  good(join(voiced, v.id, 2))
  // Седнал участник разглежда останалите маси: списъкът е само за четене и не променя мястото.
  const second = good(create(voiced, 5, { capacity: 2, startMode: 'auto' })).room
  const stats = voiced.store.stats()
  const list = toDominoRoomListViews(voiced.store.listRooms(), P(2))
  eq(list.map((view) => view.id), [v.id, second.id], 'every created table, in order of creation')
  eq(list.map((view) => view.viewer.seated), [true, false], 'the viewer is still seated while browsing')
  eq(voiced.store.stats(), stats, 'browsing the list changes nothing')
  eq(voiced.store.getRoomByProfileId(P(2))?.id, v.id)
  // Изгледът на масата за зрителя: „моята маса“, права на създателя.
  const forCreator = toDominoRoomListView(voiced.store.getRoomById(v.id)!, P(1))
  eq([forCreator.viewer.seated, forCreator.viewer.isCreator, forCreator.viewer.canStart, forCreator.viewer.canRemovePlayers, forCreator.state, forCreator.freeSeats], [true, true, false, true, 'waiting', 2])
  const forGuest = toDominoRoomListView(voiced.store.getRoomById(v.id)!, P(2))
  eq([forGuest.viewer.seated, forGuest.viewer.isCreator, forGuest.viewer.canStart, forGuest.viewer.canRemovePlayers, forGuest.viewer.authorized], [true, false, false, false, true])
  const forStranger = toDominoRoomListView(voiced.store.getRoomById(v.id)!, P(9))
  eq([forStranger.viewer.seated, forStranger.viewer.authorized, forStranger.viewer.removed], [false, false, false])
  const anonymous = toDominoRoomListView(voiced.store.getRoomById(v.id)!, null)
  eq([anonymous.viewer.seated, anonymous.viewer.authorized, anonymous.viewer.canStart], [false, false, false])
  // Списък без скрити данни: никакви връзки, права за сядане, премахнати профили, гласов идентификатор, претенция.
  const json = JSON.stringify(list)
  for (const secret of ['secret-voice-id', 'c1', 'c2', 'authorizedProfileIds', 'removedProfileIds', 'connectionId', 'startMatchId', 'matchId', 'claimId', 'voiceTableId']) {
    ok(!json.includes(secret), `the list view does not expose ${secret}`)
  }
  eq(list[0]!.voice, true)
  ok(Object.isFrozen(list) && Object.isFrozen(list[0]) && Object.isFrozen(list[0]!.players) && Object.isFrozen(list[0]!.viewer))

  // Затваряне на връзката пази мястото (по профил): капацитетът остава зает, редът и създателят се пазят.
  voiced.store.detachConnection(C(2))
  eq(voiced.store.getRoomByConnectionId(C(2)), null)
  eq(voiced.store.getRoomByProfileId(P(2))?.id, v.id)
  eq(voiced.store.getRoomById(v.id)?.members.map((member) => member.connectionId), [C(1), null], 'the seat is kept, only the connection is gone')
  eq(voiced.store.stats().seatedProfiles, 3, 'p1, p2 and p5 are still seated')
  // Мястото не се „заема“ повторно с нова връзка — само reconnectMember го връща (иначе дублирано членство).
  bad(join(voiced, v.id, 2, 'c2-new'), 'domino_room_duplicate_member')
  bad(voiced.store.createRoom({ connectionId: 'c2-new', profileId: P(2), displayName: 'x', avatarUrl: null, request: request() }), 'domino_room_duplicate_member')
  // Връщане в чакалнята: същото място, същият ред; идемпотентно; обновяване на страницата (нова връзка при още жива стара) измества старата.
  const returned = voiced.store.reconnectMember('c2-new', P(2))
  eq([returned?.id, memberIds(returned), returned?.members[1]?.connectionId], [v.id, [P(1), P(2)], 'c2-new'])
  eq(voiced.store.getRoomByConnectionId('c2-new')?.id, v.id)
  eq(voiced.store.reconnectMember('c2-new', P(2))?.id, v.id, 'idempotent')
  eq(voiced.store.reconnectMember('c2-newer', P(2))?.members[1]?.connectionId, 'c2-newer')
  eq(voiced.store.getRoomByConnectionId('c2-new'), null, 'the old connection lost access')
  bad(voiced.store.leaveRoom('c2-new'), 'domino_room_not_found')
  bad(voiced.store.kickMember('c2-new', P(1)), 'domino_room_not_found')
  eq(voiced.store.reconnectMember('', P(2)), null)
  eq(voiced.store.reconnectMember('c2-newer', ''), null)
  // Чужд профил не отвлича място: профил без място → null; връзка на ЧУЖДО място никога не се прехвърля.
  eq(voiced.store.reconnectMember('c9', P(9)), null)
  eq(voiced.store.reconnectMember(C(1), P(2)), null)
  eq(voiced.store.getRoomById(v.id)?.members.map((member) => member.connectionId), [C(1), 'c2-newer'], 'nothing moved')
  // Автоматичен старт не зависи от връзката на създателя: затворена връзка не пречи на запълването.
  voiced.store.detachConnection(C(5))
  const filled = good(join(voiced, second.id, 6))
  eq(filled.start?.profileIds, [P(5), P(6)], 'a table whose creator is offline still starts when it fills')
})

// ── [9] Срок за изчакване ───────────────────────────────────────────────────

await check('[9] срок за изчакване: точна граница; закъснял и ранен таймер; изтекла маса не стартира; без въртене при жив старт; възстановяване след прекратен старт', () => {
  // Точна граница: 1 ms преди срока масата е жива и приема играчи; точно в срока се затваря.
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 4, startMode: 'manual', waitMinutes: 5 }, 2)
  eq(ctx.store.getRoomById(t.id)?.expiresAt, ctx.clock.now() + 300_000, 'the deadline runs from creation, not from the last seat')
  ctx.take()
  ctx.clock.advance(299_999)
  eq(ctx.store.getRoomById(t.id)?.id, t.id)
  good(join(ctx, t.id, 3))
  ctx.take()
  ctx.clock.advance(1)
  eq(ctx.take(), ['left:p1:room_closed', 'left:p2:room_closed', 'left:p3:room_closed', 'closed:expired'])
  eq(ctx.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 }, 'the deadline freed every seat, index and timer')
  bad(join(ctx, t.id, 4), 'domino_room_not_found')
  good(create(ctx, 1, { capacity: 2 }))   // освободеният профил може да създаде нова маса
  // Няма маси без краен срок (решение на собственика от 25.12.2026) — всяка маса изтича най-късно след максималния срок, без изключения.
  const bounded = makeCtx()
  for (const [index, waitMinutes] of TABLE_WAIT_MINUTES.entries()) good(create(bounded, index + 1, { capacity: 4, waitMinutes }))
  eq(bounded.store.stats().expiryTimers, 4, 'one deadline timer per table, nothing else')
  bounded.clock.advance(Math.max(...TABLE_WAIT_MINUTES) * 60_000)
  eq(bounded.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 }, 'every table is gone at the longest deadline')
  // Прекъсване на връзката не е напускане: мястото се пази ТОЧНО до общия срок на масата, без отделен таймер за отсъствие.
  const absent = makeCtx()
  const at0 = table(absent, { capacity: 4, startMode: 'manual', waitMinutes: 10 }, 3).id
  absent.take()
  absent.store.detachConnection(C(2))
  absent.store.detachConnection(C(1))
  eq(absent.clock.pending(), 1, 'no absence timer: the only timer is the table deadline')
  absent.clock.advance(10 * 60_000 - 1)
  eq(memberIds(absent.store.getRoomById(at0)), [P(1), P(2), P(3)], 'the seats of the absent members are kept until the deadline')
  eq(absent.take(), [], 'nothing was announced while the table waited')
  absent.clock.advance(1)
  eq(absent.take(), ['left:p1:room_closed', 'left:p2:room_closed', 'left:p3:room_closed', 'closed:expired'], 'at the common deadline the table closes for everyone')
  // Независими срокове: изтича само дължимата маса.
  const two = makeCtx()
  const short = good(create(two, 1, { waitMinutes: 5 })).room.id
  const long = good(create(two, 2, { waitMinutes: 30 })).room.id
  two.clock.advance(5 * 60_000)
  eq([two.store.getRoomById(short), two.store.getRoomById(long)?.id], [null, long])

  // Закъснял таймер: срокът е минал, таймерът още не е изпълнен — всяко действие по масата го прилага синхронно; нищо не стартира след срока.
  const late = (build: (c: Ctx) => string) => {
    const c = makeCtx()
    const id = build(c)
    c.clock.jump(10 * 60_000)
    eq(c.store.getRoomById(id)?.id, id, 'the late timer has not run yet')
    c.take()
    return { c, id }
  }
  const fullManual = (c: Ctx): string => table(c, { capacity: 2, startMode: 'manual', waitMinutes: 10 }, 2).id
  const halfAuto = (c: Ctx): string => table(c, { capacity: 2, startMode: 'auto', waitMinutes: 10 }, 1).id
  const closedEvents = ['closed:expired']
  {
    const { c } = late(fullManual)
    bad(c.store.startRoom(C(1)), 'domino_room_expired')
    ok(c.take().includes(closedEvents[0]!), 'manual start of an expired full table is refused and the table closes')
    eq(c.store.stats().rooms, 0)
  }
  {
    const { c, id } = late(halfAuto)
    bad(join(c, id, 2), 'domino_room_expired')
    ok(c.take().includes('closed:expired'))
    eq([c.store.getRoomByProfileId(P(2)), c.store.stats().rooms], [null, 0], 'the last seat of an expired auto table does not start it')
  }
  {
    const { c, id } = late(fullManual)
    bad(c.store.leaveRoom(C(2)), 'domino_room_expired')
    eq(c.store.getRoomById(id), null)
  }
  {
    const { c } = late(fullManual)
    bad(c.store.kickMember(C(1), P(2)), 'domino_room_expired')
    eq(c.store.stats().rooms, 0)
  }
  {
    const { c, id } = late(fullManual)
    eq(c.store.authorizeProfile(id, P(3)), false)
    eq(c.store.stats().rooms, 0)
  }
  {
    const { c } = late(fullManual)
    eq(c.store.reconnectMember('c2b', P(2)), null, 'an expired table is not restored')
    eq(c.store.stats().rooms, 0)
  }
  {
    const { c, id } = late(halfAuto)
    bad(c.store.retryAutoStart(id), 'domino_room_expired')
  }
  {
    const { c, id } = late(fullManual)
    c.clock.runDue()          // таймерът най-накрая се изпълнява — вече няма какво да затваря
    eq(c.store.getRoomById(id), null)
    eq(c.clock.pending(), 0)
    eq(c.take().filter((line) => line === 'closed:expired').length, 1, 'closed exactly once')
  }
  // Ранно задействан таймер (разлика в часовниците): масата не изтича и таймерът се пре-планира, без да се върти.
  const early = makeCtx()
  const et = table(early, { capacity: 2, waitMinutes: 5 }, 1)
  for (let i = 0; i < 5; i += 1) { ok(early.clock.fireEarliest()); eq(early.store.getRoomById(et.id)?.id, et.id); eq(early.clock.pending(), 1) }

  // Жив старт спира срока: претендирана и задържана маса не изтича; без въртене на таймер.
  const live = makeCtx()
  const lt = table(live, { capacity: 2, startMode: 'manual', waitMinutes: 5 }, 2)
  const claim = good(live.store.startRoom(C(1))).start
  eq(live.clock.pending(), 0, 'a claim cancels the timer')
  live.clock.advance(10 * 60_000)
  eq(live.store.getRoomById(lt.id)?.startState, 'starting', 'a claimed table does not expire')
  // Всяко действие по претендирана маса с минал срок я намира жива: синхронната проверка на срока не я затваря.
  eq(live.store.expireIfDue(lt.id), false)
  bad(live.store.leaveRoom(C(2)), 'domino_room_start_pending')
  bad(live.store.kickMember(C(1), P(2)), 'domino_room_start_pending')
  bad(join(live, lt.id, 3), 'domino_room_full')
  eq(live.store.authorizeProfile(lt.id, P(3)), false)
  eq(live.store.reconnectMember('c2z', P(2))?.startState, 'starting', 'a returning member finds the table alive')
  good(live.store.holdStart(lt.id, claim.claimId))
  live.clock.advance(10 * 60_000)
  eq(live.store.getRoomById(lt.id)?.startState, 'held', 'a held table does not expire')
  eq(live.store.expireIfDue(lt.id), false)
  bad(live.store.leaveRoom('c2z'), 'domino_room_start_pending')
  eq(live.store.reconnectMember('c2y', P(2))?.startState, 'held')
  eq(live.clock.pending(), 0)
  live.take()
  // Задържан старт, доказано незаписан → маса отново чака; срокът вече е изтекъл → изтича веднага (без въртене).
  good(live.store.releaseStartHold(lt.id, claim.claimId))
  eq(live.clock.pending(), 1, 'the deadline is re-armed after the hold is released')
  eq(live.store.getRoomById(lt.id)?.startState, 'idle')
  live.clock.runDue()
  eq(live.take(), ['start:held>idle', 'left:p1:room_closed', 'left:p2:room_closed', 'closed:expired'])
  // Прекратен старт (abort) и срок, който още не е изтекъл: таймерът се възстановява с остатъка.
  const aborted = makeCtx()
  const at = table(aborted, { capacity: 2, startMode: 'manual', waitMinutes: 10 }, 2)
  aborted.clock.advance(4 * 60_000)
  const claimA = good(aborted.store.startRoom(C(1))).start
  aborted.clock.advance(3 * 60_000)
  good(aborted.store.abortStart(at.id, claimA.claimId))
  eq(aborted.clock.pending(), 1)
  aborted.clock.advance(3 * 60_000 - 1)
  eq(aborted.store.getRoomById(at.id)?.id, at.id)
  aborted.clock.advance(1)
  eq(aborted.store.getRoomById(at.id), null, 'the remaining 3 minutes were honoured from the original deadline')
  // Старт, финализиран след изтичане на срока по часовника: успява (срокът не засяга жив старт).
  const finalized = makeCtx()
  const fz = table(finalized, { capacity: 2, startMode: 'manual', waitMinutes: 5 }, 2)
  const claimF = good(finalized.store.startRoom(C(1))).start
  finalized.clock.advance(20 * 60_000)
  eq(good(finalized.store.finalizeStart(fz.id, claimF.claimId)).claim.matchId, claimF.matchId)
  eq(finalized.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 })
})

// ── [10] Живот на претенцията ───────────────────────────────────────────────

await check('[10] претенция за старт: claim → hold → release / abort / finalize; един matchId; двойно финализиране; задържаният старт блокира всичко; reconnect остава позволен', () => {
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 2, startMode: 'manual', waitMinutes: 15 }, 2)
  const c1 = good(ctx.store.startRoom(C(1))).start
  // Чужди/неверни претенции не променят нищо.
  bad(ctx.store.holdStart(t.id, 'nope'), 'domino_room_claim_mismatch')
  bad(ctx.store.abortStart('other-room', c1.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.finalizeStart(t.id, 'nope'), 'domino_room_claim_mismatch')
  bad(ctx.store.releaseStartHold(t.id, c1.claimId), 'domino_room_claim_mismatch')   // не е задържан
  eq(ctx.store.getRoomById(t.id)?.startState, 'starting')
  // abort: масата чака отново, срокът се възстановява; стара претенция вече не е валидна.
  good(ctx.store.abortStart(t.id, c1.claimId))
  eq([ctx.store.getRoomById(t.id)?.startState, ctx.store.getRoomById(t.id)?.startMatchId, ctx.store.stats().expiryTimers], ['idle', null, 1])
  bad(ctx.store.abortStart(t.id, c1.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.finalizeStart(t.id, c1.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.holdStart(t.id, c1.claimId), 'domino_room_claim_mismatch')
  // Нова претенция: нов claimId и НОВ matchId (прекратеният е мъртъв).
  const c2 = good(ctx.store.startRoom(C(1))).start
  ok(c2.claimId !== c1.claimId && c2.matchId !== c1.matchId)
  // hold: неясен резултат — същият matchId; не може да се прекрати (abort), само да се освободи или финализира.
  const held = good(ctx.store.holdStart(t.id, c2.claimId)).room
  eq([held.startState, held.startMatchId], ['held', c2.matchId])
  bad(ctx.store.holdStart(t.id, c2.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.abortStart(t.id, c2.claimId), 'domino_room_claim_mismatch')
  // Задържаният старт блокира всяка промяна на масата.
  ctx.take()
  bad(ctx.store.startRoom(C(1)), 'domino_room_start_pending')
  bad(ctx.store.retryAutoStart(t.id), 'domino_room_start_pending')
  bad(ctx.store.leaveRoom(C(2)), 'domino_room_start_pending')
  bad(ctx.store.leaveRoom(C(1)), 'domino_room_start_pending')
  bad(ctx.store.kickMember(C(1), P(2)), 'domino_room_start_pending')
  bad(ctx.store.releaseProfile(P(2), 'ineligible_at_start'), 'domino_room_start_pending')
  bad(join(ctx, t.id, 3), 'domino_room_full')
  eq([ctx.store.authorizeProfile(t.id, P(3)), ctx.store.expireIfDue(t.id)], [false, false])
  eq(ctx.take(), [])
  // reconnect и затваряне на връзка остават позволени (съставът не се променя) и пазят същия matchId.
  ctx.store.detachConnection(C(2))
  eq(ctx.store.reconnectMember('c2b', P(2))?.startMatchId, c2.matchId)
  // Доказано незаписан → освобождаване: масата чака отново; старата претенция е мъртва.
  good(ctx.store.releaseStartHold(t.id, c2.claimId))
  eq(ctx.store.getRoomById(t.id)?.startState, 'idle')
  bad(ctx.store.finalizeStart(t.id, c2.claimId), 'domino_room_claim_mismatch')
  eq(ctx.take(), ['start:held>idle'])
  // Доказано записан → финализиране: масата се затваря като 'started'; БЕЗ member_left (участниците преминават в мача); индексите са свободни.
  const c3 = good(ctx.store.startRoom(C(1))).start
  ctx.take()
  const done = good(ctx.store.finalizeStart(t.id, c3.claimId))
  eq([done.claim, memberIds(done.room), done.room.startMatchId], [c3, [P(1), P(2)], c3.matchId])
  eq(ctx.take(), ['closed:started'])
  eq(ctx.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 })
  // Двойно финализиране/прекратяване/задържане: всичко е отказано.
  bad(ctx.store.finalizeStart(t.id, c3.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.abortStart(t.id, c3.claimId), 'domino_room_claim_mismatch')
  bad(ctx.store.holdStart(t.id, c3.claimId), 'domino_room_claim_mismatch')
  eq(ctx.take(), [])
  // Участниците са свободни веднага: нова маса и сядане.
  const next = good(create(ctx, 1, { capacity: 2 })).room
  good(join(ctx, next.id, 2))
  // Финализиране направо от задържано състояние.
  const heldCtx = makeCtx()
  const ht = table(heldCtx, { capacity: 2, startMode: 'manual' }, 2)
  const hc = good(heldCtx.store.startRoom(C(1))).start
  good(heldCtx.store.holdStart(ht.id, hc.claimId))
  eq(good(heldCtx.store.finalizeStart(ht.id, hc.claimId)).claim.matchId, hc.matchId, 'a held start finalizes with the SAME match id')
  // Автоматична маса: след прекратен старт — ограничен нов опит със СЪЩИЯ състав и нов matchId.
  const auto = makeCtx()
  const aid = table(auto, { capacity: 2, startMode: 'auto' }, 1).id
  const a1 = good(join(auto, aid, 2)).start!
  good(auto.store.abortStart(aid, a1.claimId))
  const a2 = good(auto.store.retryAutoStart(aid)).start
  eq([a2.trigger, a2.profileIds, a2.matchId !== a1.matchId], ['auto', [P(1), P(2)], true])
  bad(auto.store.retryAutoStart(aid), 'domino_room_start_pending')
  // Претенция на една маса не засяга друга.
  const pair = makeCtx()
  const a = table(pair, { capacity: 2, startMode: 'manual' }, 2).id
  const bCreate = good(create(pair, 5, { capacity: 2, startMode: 'manual' })).room.id
  good(join(pair, bCreate, 6))
  const ca = good(pair.store.startRoom(C(1))).start
  const cb = good(pair.store.startRoom(C(5))).start
  bad(pair.store.finalizeStart(bCreate, ca.claimId), 'domino_room_claim_mismatch')
  bad(pair.store.abortStart(a, cb.claimId), 'domino_room_claim_mismatch')
  good(pair.store.finalizeStart(a, ca.claimId))
  eq(pair.store.getRoomById(bCreate)?.startMatchId, cb.matchId, 'the other table keeps its own claim')
})

// ── [11] Защита между игри, допустимост и освобождаване без наказание ────────

await check('[11] защита между игри и допустимост: порт за участие, твърд ред, fail-closed; освобождаване без наказание (D1); обратна посока; преграда за платени мачове по подразбиране', () => {
  // Продукционното поведение: без шева на тестовете НИЩО не може да се създаде или заеме (платени мачове — Етап 6); преградата е преди порта.
  const prod = makeCtx({ paid: false })
  const refusal = bad(create(prod, 1), 'domino_paid_matches_unavailable')
  eq(refusal.message, 'Игра на Домино с вход все още не е достъпна.')
  eq(prod.calls, [], 'the gate is consulted before the participation port')
  eq(prod.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 })
  // Порт, който казва „да“, не отваря преградата.
  prod.state.verdict = () => ({ ok: true })
  bad(create(prod, 1), 'domino_paid_matches_unavailable')
  // Предпазна мрежа за Етап 6: ако преградата се затвори, след като масата вече съществува, НИТО сядане, НИТО старт (ръчен или автоматичен) не минават.
  const net = makeCtx()
  const netManual = table(net, { capacity: 2, startMode: 'manual' }, 2)
  const netAuto = good(create(net, 5, { capacity: 2, startMode: 'auto' })).room.id
  const netOpen = good(create(net, 7, { capacity: 4, startMode: 'manual' })).room.id
  const autoClaim = good(join(net, netAuto, 6)).start!
  good(net.store.abortStart(netAuto, autoClaim.claimId))
  net.take()
  net.state.paid = undefined
  bad(net.store.startRoom(C(1)), 'domino_paid_matches_unavailable')
  bad(net.store.retryAutoStart(netAuto), 'domino_paid_matches_unavailable')
  bad(join(net, netOpen, 8), 'domino_paid_matches_unavailable')
  eq([net.store.getRoomById(netManual.id)?.startState, net.store.getRoomById(netAuto)?.startState, memberIds(net.store.getRoomById(netOpen))], ['idle', 'idle', [P(7)]], 'nothing started or seated')
  eq(net.take(), [], 'and nothing was emitted')
  net.state.paid = true
  good(net.store.startRoom(C(1)))   // със същата маса, щом преградата е отворена, стартът минава — отказът е бил заради преградата

  // Участие в друга игра: отказ с кода и местоположението за „Виж“; състоянието не се променя.
  const ctx = makeCtx()
  const room = table(ctx, { capacity: 4, startMode: 'manual' }, 1)
  const location = { gameType: 'x', kind: 'waiting_room', roomId: 'r9' }
  ctx.state.verdict = (input) => (input.profileId === P(2) ? { ok: false, code: 'cross_game_commitment_blocked', message: 'blocked', location } : { ok: true })
  ctx.calls.length = 0
  ctx.take()
  const before = ctx.store.stats()
  const blocked = bad(join(ctx, room.id, 2), 'cross_game_commitment_blocked')
  eq([blocked.message, blocked.location], ['blocked', location])
  eq(bad(ctx.store.createRoom({ connectionId: C(2), profileId: P(2), displayName: 'x', avatarUrl: null, request: request() }), 'cross_game_commitment_blocked').location, location)
  eq(ctx.calls, ['check:p2:5000', 'check:p2:5000'], 'the port is asked with the profile and the entry fee, right before the seat')
  noTrace(ctx, before, 'a cross-game refusal')
  // „Недостъпно“ и повреден порт → fail-closed (никога мълчаливо разрешение); грешката се докладва.
  ctx.state.verdict = () => { throw new Error('port down') }
  bad(join(ctx, room.id, 3), 'domino_room_unavailable')
  bad(create(ctx, 4), 'domino_room_unavailable')
  eq(ctx.errors.length, 2, 'a failing port is reported')
  for (const garbage of [undefined, null, 5, 'ok', {}, { ok: false }, { ok: false, code: 5, message: 'x' }, { ok: 'true' }]) {
    ctx.state.verdict = () => garbage as never
    bad(join(ctx, room.id, 3), 'domino_room_unavailable')
  }
  noTrace(ctx, before, 'a broken port')

  // Съставният порт: ред (преграда → друга игра → профил/ниво → ред от каталога → баланс → строг каталог) върху фалшив каталог.
  const calls: string[] = []
  const level = (fee: number) => ({ entryFee: fee, minLevel: 1, isEnabled: true, siteCommissionBps: 2500, commissionSource: 'override' as const })
  const makeCheck = (options: { cross?: () => ReturnType<Parameters<typeof checkDominoCrossGame>[0]>; levelOf?: (profileId: string) => number | null; balance?: boolean; paid?: boolean } = {}): DominoParticipationCheck => createDominoParticipationCheck({
    crossGame: (profileId) => { calls.push(`cross:${profileId}`); return options.cross === undefined ? { status: 'free' } : options.cross() },
    getPlayerLevel: (profileId) => { calls.push(`level:${profileId}`); return options.levelOf === undefined ? 3 : options.levelOf(profileId) },
    admission: {
      catalog: { getActiveLevel: (fee) => { calls.push(`strict:${fee}`); return level(fee) } },
      eligibility: { getRoom: (fee) => { calls.push(`room:${fee}`); return { stakeAmount: fee, minLevel: 1, isEnabled: true } }, hasEnoughBalance: (profileId, fee) => { calls.push(`balance:${profileId}:${fee}`); return options.balance !== false } },
    },
    ...(options.paid === false ? {} : { paidMatchesAvailable: true }),
  })
  eq(makeCheck()({ profileId: 'p1', entryFee: 5000 }), { ok: true })
  eq(calls, ['cross:p1', 'level:p1', 'room:5000', 'balance:p1:5000', 'strict:5000'], 'order: other game, level, catalog row, balance, strict level')
  calls.length = 0
  eq(makeCheck({ paid: false })({ profileId: 'p1', entryFee: 5000 }), { ok: false, code: 'domino_paid_matches_unavailable', message: 'Игра на Домино с вход все още не е достъпна.' })
  eq(calls, [], 'without the seam nothing is consulted: the gate is first')
  eq(makeCheck({ cross: () => ({ status: 'committed', location }) })({ profileId: 'p1', entryFee: 5000 }), { ok: false, code: 'cross_game_commitment_blocked', message: 'Вече участвате в друга игра. Напуснете я, преди да започнете нова.', location })
  eq(calls, ['cross:p1'], 'a commitment elsewhere is reported before the level and the balance')
  calls.length = 0
  for (const cross of [() => ({ status: 'unavailable' as const }), () => { throw new Error('boom') }, () => undefined as never, () => ({ status: 'maybe' }) as never, () => null as never]) {
    eq(makeCheck({ cross })({ profileId: 'p1', entryFee: 5000 }), { ok: false, code: 'cross_game_check_unavailable', message: 'Проверката за участие в друга игра не е възможна в момента. Опитай отново.' }, 'fail-closed')
  }
  eq(makeCheck({ levelOf: () => null })({ profileId: 'p1', entryFee: 5000 }), { ok: false, code: 'profile_not_found', message: 'Профилът не беше намерен.' })
  eq(makeCheck({ balance: false })({ profileId: 'p1', entryFee: 5000 }), { ok: false, code: 'private_room_insufficient_balance', message: 'Недостатъчен баланс за маса със залог 5000 жълтици.' })
  eq(checkDominoCrossGame(() => ({ status: 'free' }), 'p1'), { ok: true })
  // Съставният порт в хранилището: двете защити заедно (активен мач/маса другаде → отказ; недостатъчен баланс → отказ; иначе седнал).
  const wiredCheck = (balance: boolean, committed: boolean) => createDominoParticipationCheck({
    crossGame: () => (committed ? { status: 'committed', location } : { status: 'free' }),
    getPlayerLevel: () => 3,
    admission: { catalog: { getActiveLevel: (fee) => level(fee) }, eligibility: { getRoom: (fee) => ({ stakeAmount: fee, minLevel: 1, isEnabled: true }), hasEnoughBalance: () => balance } },
    paidMatchesAvailable: true,
  })
  const real = (verdict: DominoParticipationCheck) => createDominoWaitingRoomsStore({ clock: createClock(), createId: (() => { let n = 0; return () => `r${(n += 1)}` })(), isAdmissionOpen: () => true, checkParticipation: verdict, paidMatchesAvailable: true })
  const poor = real(wiredCheck(false, false))
  eq((poor.createRoom({ connectionId: 'c1', profileId: 'p1', displayName: 'x', avatarUrl: null, request: request() }) as DominoRoomFailure).code, 'private_room_insufficient_balance')
  const busy = real(wiredCheck(true, true))
  eq((busy.createRoom({ connectionId: 'c1', profileId: 'p1', displayName: 'x', avatarUrl: null, request: request() }) as DominoRoomFailure).code, 'cross_game_commitment_blocked')
  const fine = real(wiredCheck(true, false))
  eq(fine.createRoom({ connectionId: 'c1', profileId: 'p1', displayName: 'x', avatarUrl: null, request: request() }).ok, true)

  // Освобождаване без наказание (D1: активен мач/друга игра има приоритет; несъответствие при старта).
  const rel = makeCtx()
  const rt = table(rel, { capacity: 4, startMode: 'manual', locked: true }, 1)
  for (const i of [2, 3]) { ok(rel.store.authorizeProfile(rt.id, P(i))); good(join(rel, rt.id, i)) }
  rel.take()
  const released = good(rel.store.releaseProfile(P(2), 'commitment_conflict'))
  eq([released.closed, memberIds(released.room)], [false, [P(1), P(3)]])
  eq(rel.take(), ['left:p2:released:commitment_conflict'])
  eq(rel.store.getRoomByProfileId(P(2)), null)
  eq(rel.store.getRoomById(rt.id)?.removedProfileIds, [], 'a release is not a removal: no ban on this table')
  eq(rel.store.getRoomById(rt.id)?.authorizedProfileIds, [P(1), P(2), P(3)], 'the right to sit stays')
  good(create(rel, 2, { capacity: 2 }))                                      // свободен е да участва другаде
  bad(rel.store.releaseProfile(P(9), 'ineligible_at_start'), 'domino_room_not_found')
  rel.take()
  // Създателят, освободен от системата, закрива масата; останалите — без наказание.
  const gone = good(rel.store.releaseProfile(P(1), 'ineligible_at_start'))
  eq(gone.closed, true)
  eq(rel.take(), ['left:p1:released:ineligible_at_start', 'left:p3:room_closed', 'closed:creator_left'])
  // Обратната посока: търсач за общия списък на ангажиментите между игрите.
  const finder = makeCtx()
  const ft = table(finder, { capacity: 2 }, 1)
  const found = findDominoWaitingCommitment(finder.store, P(1))
  eq(found, { gameType: 'domino', kind: 'waiting_room', roomId: ft.id })
  ok(Object.isFrozen(found))
  eq(findDominoWaitingCommitment(finder.store, P(9)), null)
  good(finder.store.leaveRoom(C(1)))
  eq(findDominoWaitingCommitment(finder.store, P(1)), null)
})

// ── [12] Бариера и спиране ──────────────────────────────────────────────────

await check('[12] бариера и спиране: затворена бариера отказва създаване, сядане и старт; безопасните действия остават; повреден индикатор = затворена; shutdown', () => {
  const ctx = makeCtx()
  const manual = table(ctx, { capacity: 2, startMode: 'manual', waitMinutes: 10 }, 2)
  const auto = good(create(ctx, 5, { capacity: 2, startMode: 'auto' })).room.id
  const open = good(create(ctx, 7, { capacity: 4, startMode: 'manual', locked: true })).room.id
  const autoFull = good(join(ctx, auto, 6)).start!
  good(ctx.store.abortStart(auto, autoFull.claimId))
  ctx.take()
  ctx.state.open = false
  const before = ctx.store.stats()
  bad(create(ctx, 3), 'domino_room_unavailable')
  bad(join(ctx, open, 8), 'domino_room_unavailable')
  bad(ctx.store.startRoom(C(1)), 'domino_room_unavailable')
  bad(ctx.store.retryAutoStart(auto), 'domino_room_unavailable')
  noTrace(ctx, before, 'a closed barrier')
  // Безопасните действия остават: освобождаване на място, премахване, затваряне на връзка, връщане, изтичане, разрешаване на претенция.
  eq(ctx.store.reconnectMember('c2b', P(2))?.members[1]?.connectionId, 'c2b')
  ctx.store.detachConnection('c2b')
  ok(ctx.store.authorizeProfile(open, P(8)))
  good(ctx.store.leaveRoom(C(5)))                  // създателят на авто масата напуска → масата се затваря
  ctx.clock.advance(10 * 60_000)                   // изтичане на manual масата
  eq(ctx.store.getRoomById(manual.id), null, 'expiry keeps working behind a closed barrier')
  // Претенция, взета при отворена бариера, може да се разреши и при затворена (иначе масата би останала заключена завинаги).
  ctx.state.open = true
  const t = good(create(ctx, 20, { capacity: 2, startMode: 'manual' })).room.id
  good(join(ctx, t, 21))
  const claim = good(ctx.store.startRoom(C(20))).start
  ctx.state.open = false
  good(ctx.store.holdStart(t, claim.claimId))
  good(ctx.store.releaseStartHold(t, claim.claimId))
  const claim2 = (() => { ctx.state.open = true; const c = good(ctx.store.startRoom(C(20))).start; ctx.state.open = false; return c })()
  good(ctx.store.abortStart(t, claim2.claimId))
  ctx.state.open = true
  const claim3 = good(ctx.store.startRoom(C(20))).start
  ctx.state.open = false
  eq(good(ctx.store.finalizeStart(t, claim3.claimId)).claim.roomId, t, 'a started match can always be finalized')
  // Повреден индикатор (хвърля / не връща истински true) = затворена бариера.
  for (const broken of [() => { throw new Error('flag unavailable') }, () => undefined, () => 'yes', () => 1, () => null]) {
    const c = createDominoWaitingRoomsStore({ clock: createClock(), createId: () => 'x', isAdmissionOpen: broken as never, checkParticipation: () => ({ ok: true }), paidMatchesAvailable: true })
    bad(c.createRoom({ connectionId: 'c', profileId: 'p', displayName: 'x', avatarUrl: null, request: request() }), 'domino_room_unavailable')
  }
  // Спиране: таймерите се отменят, нови маси/сядания/стартове се отказват; напускането остава.
  const stop = makeCtx()
  const st = table(stop, { capacity: 4, startMode: 'manual', waitMinutes: 5 }, 2)
  good(create(stop, 5, { capacity: 2, startMode: 'manual', waitMinutes: 5 }))
  eq(stop.store.stats().expiryTimers, 2)
  stop.store.shutdown()
  eq([stop.store.stats().expiryTimers, stop.clock.pending()], [0, 0], 'shutdown cancels every timer')
  bad(create(stop, 9), 'domino_room_unavailable')
  bad(join(stop, st.id, 3), 'domino_room_unavailable')
  bad(stop.store.startRoom(C(1)), 'domino_room_unavailable')
  good(stop.store.leaveRoom(C(2)))
  stop.clock.advance(60 * 60_000)
  eq(stop.store.getRoomById(st.id)?.id, st.id, 'nothing expires after shutdown (no timer is re-armed)')
})

// ── [13] Известия ───────────────────────────────────────────────────────────

await check('[13] известия: ред и съдържание; грешка на получател не нарушава хранилището; повторно влизане от получател; замразени снимки', () => {
  const ctx = makeCtx()
  const t = table(ctx, { capacity: 2, startMode: 'auto' }, 1)
  good(join(ctx, t.id, 2))
  eq(ctx.events.map(describeEvent), ['created:p1', 'joined:p2', 'start:idle>starting'])
  const [created, joined, started] = ctx.events as [Extract<DominoWaitingRoomEvent, { type: 'room_created' }>, Extract<DominoWaitingRoomEvent, { type: 'member_joined' }>, Extract<DominoWaitingRoomEvent, { type: 'start_state_changed' }>]
  eq([created.room.members.length, created.room.startState], [1, 'idle'], 'a snapshot is the state at the time of the event, not a live view')
  eq([joined.member.profileId, joined.member.connectionId, joined.room.members.length, joined.room.startState], [P(2), C(2), 2, 'idle'])
  eq([started.from, started.to, started.room.startState], ['idle', 'starting', 'starting'])
  ok([created, joined, started].every((event) => Object.isFrozen(event.room) && Object.isFrozen(event.room.members)), 'event snapshots are frozen')
  // Грешка на получателя: действието успява, състоянието е съгласувано, грешките се докладват (по една на известие).
  const broken = makeCtx()
  broken.state.listener = () => { throw new Error('listener down') }
  const bt = good(create(broken, 1, { capacity: 2, startMode: 'auto' })).room
  const claim = good(join(broken, bt.id, 2)).start!
  eq(broken.store.getRoomById(bt.id)?.startMatchId, claim.matchId)
  eq(broken.errors.length, 3, 'one reported error per notification')
  good(broken.store.abortStart(bt.id, claim.claimId))
  // Грешка в самия обработчик на грешки не излиза навън.
  let counter = 0
  const stubborn = createDominoWaitingRoomsStore({
    clock: createClock(), createId: () => `s${(counter += 1)}`, isAdmissionOpen: () => true, checkParticipation: () => ({ ok: true }), paidMatchesAvailable: true,
    onEvent: () => { throw new Error('a') }, onError: () => { throw new Error('b') },
  })
  eq(stubborn.createRoom({ connectionId: 'c', profileId: 'p', displayName: 'x', avatarUrl: null, request: request() }).ok, true)
  // Повторно влизане: получателят вика хранилището по време на известието — вложеното действие е в реда след текущите, нищо не се губи и не се повтаря.
  const re = makeCtx()
  const seen: string[] = []
  re.state.listener = (event) => {
    seen.push(`${describeEvent(event)}|${re.store.getRoomById(event.room.id)?.members.length ?? 'gone'}`)
    if (event.type === 'member_joined' && event.member.profileId === P(3)) good(re.store.leaveRoom(C(3)))
  }
  const rt = table(re, { capacity: 4, startMode: 'manual' }, 2)
  good(join(re, rt.id, 3))
  eq(re.events.map(describeEvent), ['created:p1', 'joined:p2', 'joined:p3', 'left:p3:left'], 'the nested leave is delivered after the join, once')
  eq(seen, ['created:p1|1', 'joined:p2|2', 'joined:p3|3', 'left:p3:left|2'], 'the receiver sees the state settled by the operation that produced the event; the nested leave comes after it')
  eq(memberIds(re.store.getRoomById(rt.id)), [P(1), P(2)])
  // Затваряне: получателят вече не вижда масата.
  const closing = makeCtx()
  const lines: string[] = []
  closing.state.listener = (event) => { lines.push(`${describeEvent(event)}|${closing.store.getRoomById(event.room.id) === null ? 'gone' : 'present'}`) }
  table(closing, { capacity: 2 }, 2)
  good(closing.store.leaveRoom(C(1)))
  eq(lines.slice(-3), ['left:p1:left|gone', 'left:p2:room_closed|gone', 'closed:creator_left|gone'])
})

// ── [14] Модел-базиран (fuzz) тест ──────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let state = seed
  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

await check('[14] модел-базиран тест: случайни последователности от ВСИЧКИ действия; инварианти на индекси, състав, срок, претенции и поток от известия', () => {
  const PROFILES = 10
  const OPERATIONS = 2500
  const SEEDS = [11, 23, 37, 59, 71]
  const KNOWN = new Set(Object.keys(DOMINO_ROOM_ERROR_MESSAGES))
  const coverage = new Map<string, number>()
  const bump = (key: string): void => { coverage.set(key, (coverage.get(key) ?? 0) + 1) }
  let operations = 0

  for (const seed of SEEDS) {
    const rand = mulberry32(seed)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
    const ctx = makeCtx({ limits: { maxRooms: 6, maxRemovedProfiles: 3, maxAuthorizedProfiles: 6 } })
    const connectionOf = new Map<number, string>()
    const everConnections = new Set<string>()
    let generation = 0
    const connection = (i: number): string => {
      let current = connectionOf.get(i)
      if (current === undefined) { generation += 1; current = `f${i}-${generation}`; connectionOf.set(i, current); everConnections.add(current) }
      return current
    }
    const claims = new Map<string, DominoStartClaim>()
    const shadow = new Map<string, Set<string>>()
    ctx.state.listener = (event) => {
      bump(event.type === 'member_left' ? `event:left:${event.reason}` : event.type === 'room_closed' ? `event:closed:${event.reason}` : `event:${event.type}`)
      switch (event.type) {
        case 'room_created': shadow.set(event.room.id, new Set([event.room.creatorProfileId])); break
        case 'member_joined': { const set = shadow.get(event.room.id); ok(set !== undefined, 'a join to a table the stream never announced'); set!.add(event.member.profileId); break }
        case 'member_left': { const set = shadow.get(event.room.id); ok(set !== undefined && set.has(event.member.profileId), 'a leave of a member the stream never announced'); set!.delete(event.member.profileId); break }
        case 'room_closed': ok(shadow.delete(event.room.id), 'a close of a table the stream never announced'); break
        case 'start_state_changed': ok(shadow.has(event.room.id)); break
      }
    }
    const requireKnown = (result: { ok: boolean }, label: string): void => {
      bump(`${label}:${result.ok ? 'ok' : 'refused'}`)
      if (!result.ok) ok(KNOWN.has((result as DominoRoomFailure).code), `${label}: an unknown refusal code ${(result as DominoRoomFailure).code}`)
    }
    const invariants = (label: string): void => {
      const rooms = ctx.store.listRooms()
      const sitting = new Map<string, string>()
      const bound = new Map<string, string>()
      let members = 0
      let timers = 0
      for (const room of rooms) {
        ok(room.capacity === 2 || room.capacity === 4, `${label}: capacity`)
        ok(room.members.length >= 1 && room.members.length <= room.capacity, `${label}: occupancy ${room.members.length}/${room.capacity}`)
        ok(room.members.some((member) => member.profileId === room.creatorProfileId), `${label}: the creator is always seated (otherwise the table is closed)`)
        ok(new Set(room.members.map((member) => member.profileId)).size === room.members.length, `${label}: duplicate member`)
        for (const member of room.members) {
          ok(!sitting.has(member.profileId), `${label}: ${member.profileId} sits at two tables`)
          sitting.set(member.profileId, room.id)
          members += 1
          eq(ctx.store.getRoomByProfileId(member.profileId)?.id, room.id, `${label}: profile index`)
          if (member.connectionId !== null) {
            ok(!bound.has(member.connectionId), `${label}: one connection at two seats`)
            bound.set(member.connectionId, room.id)
            eq(ctx.store.getRoomByConnectionId(member.connectionId)?.id, room.id, `${label}: connection index`)
          }
          ok(!room.removedProfileIds.includes(member.profileId), `${label}: a removed profile is seated`)
          if (room.locked) ok(room.authorizedProfileIds.includes(member.profileId), `${label}: seated without the right to sit`)
        }
        ok(typeof room.expiresAt === 'number' && TABLE_WAIT_MINUTES.includes(room.waitMinutes), `${label}: every table has a deadline`)
        if (room.startState === 'idle') eq(room.startMatchId, null)
        else { eq(room.members.length, room.capacity, `${label}: a live start needs a full table`); ok(room.startMatchId !== null) }
        ok(room.removedProfileIds.length <= 3 && room.authorizedProfileIds.length <= 6, `${label}: per-table limits`)
        if (room.startState === 'idle') timers += 1
        eq([...(shadow.get(room.id) ?? new Set<string>())].sort(), room.members.map((member) => member.profileId).sort(), `${label}: the notification stream matches the table`)
      }
      eq(shadow.size, rooms.length, `${label}: the stream announced a table that is gone`)
      ok(rooms.length <= 6, `${label}: room limit`)
      for (let i = 1; i <= PROFILES; i += 1) if (!sitting.has(P(i))) eq(ctx.store.getRoomByProfileId(P(i)), null, `${label}: phantom profile index`)
      for (const id of everConnections) if (!bound.has(id)) eq(ctx.store.getRoomByConnectionId(id), null, `${label}: phantom connection index`)
      eq(ctx.store.stats(), { rooms: rooms.length, seatedProfiles: members, boundConnections: bound.size, expiryTimers: timers }, `${label}: counters and timers`)
    }

    for (let step = 0; step < OPERATIONS; step += 1) {
      operations += 1
      const i = 1 + Math.floor(rand() * PROFILES)
      const j = 1 + Math.floor(rand() * PROFILES)
      const roomIds = ctx.store.listRooms().map((room) => room.id)
      const someRoom = (): string => (rand() < 0.08 || roomIds.length === 0 ? 'missing' : pick(roomIds))
      const roll = rand()
      let label: string
      if (roll < 0.14) {
        label = 'create'
        const extra: Record<string, unknown> = { capacity: pick([2, 4]), startMode: pick(['manual', 'auto']), locked: rand() < 0.3 }
        extra.waitMinutes = pick(TABLE_WAIT_MINUTES)
        const result = ctx.store.createRoom({ connectionId: connection(i), profileId: P(i), displayName: `Player ${i}`, avatarUrl: null, request: request(extra) })
        requireKnown(result, label)
      } else if (roll < 0.36) {
        label = 'join'
        const roomId = someRoom()
        const result = ctx.store.joinRoom({ roomId, connectionId: connection(i), profileId: P(i), displayName: `Player ${i}`, avatarUrl: null })
        requireKnown(result, label)
        if (result.ok && result.start !== null) { ok(!claims.has(roomId)); claims.set(roomId, result.start); bump('claim:auto') }
      } else if (roll < 0.44) {
        label = 'leave'
        const result = ctx.store.leaveRoom(connection(i))
        requireKnown(result, label)
        if (result.ok && result.closed) bump('closed-by-leave')
      } else if (roll < 0.50) {
        label = 'kick'
        // Най-често създателят премахва някого от СОБСТВЕНАТА си маса (иначе случайни двойки почти никога не са валидни).
        const tables = ctx.store.listRooms()
        const table = tables.length > 0 && rand() < 0.7 ? pick(tables) : null
        const actor = table === null ? i : Number(table.creatorProfileId.slice(1))
        const target = table === null ? P(j) : pick(table.members).profileId
        requireKnown(ctx.store.kickMember(connection(actor), target), label)
      } else if (roll < 0.58) {
        label = 'start'
        const result = ctx.store.startRoom(connection(i))
        requireKnown(result, label)
        if (result.ok) { ok(!claims.has(result.room.id)); claims.set(result.room.id, result.start); bump('claim:manual') }
      } else if (roll < 0.62) {
        label = 'retry'
        const roomId = someRoom()
        const result = ctx.store.retryAutoStart(roomId)
        requireKnown(result, label)
        if (result.ok) { ok(!claims.has(roomId)); claims.set(roomId, result.start); bump('claim:retry') }
      } else if (roll < 0.72) {
        label = 'resolve'
        const live = [...claims.entries()]
        if (live.length > 0) {
          const [roomId, claim] = pick(live)
          const room = ctx.store.getRoomById(roomId)
          ok(room !== null && room.startState !== 'idle' && room.startMatchId === claim.matchId, 'a recorded live claim matches the table')
          const wrong = rand() < 0.2
          const claimId = wrong ? 'wrong' : claim.claimId
          const action = pick(['hold', 'abort', 'release', 'finalize'] as const)
          const result = action === 'hold' ? ctx.store.holdStart(roomId, claimId)
            : action === 'abort' ? ctx.store.abortStart(roomId, claimId)
              : action === 'release' ? ctx.store.releaseStartHold(roomId, claimId)
                : ctx.store.finalizeStart(roomId, claimId)
          requireKnown(result, `claim-${action}`)
          if (wrong) ok(!result.ok, 'a wrong claim id is never accepted')
          if (result.ok && action !== 'hold') claims.delete(roomId)
        } else label = 'resolve-none'
      } else if (roll < 0.76) {
        label = 'authorize'
        ctx.store.authorizeProfile(someRoom(), P(j))
      } else if (roll < 0.79) {
        label = 'release-profile'
        requireKnown(ctx.store.releaseProfile(P(i), pick(['commitment_conflict', 'ineligible_at_start'] as const)), label)
      } else if (roll < 0.85) {
        label = 'detach'
        const current = connectionOf.get(i)
        if (current !== undefined) { ctx.store.detachConnection(current); connectionOf.delete(i) }
      } else if (roll < 0.91) {
        label = 'reconnect'
        generation += 1
        const fresh = `f${i}-${generation}`
        everConnections.add(fresh)
        const previous = connectionOf.get(i)
        const room = ctx.store.reconnectMember(fresh, P(i))
        if (room !== null) { connectionOf.set(i, fresh); eq(room.members.find((member) => member.profileId === P(i))?.connectionId, fresh); ok(previous === undefined || ctx.store.getRoomByConnectionId(previous) === null, 'the old connection lost the seat'); bump('reconnect:ok') }
      } else if (roll < 0.94) {
        label = 'advance'
        ctx.clock.advance(pick([1_000, 60_000, 5 * 60_000, 20 * 60_000]))
      } else if (roll < 0.97) {
        label = 'jump'
        ctx.clock.jump(pick([60_000, 10 * 60_000, 31 * 60_000]))
      } else if (roll < 0.985) {
        label = 'run-due'
        ctx.clock.runDue()
      } else {
        label = 'expire'
        ctx.store.expireIfDue(someRoom())
      }
      // Претенциите на затворените маси се забравят (маса, която вече не съществува, няма претенция).
      for (const roomId of [...claims.keys()]) if (ctx.store.getRoomById(roomId) === null) claims.delete(roomId)
      invariants(`seed ${seed} step ${step} ${label}`)
    }
    // Нищо не надживява срока: след най-дългия срок остават само маси с жив старт (претенция/задържане), никога чакаща маса.
    ctx.clock.advance(31 * 60_000)
    ok(ctx.store.listRooms().every((room) => room.startState !== 'idle'), `seed ${seed}: a waiting table outlived the longest deadline`)
    ctx.store.shutdown()
    eq(ctx.clock.pending(), 0, `seed ${seed}: shutdown leaves no timer`)
  }
  eq(operations, SEEDS.length * OPERATIONS)
  // Покритие: всяко важно състояние е достигнато (иначе тестът не доказва нищо за него).
  for (const key of ['create:ok', 'create:refused', 'join:ok', 'join:refused', 'leave:ok', 'kick:ok', 'start:ok', 'claim:auto', 'claim:manual', 'claim-hold:ok', 'claim-abort:ok', 'claim-release:ok', 'claim-finalize:ok',
    'claim-hold:refused', 'closed-by-leave', 'reconnect:ok', 'release-profile:ok', 'event:closed:expired', 'event:closed:started', 'event:closed:creator_left', 'event:left:removed', 'event:left:released', 'event:left:room_closed']) {
    ok((coverage.get(key) ?? 0) > 0, `the model test never reached ${key}`)
  }
  console.log(`        fuzz: ${operations} operations over ${SEEDS.length} seeds; ${[...coverage.entries()].filter(([key]) => key.startsWith('claim') || key.startsWith('event:closed')).map(([key, count]) => `${key}=${count}`).join(' ')}`)
})

// ── [15] Изолация и документация ────────────────────────────────────────────

await check('[15] изолация и документация: чисти модули без часовник, случайност, логове и база; без отбори, ботове и финанси; нищо не е свързано със сървъра; раздел 40', () => {
  const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const srcDir = resolve(__dirname, '../src')
  const tablesDir = joinPath(srcDir, 'games/domino/tables')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(joinPath(dir, entry.name)) : [joinPath(dir, entry.name)]))
  eq(readdirSync(tablesDir).sort(), [
    'dominoAccess.ts', 'dominoEntryCatalog.ts', 'dominoFeatureFlag.ts', 'dominoPaidMatchGate.ts', 'dominoParticipation.ts', 'dominoTableConfig.ts', 'dominoWaitingRoomViews.ts', 'dominoWaitingRoomsStore.ts', 'index.ts',
  ])
  for (const file of ['dominoParticipation.ts', 'dominoWaitingRoomsStore.ts', 'dominoWaitingRoomViews.ts']) {
    const source = readFileSync(joinPath(tablesDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => (specifier.startsWith('./') && specifier.endsWith('.js')) || specifier === '../../../tables/tableWaitTimeout.js' || specifier === 'node:util'), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/\b(setTimeout|setInterval|setImmediate|Math\.random|Date\.now|new Date|randomUUID|randomBytes|console\.|process\.|require\(|node:sqlite|better-sqlite3|\.prepare\(|fetch\(|WebSocket)/.test(code), `${file}: no real clock, randomness, logging, environment, database or sockets`)
    ok(!/\b(bot|bots|team|teams|random|matchmaking|queue)\b/i.test(code), `${file}: no bots, teams, random or matchmaking`)
    ok(!/\b(ledger|debit|credit|refund|payout|deduct|wallet|settle)\w*/i.test(code), `${file}: no money movement (Stage 6)`)
    ok(!/(Belot|Svara|Ludo|belot|svara|ludo)\b/.test(code), `${file}: no other game`)
    ok(!/\.\.\/(store|runtime|recovery|shutdown|persistence)\//.test(code), `${file}: not tied to the store, runtime, recovery or shutdown`)
  }
  ok(/from 'node:util'/.test(readFileSync(joinPath(tablesDir, 'dominoWaitingRoomsStore.ts'), 'utf8')) && !/node:util/.test(readFileSync(joinPath(tablesDir, 'dominoWaitingRoomViews.ts'), 'utf8')), 'only the store inspects an untrusted request')
  // Свързването е Етап 5В: извън Домино играта се споменава само от сървърния вход и двете протоколни куки; регистърът на масите, поканите, известията, гласът и икономиката не са докосвани.
  const outside = walk(srcDir).filter((path) => path.endsWith('.ts') && !path.includes(joinPath('games', 'domino')))
  eq(outside.filter((file) => /domino/i.test(stripComments(readFileSync(file, 'utf8')))).map((file) => file.slice(srcDir.length + 1).replace(/\\/g, '/')).sort(), ['campaigns/campaignAdminStore.ts', 'campaigns/campaignArchiveStore.ts', 'campaigns/campaignCreditStore.ts', 'campaigns/campaignEarnHint.ts', 'campaigns/campaignEarnRuleSet.ts', 'campaigns/campaignGameHooks.ts', 'campaigns/campaignTableKind.ts', 'campaigns/campaignsStore.ts', 'core/serverTypes.ts', 'db/adminSettingsStore.ts', 'db/playerProgressStore.ts', 'db/profileDeletionExecutor.ts', 'db/profileDeletionParticipationChecks.ts', 'db/profileHardDeleteService.ts', 'diagnostics/netDiagSummary.ts', 'index.ts', 'monitoring/httpRouteClassifier.ts', 'protocol/messageTypes.ts', 'protocol/parseClientMessage.ts'], 'only the server entry, the two protocol hooks and the diagnostics whitelist (5E: dominoCtx) mention Domino (5V)')
  // Етап 9А: подготвена е ЕДНА миграция — първата за Домино (точно свежата схема; check:domino-cancel-notice-stage9a [9]); изпълнението върху production е по нареждане.
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns)')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-tables-stage5b'], 'tsx scripts/checkDominoTablesStage5B.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 40. Етап 5Б', 'check:domino-tables-stage5b', 'dominoWaitingRoomsStore', 'dominoWaitingRoomViews', 'dominoParticipation', 'DominoStartClaim', 'претенция', 'holdStart', 'finalizeStart',
    'createDominoParticipationCheck', 'findDominoWaitingCommitment', 'създателят напусне', 'Етап 5В НЕ е започнат', 'D1', 'D4',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino tables Stage 5B (check:domino-tables-stage5b): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

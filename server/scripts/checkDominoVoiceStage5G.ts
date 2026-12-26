/**
 * checkDominoVoiceStage5G — Етап 5Г на Домино: гласови маси — безопасните свойства на порта в хранилището и на слоя `dominoTableCommunication` (с ФАЛШИВИ куки; реалната гласова услуга е в check:domino-voice-integration-stage5g).
 *
 *   [1] Портът в хранилището: РЕДЪТ на проверките — маса, която така или иначе не може да се създаде (преграда за платени мачове, дублиране, лимит, бариера, невалидна заявка), НЕ заема гласов слот;
 *       неуспех СЛЕД резервацията (порт за участие, хвърлено изключение, срив на таймера) връща резервацията точно веднъж; успех я предава на масата; грешки на порта не се разпространяват
 *   [2] Жизнен цикъл по известията: създаване → attach; сядане → memberSeated; напускане/премахване/освобождаване на ДРУГ участник → само memberRemoved; изход на създателя и изтичане → освобождаване ТОЧНО веднъж;
 *       без втори опит, без късни събития; грешка на куката не спира масата; без куки → масата е без глас
 *   [3] Предаване чакалня → мач: finalizeStart предава ТАЗИ маса на мача в същата стъпка (без освобождаване, без второ резервиране); abortStart/hold оставят масата в чакане; напусналите мача губят гласа;
 *       приключилият мач пази гласа до matchRemoved; освобождаване точно веднъж; идемпотентно
 *   [4] Места (адаптерът към общата услуга): чакалня (седнал/несядал/премахнат/друга маса/изгубен достъп/прекъсната връзка/нова връзка) и мач с РЕАЛНИ състояния на двигателя
 *       (активен, поет от бот, доброволно напуснал, отпаднал, непознат, друга маса, приключил); възстановяване след рестарт (само неприключили мачове с глас)
 *   [5] Лоби: изгледът към седнал участник носи voiceTableId и voiceSpeak; списъкът и външните — никога; voiceCode в отказа; гласът се обновява ПРЕДИ клиентите; грешка на гласа не нарушава лобито
 *   [6] Трайност: настройките на мача носят само идентификатора на гласовата маса; РЕАЛНОТО хранилище на мачовете ги записва и връща; повредена/липсваща стойност = „мач без глас“
 *   [7] Модел-базиран тест (fuzz): случайни последователности от всички действия върху гласови и негласови маси; всяка гласова маса е освободена ТОЧНО веднъж, без течове и без двойни резервации
 *   [8] Изолация и документация: нищо ново в общите гласови модули; свързването в index.ts е ограничено; преградата за платени мачове остава затворена; списъкът на масите за публичното пускане е записан (раздел 42)
 *
 * Пускане: npm run check:domino-voice-stage5g (от папка server). Без мрежа, без реален часовник.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join as joinPath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type DominoMatchState } from '../src/games/domino/engine/index.js'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import {
  DOMINO_VOICE_SETTING_KEY,
  createDominoLobby,
  createDominoTableCommunication,
  dominoVoiceTableSettings,
  readDominoVoiceTableId,
  type DominoCommunicationMatch,
  type DominoVoiceHooks,
} from '../src/games/domino/integration/index.js'
import { createDominoWaitingRoomsStore, type DominoRoomFailure, type DominoVoicePort } from '../src/games/domino/tables/index.js'
import type { DominoLobbyServerMessage } from '../src/games/domino/protocol/index.js'
import { C, P, create, createClock, join, makeCtx, request, type Ctx } from './dominoTablesTestRig.js'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { Table, makeRng } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')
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
function good<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assertions += 1
  assert.ok(result.ok === true, `expected success, got ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}
function bad(result: { ok: boolean }, code: string): DominoRoomFailure {
  assertions += 1
  const failure = result as DominoRoomFailure
  assert.ok(failure.ok === false, `expected refusal ${code}, got success`)
  assert.equal(failure.code, code, `expected ${code}, got ${failure.code}`)
  return failure
}

// ── Свят: хранилище + комуникационен слой + фалшиви куки ────────────────────

function makeHooks() {
  const calls: string[] = []
  const state = {
    mode: 'ok' as 'ok' | 'refuse',
    throwOn: new Set<string>(),
    speak: { canSpeak: true, blockedReason: null, mutedUntil: null } as { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null } | null,
    reservedIds: [] as string[],
  }
  let seq = 0
  const record = (name: string, line: string): void => {
    calls.push(line)
    if (state.throwOn.has(name)) throw new Error(`hook ${name} exploded`)
  }
  const hooks: DominoVoiceHooks = {
    reserve: (profileId) => {
      calls.push(`reserve:${profileId}`)
      if (state.throwOn.has('reserve')) throw new Error('hook reserve exploded')
      if (state.mode === 'refuse') return { ok: false, message: 'Гласовите маси са заети.', voiceCode: 'voice_chat_capacity_reached' }
      const id = `vt${(seq += 1)}`
      state.reservedIds.push(id)
      return { ok: true, voiceTableId: id }
    },
    abortReservation: (id) => record('abortReservation', `abort:${id}`),
    attachWaitingTable: (id, roomId, creator) => record('attachWaitingTable', `attach:${id}:${roomId}:${creator}`),
    memberSeated: (id, profileId) => record('memberSeated', `seat:${id}:${profileId}`),
    memberRemoved: (id, profileId, reason) => record('memberRemoved', `remove:${id}:${profileId}:${reason}`),
    waitingEnded: (id, reason) => record('waitingEnded', `ended:${id}:${reason}`),
    matchStarted: (id, matchId) => record('matchStarted', `match:${id}:${matchId}`),
    matchRemoved: (id) => record('matchRemoved', `matchRemoved:${id}`),
    describeSpeak: () => state.speak,
  }
  return { hooks, calls, state, take(): string[] { return calls.splice(0) } }
}

function makeWorld(options: { voice?: boolean; paid?: boolean; limits?: { maxRooms: number } } = {}) {
  const fake = makeHooks()
  const errors: unknown[] = []
  const matches = new Map<string, DominoCommunicationMatch>()
  const live = new Map<string, string>()
  const denied = new Set<string>()
  const comm = createDominoTableCommunication({
    ...(options.voice === false ? {} : { voice: fake.hooks }),
    getRoomById: (roomId) => ctx.store.getRoomById(roomId),
    getMatch: (matchId) => matches.get(matchId),
    liveConnectionIdOf: (profileId) => live.get(profileId) ?? null,
    canProfileAccess: (profileId) => !denied.has(profileId),
    onError: (error) => { errors.push(error) },
  })
  const ctx: Ctx = makeCtx({ voicePort: comm.storePort, ...(options.paid === false ? { paid: false } : {}), ...(options.limits === undefined ? {} : { limits: options.limits }) })
  ctx.state.listener = comm.onStoreEvent
  return { ctx, comm, fake, errors, matches, live, denied }
}
type World = ReturnType<typeof makeWorld>

const VOICE = { voiceEnabled: true }

/** Мач за участниците на претенцията (5Д го регистрира в runtime ПРЕДИ finalizeStart). */
function matchFor(world: World, claim: { matchId: string; voiceTableId: string | null; profileIds: readonly string[] }): DominoCommunicationMatch {
  const match: DominoCommunicationMatch = {
    matchId: claim.matchId,
    voiceTableId: claim.voiceTableId,
    state: { playerOrder: [...claim.profileIds], statuses: Object.fromEntries(claim.profileIds.map((id) => [id, 'active' as const])), phase: 'round-active' },
  }
  world.matches.set(claim.matchId, match)
  return match
}
function withStatus(match: DominoCommunicationMatch, profileId: string, status: 'active' | 'leaving' | 'eliminated'): DominoCommunicationMatch {
  const next = { ...match, state: { ...match.state, statuses: { ...match.state.statuses, [profileId]: status } } }
  return next
}

// ═══ [1] Портът в хранилището ═══════════════════════════════════════════════

await check('[1] порт в хранилището: масата, която не може да се създаде, не заема слот; неуспех след резервацията връща точно веднъж; успехът предава резервацията на масата', () => {
  // Редът на проверките: нищо от долното не стига до резервацията.
  const closedGate = makeCtx({ paid: false })
  eq(bad(create(closedGate, 1, VOICE), 'domino_paid_matches_unavailable').code, 'domino_paid_matches_unavailable')
  eq([closedGate.voice.reserved, closedGate.voice.aborted], [[], []], 'the production paid-match gate refuses BEFORE any voice slot is taken')

  const duplicate = makeCtx()
  good(create(duplicate, 1, VOICE))
  eq(duplicate.voice.reserved.length, 1)
  bad(duplicate.store.createRoom({ connectionId: 'c-other', profileId: P(1), displayName: 'x', avatarUrl: null, request: request(VOICE) }), 'domino_room_duplicate_member')
  bad(duplicate.store.createRoom({ connectionId: C(1), profileId: 'p-other', displayName: 'x', avatarUrl: null, request: request(VOICE) }), 'domino_room_duplicate_member')
  eq([duplicate.voice.reserved.length, duplicate.voice.aborted], [1, []], 'duplicate membership reserves nothing')

  const limited = makeCtx({ limits: { maxRooms: 1 } })
  good(create(limited, 1))
  bad(create(limited, 2, VOICE), 'domino_room_limit_reached')
  eq([limited.voice.reserved, limited.voice.aborted], [[], []], 'the table limit refuses before any voice slot is taken')

  const closedAdmission = makeCtx({ open: false })
  bad(create(closedAdmission, 1, VOICE), 'domino_room_unavailable')
  eq(closedAdmission.voice.reserved, [], 'a closed barrier reserves nothing')

  const invalid = makeCtx()
  for (const raw of [null, 5, [], { capacity: 3 }, { ...request(VOICE), teams: true }]) {
    bad(invalid.store.createRoom({ connectionId: 'cx', profileId: 'px', displayName: 'x', avatarUrl: null, request: raw as never }), 'domino_room_invalid_request')
  }
  eq(invalid.voice.reserved, [], 'an invalid request reserves nothing')

  const withoutVoice = makeCtx()
  good(create(withoutVoice, 1))
  eq(withoutVoice.voice.reserved, [], 'a table without voice reserves nothing')

  // Неуспех СЛЕД резервацията: порт за участие → точно един abort с точно този идентификатор; нищо не остава.
  const refused = makeCtx()
  refused.state.verdict = () => ({ ok: false, code: 'cross_game_commitment_blocked', message: 'busy' })
  bad(create(refused, 1, VOICE), 'cross_game_commitment_blocked')
  eq([refused.voice.reserved, refused.voice.aborted], [[P(1)], ['v1']], 'participation refusal returns the reservation exactly once')
  eq(refused.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 }, 'nothing is left behind')
  refused.state.verdict = () => ({ ok: true })
  const retry = good(create(refused, 1, VOICE))
  eq([retry.room.voiceTableId, refused.voice.reserved.length, refused.voice.aborted.length], ['v2', 2, 1], 'the retry reserves a NEW table; the refused one is not reused')

  // Порт за участие, който хвърля.
  const throwing = makeCtx()
  throwing.state.verdict = () => { throw new Error('participation exploded') }
  bad(create(throwing, 1, VOICE), 'domino_room_unavailable')
  eq([throwing.voice.aborted, throwing.errors.length], [['v1'], 1])

  // Грешка на порта при връщане: докладва се, отказът се връща, нищо не се разпространява.
  const abortFails = makeCtx()
  abortFails.state.verdict = () => ({ ok: false, code: 'domino_room_unavailable', message: 'x' })
  abortFails.voice.abortThrows = true
  bad(create(abortFails, 1, VOICE), 'domino_room_unavailable')
  eq([abortFails.voice.aborted, abortFails.errors.length], [['v1'], 1], 'a failing abort is reported, never thrown')

  // Срив СЛЕД резервацията (идентификатор на маса / таймер): резервацията се връща, нищо не е регистрирано, изключението излиза.
  for (const sabotage of ['createId', 'schedule'] as const) {
    const reserved: string[] = []
    const aborted: string[] = []
    const port: DominoVoicePort = { reserve: () => { const id = `s${reserved.length + 1}`; reserved.push(id); return { ok: true, voiceTableId: id } }, abort: (id) => { aborted.push(id) } }
    const clock = createClock()
    const store = createDominoWaitingRoomsStore({
      clock: sabotage === 'schedule' ? { now: clock.now, schedule: () => { throw new Error('timer exploded') } } : clock,
      createId: sabotage === 'createId' ? () => { throw new Error('id exploded') } : () => 'id',
      isAdmissionOpen: () => true,
      checkParticipation: () => ({ ok: true }),
      paidMatchesAvailable: true,
      voice: port,
    })
    assert.throws(() => store.createRoom({ connectionId: 'c1', profileId: 'p1', displayName: 'x', avatarUrl: null, request: request(VOICE) }), /exploded/)
    assertions += 1
    eq([reserved, aborted], [['s1'], ['s1']], `${sabotage}: the reservation is returned exactly once`)
    eq(store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 }, `${sabotage}: no half-created table`)
    eq(store.getRoomByProfileId('p1'), null)
  }

  // Успех: резервацията е на масата и не се връща никога оттук.
  const success = makeCtx()
  const created = good(create(success, 1, VOICE)).room
  eq([created.voiceEnabled, created.voiceTableId, success.voice.reserved, success.voice.aborted], [true, 'v1', [P(1)], []])
  success.clock.advance(15 * 60_000 + 1)
  eq([success.store.getRoomById(created.id), success.voice.aborted], [null, []], 'expiry closes the table; the store itself never calls abort (the release is in the event stream)')
})

// ═══ [2] Жизнен цикъл по известията ═════════════════════════════════════════

await check('[2] жизнен цикъл: attach / seat / remove / ended — точно веднъж; изход на създателя и изтичане освобождават цялата маса; грешки на куки не спират масата', () => {
  // Създаване, сядане, напускане на обикновен участник — масата остава.
  const w = makeWorld()
  const room = good(create(w.ctx, 1, { ...VOICE, capacity: 4, startMode: 'manual' })).room
  eq(w.fake.take(), [`reserve:${P(1)}`, `attach:vt1:${room.id}:${P(1)}`], 'reservation, then the creator is attached (no separate seat call)')
  good(join(w.ctx, room.id, 2)); good(join(w.ctx, room.id, 3))
  eq(w.fake.take(), [`seat:vt1:${P(2)}`, `seat:vt1:${P(3)}`])
  good(w.ctx.store.leaveRoom(C(3)))
  eq(w.fake.take(), [`remove:vt1:${P(3)}:left_waiting_room`], 'a member leaving only ends that membership')
  good(w.ctx.store.kickMember(C(1), P(2)))
  eq(w.fake.take(), [`remove:vt1:${P(2)}:kicked`], 'a removed player loses voice immediately')
  good(join(w.ctx, room.id, 4))
  w.fake.take()
  // Освобождаване без наказание на седнал (системно решение).
  good(w.ctx.store.releaseProfile(P(4), 'commitment_conflict'))
  eq(w.fake.take(), [`remove:vt1:${P(4)}:left_waiting_room`])
  // Създателят напуска → цялата маса се освобождава ТОЧНО веднъж; останалите не се махат един по един.
  good(join(w.ctx, room.id, 5)); w.fake.take()
  good(w.ctx.store.leaveRoom(C(1)))
  eq(w.fake.take(), ['ended:vt1:waiting_room_closed'], 'the creator leaving releases the whole table once, with no per-member churn')
  eq(w.comm.stats(), { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 })
  bad(w.ctx.store.leaveRoom(C(5)), 'domino_room_not_found')
  eq(w.fake.take(), [], 'a repeated command after the table is gone calls nothing')

  // Изтичане на срока → освобождаване точно веднъж (и при закъснял таймер).
  const e = makeWorld()
  const expiring = good(create(e.ctx, 1, { ...VOICE, waitMinutes: 5 })).room
  good(join(e.ctx, expiring.id, 2))
  e.fake.take()
  e.ctx.clock.advance(5 * 60_000 - 1)
  eq(e.fake.take(), [], 'one millisecond before the deadline nothing is released')
  e.ctx.clock.advance(1)
  eq(e.fake.take(), ['ended:vt1:waiting_room_expired'])
  eq(e.ctx.store.expireIfDue(expiring.id), false)
  eq(e.fake.take(), [], 'a second expiry check releases nothing')
  const lateTimer = makeWorld()
  const late = good(create(lateTimer.ctx, 1, { ...VOICE, waitMinutes: 5 })).room
  lateTimer.fake.take()
  lateTimer.ctx.clock.jump(6 * 60_000)
  bad(join(lateTimer.ctx, late.id, 2), 'domino_room_expired')
  eq(lateTimer.fake.take(), ['ended:vt1:waiting_room_expired'], 'a late timer: the synchronous check still releases once')
  lateTimer.ctx.clock.runDue()
  eq(lateTimer.fake.take(), [], 'and the late timer then does nothing')

  // Маса без глас не вика нищо; общите събития на чужда маса не се смесват.
  const mixed = makeWorld()
  const plain = good(create(mixed.ctx, 1, { capacity: 4 })).room
  const voiced = good(create(mixed.ctx, 2, { ...VOICE, capacity: 4 })).room
  eq(mixed.fake.take(), [`reserve:${P(2)}`, `attach:vt1:${voiced.id}:${P(2)}`])
  good(join(mixed.ctx, plain.id, 3))
  eq(mixed.fake.take(), [], 'a table without voice never touches the voice service')
  good(join(mixed.ctx, voiced.id, 4)); good(mixed.ctx.store.leaveRoom(C(4)))
  eq(mixed.fake.take(), [`seat:vt1:${P(4)}`, `remove:vt1:${P(4)}:left_waiting_room`])

  // Отказ на резервацията: маса няма; нищо не е останало проследено.
  const refusing = makeWorld()
  refusing.fake.state.mode = 'refuse'
  const refusal = bad(create(refusing.ctx, 1, VOICE), 'domino_room_voice_unavailable')
  eq([refusal.voiceCode, refusal.message, refusing.ctx.store.stats().rooms, refusing.comm.stats().reserved], ['voice_chat_capacity_reached', 'Гласовите маси са заети.', 0, 0])

  // Грешка на куката: докладва се, масата и съседните действия продължават.
  const faulty = makeWorld()
  faulty.fake.state.throwOn.add('attachWaitingTable')
  const survivor = good(create(faulty.ctx, 1, VOICE)).room
  eq([faulty.errors.length, faulty.ctx.store.getRoomById(survivor.id)?.id], [1, survivor.id], 'a failing attach is reported and does not undo the table')
  faulty.fake.state.throwOn.add('memberSeated'); faulty.fake.state.throwOn.add('waitingEnded')
  good(join(faulty.ctx, survivor.id, 2))
  good(faulty.ctx.store.leaveRoom(C(1)))
  eq(faulty.ctx.store.getRoomById(survivor.id), null)
  eq(faulty.comm.stats().waiting, 0, 'even when the release hook fails the table is no longer tracked (never released twice)')
  const aborting = makeWorld()
  aborting.fake.state.throwOn.add('abortReservation')
  aborting.ctx.state.verdict = () => ({ ok: false, code: 'domino_room_unavailable', message: 'x' })
  bad(create(aborting.ctx, 1, VOICE), 'domino_room_unavailable')
  eq([aborting.errors.length, aborting.comm.stats().reserved], [1, 0])

  // Защитата „точно веднъж“ на самия слой (независимо от хранилището): връщане на непозната маса, на маса, която вече е стая, и повторно — не вика нищо повече от веднъж.
  const guard = makeWorld()
  const guardRoom = good(create(guard.ctx, 1, VOICE)).room
  guard.fake.take()
  guard.comm.abortVoice('never-reserved')
  guard.comm.abortVoice(guardRoom.voiceTableId!)
  eq(guard.fake.take(), [], 'a table that is not a live reservation (unknown, or already a room) is never returned')
  eq(guard.comm.stats().waiting, 1, 'and it is still the room’s')
  const spare = guard.comm.reserveVoice(P(9))
  ok(spare.ok, 'a fresh reservation')
  if (spare.ok) {
    guard.comm.abortVoice(spare.voiceTableId); guard.comm.abortVoice(spare.voiceTableId)
    eq(guard.fake.take(), [`reserve:${P(9)}`, `abort:${spare.voiceTableId}`], 'a reservation is returned exactly once')
  }
  // Гласовата маса се показва САМО на седнал участник — и директно през слоя (не само през лобито).
  eq([guard.comm.roomVoiceFor(guard.ctx.store.getRoomById(guardRoom.id)!, P(1))?.voiceTableId, guard.comm.roomVoiceFor(guard.ctx.store.getRoomById(guardRoom.id)!, 'outsider')], ['vt1', null], 'only a seated player gets the voice table')
  eq(guard.comm.roomVoiceFor(good(create(guard.ctx, 2)).room, P(2)), null, 'a table without voice has none to show')

  // Без куки (гласова услуга липсва): масата с глас не се създава; без глас — работи.
  const none = makeWorld({ voice: false })
  const noVoice = bad(create(none.ctx, 1, VOICE), 'domino_room_voice_unavailable')
  eq(noVoice.voiceCode, 'voice_chat_unavailable')
  good(create(none.ctx, 1))
  eq(none.errors, [])
})

// ═══ [3] Предаване чакалня → мач ════════════════════════════════════════════

await check('[3] предаване чакалня → мач: същата маса минава в мача без освобождаване и без второ резервиране; abort/hold я оставят в чакане; напусналите губят гласа; край → removed точно веднъж', () => {
  const w = makeWorld()
  const room = good(create(w.ctx, 1, { ...VOICE, startMode: 'auto', capacity: 2 })).room
  const claim = good(join(w.ctx, room.id, 2)).start!
  eq(claim.voiceTableId, 'vt1', 'the claim carries the reserved table (5Д writes it into the match settings)')
  eq(w.fake.take(), [`reserve:${P(1)}`, `attach:vt1:${room.id}:${P(1)}`, `seat:vt1:${P(2)}`])

  // Неуспешен/прекратен старт: масата остава в чакане, нищо не се освобождава и не се резервира втори път.
  good(w.ctx.store.holdStart(room.id, claim.claimId))
  good(w.ctx.store.releaseStartHold(room.id, claim.claimId))
  const retry = good(w.ctx.store.retryAutoStart(room.id)).start
  good(w.ctx.store.abortStart(room.id, retry.claimId))
  eq(w.fake.take(), [], 'hold / release / abort never touch the voice table')
  eq(w.comm.stats().waiting, 1)
  const again = good(w.ctx.store.retryAutoStart(room.id)).start

  // Успешен старт (5Д): мачът е регистриран ПРЕДИ finalizeStart; масата се предава в същата стъпка.
  const match = matchFor(w, again)
  w.live.set(P(1), 'c1'); w.live.set(P(2), 'c2')
  good(w.ctx.store.finalizeStart(room.id, again.claimId))
  eq(w.fake.take(), [`match:vt1:${again.matchId}`], 'handed over to the match: no release, no second reservation, no gap')
  eq(w.comm.stats(), { reserved: 0, waiting: 0, matches: 1, finishedMatches: 0, matchIndex: 1, pendingReleases: 0, views: 1 })
  bad(w.ctx.store.finalizeStart(room.id, again.claimId), 'domino_room_claim_mismatch')
  eq(w.fake.take(), [], 'a second finalize hands over nothing')
  eq(w.comm.resolveVoiceSeat(P(1), { voiceTableId: 'vt1', phase: 'in_game', privateRoomId: null, serverRoomId: again.matchId }), { relation: 'player', permanentlyLeft: false, seatConnectionId: 'c1' }, 'the seat is valid in the same step')

  // Напусналият/отпадналият губи гласа; ботът, който поема, не го отнема.
  const afterLeave = withStatus(match, P(2), 'leaving')
  w.matches.set(again.matchId, afterLeave)
  w.comm.matchChanged(afterLeave)
  eq(w.fake.take(), [`remove:vt1:${P(2)}:permanently_left`])
  w.comm.matchChanged(afterLeave)
  eq(w.fake.take(), [], 'the same change again removes nobody twice')
  eq(w.comm.matchVoiceTableIdFor(afterLeave, P(2)), null)
  eq(w.comm.matchVoiceTableIdFor(afterLeave, P(1)), 'vt1')
  // Приключване: масата остава (финален екран) до matchRemoved; едва тогава се освобождава — точно веднъж.
  const finished: DominoCommunicationMatch = { ...afterLeave, state: { ...afterLeave.state, phase: 'finished' } }
  w.matches.set(again.matchId, finished)
  w.comm.matchChanged(finished)
  eq(w.fake.take(), [], 'a finished match keeps its voice table until it is removed')
  eq([w.comm.stats().finishedMatches, w.comm.isAtMatchEnd({ voiceTableId: 'vt1', serverRoomId: again.matchId }), w.comm.listVoiceRestoredTables()], [1, true, []], 'at match end; a finished match is not restored after a restart')
  w.comm.matchRemoved(again.matchId)
  eq(w.fake.take(), ['matchRemoved:vt1'])
  w.comm.matchRemoved(again.matchId)
  w.comm.matchChanged(finished)
  eq(w.fake.take(), [], 'release is idempotent; late changes are ignored')
  eq(w.comm.stats(), { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 })

  // Несъгласуван старт без идентификатор на мач: масата не остава без собственик.
  const orphan = makeWorld()
  const stray = good(create(orphan.ctx, 1, VOICE)).room
  orphan.fake.take()
  orphan.comm.onStoreEvent({ type: 'room_closed', room: { ...orphan.ctx.store.getRoomById(stray.id)!, startMatchId: null }, reason: 'started' })
  eq(orphan.fake.take(), ['ended:vt1:waiting_room_closed'], 'impossible state: released once instead of leaking')
  eq(orphan.errors.length, 1)
})

// ═══ [4] Места и възстановяване ═════════════════════════════════════════════

await check('[4] места: чакалня и мач с РЕАЛНИ състояния на двигателя; достъп; връзки; възстановяване след рестарт само за неприключили мачове с глас', () => {
  const w = makeWorld()
  const room = good(create(w.ctx, 1, { ...VOICE, capacity: 4, startMode: 'manual' })).room
  good(join(w.ctx, room.id, 2))
  const seat = (profileId: string, phase: string, ids: { privateRoomId?: string | null; serverRoomId?: string | null; voiceTableId?: string } = {}) =>
    w.comm.resolveVoiceSeat(profileId, { voiceTableId: ids.voiceTableId ?? 'vt1', phase, privateRoomId: ids.privateRoomId === undefined ? room.id : ids.privateRoomId, serverRoomId: ids.serverRoomId ?? null })
  eq(seat(P(1), 'waiting'), { relation: 'player', permanentlyLeft: false, seatConnectionId: C(1) })
  eq(seat(P(2), 'waiting'), { relation: 'player', permanentlyLeft: false, seatConnectionId: C(2) })
  eq(seat(P(3), 'waiting'), { relation: 'none' }, 'not seated')
  eq(seat(P(1), 'waiting', { voiceTableId: 'other' }), { relation: 'none' }, 'a different voice table')
  eq(seat(P(1), 'waiting', { privateRoomId: 'nope' }), { relation: 'none' }, 'a missing table')
  eq(seat(P(1), 'waiting', { privateRoomId: null }), { relation: 'none' })
  // Затворена връзка пази мястото, но не и връзката; нова връзка го връща (изместената губи).
  w.ctx.store.detachConnection(C(2))
  eq(seat(P(2), 'waiting'), { relation: 'player', permanentlyLeft: false, seatConnectionId: null }, 'a closed connection keeps the seat, the seat has no live connection')
  w.ctx.store.reconnectMember('c-new', P(2))
  eq(seat(P(2), 'waiting'), { relation: 'player', permanentlyLeft: false, seatConnectionId: 'c-new' }, 'the new connection holds the seat; the displaced one holds nothing')
  // Достъпът е отнет (флаг/роля): мястото остава, гласът — не (както текстовият чат).
  w.denied.add(P(2))
  eq(seat(P(2), 'waiting'), { relation: 'none' })
  w.denied.delete(P(2))
  // Премахнат от създателя → без място.
  good(w.ctx.store.kickMember(C(1), P(2)))
  eq(seat(P(2), 'waiting'), { relation: 'none' })

  // Мачът: РЕАЛНИ състояния на двигателя (по профил, напускане, бот, отпадане).
  const profiles = ['ann', 'bob', 'cid', 'dan']
  const engine = new Table(4, 11, { playerIds: profiles })
  const view = (state: DominoMatchState): DominoCommunicationMatch['state'] => state
  ok(view(engine.state), 'the real engine state is structurally a communication match view (compile-time contract)')
  const matchId = engine.state.matchId
  const stage = (state: DominoMatchState): DominoCommunicationMatch => ({ matchId, voiceTableId: 'vtM', state })
  const matchWorld = makeWorld()
  matchWorld.live.set('ann', 'cAnn'); matchWorld.live.set('bob', 'cBob')
  matchWorld.matches.set(matchId, stage(engine.state))
  const matchSeat = (profileId: string, overrides: { serverRoomId?: string | null; voiceTableId?: string } = {}) =>
    matchWorld.comm.resolveVoiceSeat(profileId, { voiceTableId: overrides.voiceTableId ?? 'vtM', phase: 'in_game', privateRoomId: null, serverRoomId: overrides.serverRoomId === undefined ? matchId : overrides.serverRoomId })
  eq(matchSeat('ann'), { relation: 'player', permanentlyLeft: false, seatConnectionId: 'cAnn' })
  eq(matchSeat('cid'), { relation: 'player', permanentlyLeft: false, seatConnectionId: null }, 'no live connection → still a player')
  eq(matchSeat('zed'), { relation: 'none' }, 'not a participant')
  eq(matchSeat('ann', { voiceTableId: 'vtOther' }), { relation: 'none' }, 'a different voice table')
  eq(matchSeat('ann', { serverRoomId: 'missing' }), { relation: 'none' }, 'a missing match (fail-closed)')
  eq(matchSeat('ann', { serverRoomId: null }), { relation: 'none' })
  // Реално напускане: двигателят слага 'leaving' (довършва рунда чрез бот).
  engine.apply({ kind: 'leave', at: engine.state.updatedAt + 1, playerId: 'bob' })
  ok(engine.state.statuses.bob !== 'active', 'the real engine marks a voluntary leaver')
  matchWorld.matches.set(matchId, stage(engine.state))
  eq(matchSeat('bob'), { relation: 'player', permanentlyLeft: true, seatConnectionId: null }, 'a voluntary leaver is permanently gone')
  eq(matchSeat('ann'), { relation: 'player', permanentlyLeft: false, seatConnectionId: 'cAnn' })
  // Бот, който поема (прекъсната връзка/срок): участникът остава.
  const botControlled: DominoCommunicationMatch = { matchId, voiceTableId: 'vtM', state: { ...engine.state, statuses: { ...engine.state.statuses } } }
  ok(botControlled.state.statuses.cid === 'active')
  eq(matchSeat('cid').relation, 'player')
  // Отпаднал.
  matchWorld.matches.set(matchId, stage({ ...engine.state, statuses: { ...engine.state.statuses, dan: 'eliminated' } }))
  eq(matchSeat('dan'), { relation: 'player', permanentlyLeft: true, seatConnectionId: null })
  // Приключил: мястото остава (финален екран); isAtMatchEnd.
  matchWorld.matches.set(matchId, stage({ ...engine.state, phase: 'finished' }))
  eq([matchSeat('ann').relation, matchWorld.comm.isAtMatchEnd({ voiceTableId: 'vtM', serverRoomId: matchId }), matchWorld.comm.isAtMatchEnd({ voiceTableId: 'vtX', serverRoomId: matchId }), matchWorld.comm.isAtMatchEnd({ voiceTableId: 'vtM', serverRoomId: null })], ['player', true, false, false])
  // Грешка в зависимост → fail-closed.
  const broken = createDominoTableCommunication({ getRoomById: () => { throw new Error('boom') }, getMatch: () => { throw new Error('boom') }, liveConnectionIdOf: () => null, onError: () => {} })
  eq(broken.resolveVoiceSeat('ann', { voiceTableId: 'v', phase: 'waiting', privateRoomId: 'r', serverRoomId: null }), { relation: 'none' })
  eq(broken.resolveVoiceSeat('ann', { voiceTableId: 'v', phase: 'in_game', privateRoomId: null, serverRoomId: 'm' }), { relation: 'none' })
  eq(broken.isAtMatchEnd({ voiceTableId: 'v', serverRoomId: 'm' }), false)

  // Рестарт: само неприключили мачове с глас се възстановяват; приключил или без глас — не.
  const restart = makeWorld()
  const live = new Table(2, 5, { playerIds: ['ann', 'bob'] }).state
  const done = new Table(2, 6, { playerIds: ['cid', 'dan'] }).state
  restart.comm.matchRestored({ matchId: live.matchId, voiceTableId: 'vtLive', state: live })
  restart.comm.matchRestored({ matchId: done.matchId, voiceTableId: 'vtDone', state: { ...done, phase: 'finished' } })
  restart.comm.matchRestored({ matchId: 'm-plain', state: live })
  restart.comm.matchRestored({ matchId: 'm-null', voiceTableId: null, state: live })
  restart.comm.matchRestored({ matchId: 'm-dup', voiceTableId: 'vtLive', state: live })
  eq(restart.comm.listVoiceRestoredTables(), [{ phase: 'in_game', roomId: live.matchId, voiceTableId: 'vtLive', activeProfileIds: ['ann', 'bob'] }], 'only the live match with voice; a duplicate id does not replace it')
  restart.comm.matchChanged({ matchId: live.matchId, voiceTableId: 'vtLive', state: { ...live, statuses: { ann: 'active', bob: 'leaving' } } })
  eq(restart.comm.listVoiceRestoredTables()[0]!.activeProfileIds, ['ann'], 'the restored membership follows the match')
  eq(restart.fake.take(), [`remove:vtLive:bob:permanently_left`])
  restart.comm.matchRemoved(live.matchId)
  eq([restart.fake.take(), restart.comm.listVoiceRestoredTables()], [['matchRemoved:vtLive'], []])
})

// ═══ [5] Лоби ═══════════════════════════════════════════════════════════════

await check('[5] лоби: voiceTableId и voiceSpeak само към седнал участник; списъкът никога; voiceCode в отказа; гласът е ПРЕДИ клиентите; грешка на гласа не нарушава лобито', () => {
  const sent: Array<{ to: string; message: DominoLobbyServerMessage }> = []
  const order: string[] = []
  const fake = makeHooks()
  fake.state.speak = { canSpeak: false, blockedReason: 'vip_required', mutedUntil: null }
  const connections = new Map<string, { profileId: string | null; status: string }>()
  const sessions = new Map<string, { account: { role: string }; profile: { profileId: string } }>()
  const clock = createClock()
  let ids = 0
  const errors: unknown[] = []
  const comm = createDominoTableCommunication({
    voice: { ...fake.hooks, attachWaitingTable: (id, roomId, creator) => { order.push('voice:attach'); fake.hooks.attachWaitingTable(id, roomId, creator) }, memberSeated: (id, p) => { order.push('voice:seat'); fake.hooks.memberSeated(id, p) } },
    getRoomById: (roomId) => lobby.store.getRoomById(roomId),
    getMatch: () => undefined,
    liveConnectionIdOf: () => null,
    onError: (error) => { errors.push(error) },
  })
  const lobby = createDominoLobby({
    createStore: (hooks) => createDominoWaitingRoomsStore({ clock, createId: () => `r${(ids += 1)}`, isAdmissionOpen: () => true, checkParticipation: () => ({ ok: true }), paidMatchesAvailable: true, voice: comm.storePort, ...hooks }),
    communication: comm,
    getConnection: (id) => connections.get(id) ?? null,
    getSession: (id) => sessions.get(id) ?? null,
    getProfileRole: () => 'admin',
    getProfile: (profileId) => ({ displayName: `N-${profileId}`, avatarUrl: null }),
    send: (to, message) => { order.push(`send:${message.type}`); sent.push({ to, message }) },
    isFeatureEnabled: () => true,
    onError: (error) => { errors.push(error) },
  })
  for (const profileId of ['a', 'b', 'x']) {
    connections.set(`c-${profileId}`, { profileId, status: 'connected' })
    sessions.set(`c-${profileId}`, { account: { role: 'admin' }, profile: { profileId } })
  }
  const lastTo = (to: string, type: string) => [...sent].reverse().find((entry) => entry.to === to && entry.message.type === type)?.message as Record<string, unknown> | undefined
  const fields = { capacity: 4, entryFee: 5000, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: true }
  lobby.handle('c-a', { type: 'create_domino_room', requestId: 'r', fields })
  const created = lastTo('c-a', 'domino_room_updated')!
  eq([created.voiceTableId, created.voiceSpeak], ['vt1', { canSpeak: false, blockedReason: 'vip_required', mutedUntil: null }], 'the creator gets the table and the speak decision (the prompt for the microphone)')
  eq(order.slice(0, 2), ['voice:attach', 'send:domino_room_updated'], 'the voice service is updated BEFORE the client is told')
  sent.length = 0; order.length = 0
  lobby.handle('c-b', { type: 'join_domino_room', roomId: 'r1' })
  eq(order.indexOf('voice:seat') < order.indexOf('send:domino_room_updated'), true)
  eq([lastTo('c-b', 'domino_room_updated')!.voiceTableId, lastTo('c-a', 'domino_room_updated')!.voiceTableId], ['vt1', 'vt1'], 'every seated participant has it')
  // Списъкът и външните никога не носят гласови данни.
  lobby.handle('c-x', { type: 'request_domino_rooms_list' })
  const list = JSON.stringify(lastTo('c-x', 'domino_rooms_list'))
  ok(!list.includes('vt1') && !list.includes('voiceTableId') && !list.includes('voiceSpeak'), 'the public list carries no voice identifier')
  ok(list.includes('"voice":true'), 'but it does say the table has voice')
  for (const member of ['c-a', 'c-b']) {
    const mine = JSON.stringify(lastTo(member, 'domino_rooms_list') ?? {})
    ok(!mine.includes('vt1'), 'not even to a seated member inside the list')
  }
  eq(lastTo('c-x', 'domino_room_updated'), undefined, 'an outsider gets no room update')
  // Отказ на резервацията → voiceCode.
  fake.state.mode = 'refuse'
  lobby.handle('c-x', { type: 'create_domino_room', requestId: 'r2', fields })
  const refusal = lastTo('c-x', 'domino_error')!
  eq([refusal.code, refusal.voiceCode, refusal.message, refusal.requestId], ['domino_room_voice_unavailable', 'voice_chat_capacity_reached', 'Гласовите маси са заети.', 'r2'])
  fake.state.mode = 'ok'
  // Грешка на гласа не нарушава лобито: клиентът пак получава изгледа (без решението за говорене).
  fake.state.throwOn.add('attachWaitingTable')
  connections.set('c-y', { profileId: 'y', status: 'connected' }); sessions.set('c-y', { account: { role: 'admin' }, profile: { profileId: 'y' } })
  lobby.handle('c-y', { type: 'create_domino_room', requestId: 'r3', fields })
  ok(lastTo('c-y', 'domino_room_updated') !== undefined && errors.length >= 1, 'a failing voice hook is reported, the lobby still answers')
  // Собствената защита на лобито: слой, който ХВЪРЛЯ (и при известие, и при изглед), не спира нито отговора към клиента, нито състоянието на масата.
  const hostileErrors: unknown[] = []
  const hostile = createDominoLobby({
    createStore: (hooks) => createDominoWaitingRoomsStore({ clock, createId: () => `h${(ids += 1)}`, isAdmissionOpen: () => true, checkParticipation: () => ({ ok: true }), paidMatchesAvailable: true, voice: comm.storePort, ...hooks }),
    communication: { onStoreEvent: () => { throw new Error('communication exploded') }, roomVoiceFor: () => { throw new Error('view exploded') } },
    getConnection: (id) => connections.get(id) ?? null,
    getSession: (id) => sessions.get(id) ?? null,
    getProfileRole: () => 'admin',
    getProfile: () => ({ displayName: 'n', avatarUrl: null }),
    send: (to, message) => { sent.push({ to, message }) },
    isFeatureEnabled: () => true,
    onError: (error) => { hostileErrors.push(error) },
  })
  connections.set('c-h', { profileId: 'h', status: 'connected' }); sessions.set('c-h', { account: { role: 'admin' }, profile: { profileId: 'h' } })
  hostile.handle('c-h', { type: 'create_domino_room', requestId: 'h1', fields })
  const afterThrow = lastTo('c-h', 'domino_room_updated')
  ok(afterThrow !== undefined && afterThrow.voiceTableId === undefined, 'a throwing communication layer does not stop the answer to the client')
  ok(hostileErrors.length >= 1, 'and it is reported')
  eq(hostile.store.getRoomByProfileId('h')?.creatorProfileId, 'h', 'the table exists')
  // Лоби без комуникационен слой: без гласови полета и без глас.
  const bare = createDominoLobby({
    createStore: (hooks) => createDominoWaitingRoomsStore({ clock, createId: () => `q${(ids += 1)}`, isAdmissionOpen: () => true, checkParticipation: () => ({ ok: true }), paidMatchesAvailable: true, ...hooks }),
    getConnection: (id) => connections.get(id) ?? null,
    getSession: (id) => sessions.get(id) ?? null,
    getProfileRole: () => 'admin',
    getProfile: () => ({ displayName: 'n', avatarUrl: null }),
    send: (to, message) => { sent.push({ to, message }) },
    isFeatureEnabled: () => true,
  })
  connections.set('c-z', { profileId: 'z', status: 'connected' }); sessions.set('c-z', { account: { role: 'admin' }, profile: { profileId: 'z' } })
  bare.handle('c-z', { type: 'create_domino_room', fields })
  eq(lastTo('c-z', 'domino_error')!.code, 'domino_room_voice_unavailable', 'without the voice port a voice table is never created implicitly')
  bare.handle('c-z', { type: 'create_domino_room', fields: { ...fields, voiceEnabled: false } })
  eq(Object.keys(lastTo('c-z', 'domino_room_updated')!).sort(), ['room', 'type'], 'no voice fields without voice')
})

// ═══ [6] Трайност ═══════════════════════════════════════════════════════════

await check('[6] трайност: настройките носят само идентификатора; реалното хранилище на мачовете го записва и връща; повредена/липсваща стойност = мач без глас', () => {
  eq(dominoVoiceTableSettings('0b3a1d52-6c1f-4f1a-9a52-2a7c1d7e9b10'), { [DOMINO_VOICE_SETTING_KEY]: '0b3a1d52-6c1f-4f1a-9a52-2a7c1d7e9b10' })
  for (const none of [null, undefined, '', ' x', 'x ', 'v'.repeat(129)] as const) eq(dominoVoiceTableSettings(none), {}, `unusable id ${String(none).slice(0, 8)} → no setting`)
  eq(DOMINO_VOICE_SETTING_KEY, 'voiceTableId')
  ok(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(DOMINO_VOICE_SETTING_KEY), 'the key satisfies the match store rule')
  ok(Object.isFrozen(dominoVoiceTableSettings('v1')) && Object.isFrozen(dominoVoiceTableSettings(null)))
  // Четене: всичко неочаквано е null и никога не хвърля.
  eq(readDominoVoiceTableId({ voiceTableId: 'abc' }), 'abc')
  const hostile = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('trap') } })
  const accessor = Object.defineProperty({}, 'voiceTableId', { enumerable: true, get() { throw new Error('getter must never run') } })
  for (const bogus of [undefined, null, 5, 'x', [], {}, { voiceTableId: 5 }, { voiceTableId: '' }, { voiceTableId: ' a' }, { voiceTableId: 'v'.repeat(129) }, { voiceTableId: null }, { other: 'abc' }, hostile, accessor]) {
    eq(readDominoVoiceTableId(bogus), null, 'corrupt or missing settings read as "no voice"')
  }
  eq(readDominoVoiceTableId(Object.create({ voiceTableId: 'inherited' })), null, 'an inherited value is not trusted')

  // РЕАЛНОТО хранилище на мачовете: записва и връща настройката; не я обърква с игровото състояние.
  const db = createIsolatedDominoTestDb()
  const store = createDominoMatchStoreForDatabase(db.connect(), { now: () => 5_000_001 })
  try {
    const table = new Table(2, 21, { playerIds: ['ann', 'bob'] })
    const state = table.state
    const voiceTableId = '2f1b0a52-8c4e-4d7e-9a31-7b6a3c1d5e90'
    const written = store.createMatch({
      snapshot: { revision: table.revision, savedAt: state.updatedAt, state },
      table: { matchId: state.matchId, tableId: 'tbl-voice', creatorProfileId: 'ann', entryFee: 0, capacity: 2, turnSeconds: state.config.turnSeconds, targetScore: state.config.targetScore, startedAt: state.updatedAt, settings: dominoVoiceTableSettings(voiceTableId) },
    })
    eq(written.status, 'committed', 'a match with a voice setting is stored')
    const record = store.getTableRecord(state.matchId)
    ok(record.status === 'ok' && record.value !== null, 'the table record is readable')
    if (record.status === 'ok' && record.value !== null) {
      eq(record.value.settings, { voiceTableId }, 'exactly the identifier — nothing else is persisted for voice')
      eq(readDominoVoiceTableId(record.value.settings), voiceTableId, 'and it reads back')
    }
    // Мач без глас: празни настройки → „мач без глас“.
    const plainTable = new Table(2, 22, { playerIds: ['cid', 'dan'] })
    const plainState = plainTable.state
    store.createMatch({
      snapshot: { revision: plainTable.revision, savedAt: plainState.updatedAt, state: plainState },
      table: { matchId: plainState.matchId, tableId: 'tbl-plain', creatorProfileId: 'cid', entryFee: 0, capacity: 2, turnSeconds: plainState.config.turnSeconds, targetScore: plainState.config.targetScore, startedAt: plainState.updatedAt, settings: dominoVoiceTableSettings(null) },
    })
    const plainRecord = store.getTableRecord(plainState.matchId)
    ok(plainRecord.status === 'ok' && plainRecord.value !== null && readDominoVoiceTableId(plainRecord.value.settings) === null, 'a match stored without the setting reads as "no voice"')
    // Повредена стойност на диска: четенето не хвърля и означава „без глас“; мачът остава четим.
    const raw = db.connect()
    // Приложният код НЕ може да промени записа (тригер); повредата е външна — в изолираната тестова база тригерът се маха, за да се докаже само ЧЕТЕНЕТО.
    raw.exec('DROP TRIGGER trg_domino_tables_immutable')
    raw.prepare('UPDATE domino_match_tables SET settings_json = ? WHERE match_id = ?').run('{"voiceTableId":5}', state.matchId)
    const corrupt = store.getTableRecord(state.matchId)
    ok(corrupt.status === 'ok' && corrupt.value !== null && readDominoVoiceTableId(corrupt.value.settings) === null, 'a corrupted voice setting means "no voice", never a corrupted match')
    const loaded = store.loadMatch(state.matchId)
    ok(loaded.status === 'loaded', 'the match itself still loads after the voice setting is corrupted (the voice link is outside the integrity proof)')
  } finally {
    try { store.close() } catch { /* затворен */ }
    db.dispose()
  }
})

// ═══ [7] Модел-базиран тест ═════════════════════════════════════════════════

await check('[7] fuzz: случайни последователности от всички действия; всяка гласова маса е освободена ТОЧНО веднъж; без течове и без двойни резервации', () => {
  const coverage = new Map<string, number>()
  const hit = (name: string): void => { coverage.set(name, (coverage.get(name) ?? 0) + 1) }
  let operations = 0
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const rng = makeRng(seed * 977)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
    const w = makeWorld()
    w.ctx.state.verdict = () => (rng() < 0.12 ? { ok: false, code: 'cross_game_commitment_blocked', message: 'busy' } : { ok: true })
    const profiles = Array.from({ length: 10 }, (_, i) => i + 1)
    const connectionOf = new Map<number, string>()
    let connectionSeq = 0
    const freshConnection = (i: number): string => { const id = `k${seed}-${(connectionSeq += 1)}`; connectionOf.set(i, id); return id }
    const claims = new Map<string, { roomId: string; claim: { claimId: string; matchId: string; voiceTableId: string | null; profileIds: readonly string[] } }>()
    const liveMatches = new Map<string, DominoCommunicationMatch>()

    // Книга на всички гласови идентификатори.
    const book = new Map<string, { reserved: number; aborted: number; attached: number; ended: number; started: number; removed: number }>()
    const entry = (id: string) => { let item = book.get(id); if (item === undefined) { item = { reserved: 0, aborted: 0, attached: 0, ended: 0, started: 0, removed: 0 }; book.set(id, item) } return item }
    const settle = (): void => {
      for (const line of w.fake.take()) {
        const [kind, id] = line.split(':')
        if (kind === 'reserve') continue
        const item = entry(id!)
        if (kind === 'abort') item.aborted += 1
        else if (kind === 'attach') item.attached += 1
        else if (kind === 'ended') item.ended += 1
        else if (kind === 'match') item.started += 1
        else if (kind === 'matchRemoved') item.removed += 1
      }
    }
    for (const id of w.fake.state.reservedIds) entry(id)
    const invariants = (): void => {
      for (const id of w.fake.state.reservedIds) entry(id).reserved = 1
      for (const [id, item] of book) {
        ok(item.aborted <= 1 && item.ended <= 1 && item.started <= 1 && item.removed <= 1 && item.attached <= 1, `${id}: no hook twice ${JSON.stringify(item)}`)
        ok(!(item.aborted > 0 && item.attached > 0), `${id}: aborted AND attached`)
        ok(!(item.ended > 0 && item.started > 0), `${id}: released AND handed over`)
        ok(!(item.aborted > 0 && item.ended > 0), `${id}: aborted AND released`)
        ok(!(item.removed > 0 && item.started === 0), `${id}: match removed without ever starting`)
        ok(item.aborted + item.ended + item.removed <= 1, `${id}: more than one terminal release`)
      }
      const liveRooms = w.ctx.store.listRooms().filter((room) => room.voiceTableId !== null)
      const stats = w.comm.stats()
      ok(stats.reserved === 0, 'no dangling reservation between operations')
      ok(stats.waiting === liveRooms.length, `tracked waiting tables (${stats.waiting}) == live voice rooms (${liveRooms.length})`)
      const liveVoiced = [...liveMatches.values()].filter((match) => typeof match.voiceTableId === 'string').length
      ok(stats.matches === liveVoiced, `tracked matches (${stats.matches}) == live matches with voice (${liveVoiced})`)
      for (const room of liveRooms) {
        const item = book.get(room.voiceTableId!)!
        ok(item.attached === 1 && item.aborted + item.ended + item.started === 0, `${room.voiceTableId}: a live room's table is attached and not released`)
      }
    }

    for (let step = 0; step < 700; step += 1) {
      operations += 1
      const i = pick(profiles)
      const rooms = w.ctx.store.listRooms()
      const action = rng()
      w.fake.state.mode = rng() < 0.18 ? 'refuse' : 'ok'
      if (action < 0.22) {
        const connection = connectionOf.get(i) ?? freshConnection(i)
        const result = w.ctx.store.createRoom({ connectionId: connection, profileId: P(i), displayName: `P${i}`, avatarUrl: null,
          request: request({ capacity: pick([2, 4]), startMode: pick(['manual', 'auto']), voiceEnabled: rng() < 0.7, locked: false, waitMinutes: pick([5, 10, 15, 30]) }) })
        hit(result.ok ? 'create:ok' : `create:${(result as DominoRoomFailure).code}`)
      } else if (action < 0.42 && rooms.length > 0) {
        const room = pick(rooms)
        const connection = connectionOf.get(i) ?? freshConnection(i)
        const result = w.ctx.store.joinRoom({ roomId: room.id, connectionId: connection, profileId: P(i), displayName: `P${i}`, avatarUrl: null })
        hit(result.ok ? 'join:ok' : `join:${(result as DominoRoomFailure).code}`)
        if (result.ok && result.start !== null) claims.set(result.start.matchId, { roomId: result.room.id, claim: result.start })
      } else if (action < 0.52) {
        const connection = connectionOf.get(i)
        if (connection !== undefined) { const r = w.ctx.store.leaveRoom(connection); hit(r.ok ? 'leave:ok' : 'leave:refused') }
      } else if (action < 0.58) {
        const connection = connectionOf.get(i)
        const own = w.ctx.store.getRoomByProfileId(P(i))
        if (connection !== undefined && own !== null) { const r = w.ctx.store.kickMember(connection, pick(own.members).profileId); hit(r.ok ? 'kick:ok' : 'kick:refused') }
      } else if (action < 0.66) {
        const connection = connectionOf.get(i)
        if (connection !== undefined) {
          const r = w.ctx.store.startRoom(connection)
          hit(r.ok ? 'start:ok' : 'start:refused')
          if (r.ok) claims.set(r.start.matchId, { roomId: r.room.id, claim: r.start })
        }
      } else if (action < 0.76 && claims.size > 0) {
        const [matchId, { roomId, claim }] = pick([...claims])
        const choice = rng()
        if (choice < 0.55) {
          const match = matchFor(w, claim)
          const r = w.ctx.store.finalizeStart(roomId, claim.claimId)
          if (r.ok) { liveMatches.set(matchId, match); hit('claim:finalize') } else { w.matches.delete(matchId); hit('claim:finalize-refused') }
        } else if (choice < 0.75) { hit(w.ctx.store.abortStart(roomId, claim.claimId).ok ? 'claim:abort' : 'claim:abort-refused') }
        else { const held = w.ctx.store.holdStart(roomId, claim.claimId); if (held.ok) { if (rng() < 0.5) w.ctx.store.releaseStartHold(roomId, claim.claimId); hit('claim:hold') } }
        // Претенцията остава в модела, докато е жива (задържаният старт се решава по-късно).
        if (w.ctx.store.getRoomById(roomId)?.startMatchId !== matchId) claims.delete(matchId)
      } else if (action < 0.84 && liveMatches.size > 0) {
        const [matchId, match] = pick([...liveMatches])
        const target = pick([...match.state.playerOrder])
        const next = rng() < 0.2 ? { ...match, state: { ...match.state, phase: 'finished' as const } } : withStatus(match, target, pick(['leaving', 'eliminated'] as const))
        liveMatches.set(matchId, next); w.matches.set(matchId, next)
        w.comm.matchChanged(next)
        hit(next.state.phase === 'finished' ? 'match:finished' : 'match:leave')
      } else if (action < 0.88 && liveMatches.size > 0) {
        const [matchId] = pick([...liveMatches])
        liveMatches.delete(matchId); w.matches.delete(matchId)
        w.comm.matchRemoved(matchId)
        if (rng() < 0.4) w.comm.matchRemoved(matchId)
        hit('match:removed')
      } else if (action < 0.94) {
        w.ctx.clock.advance(pick([60_000, 5 * 60_000, 20 * 60_000]))
        hit('time')
      } else {
        const connection = connectionOf.get(i)
        if (connection !== undefined) { w.ctx.store.detachConnection(connection); connectionOf.delete(i); hit('detach') }
        else if (w.ctx.store.getRoomByProfileId(P(i)) !== null) { w.ctx.store.reconnectMember(freshConnection(i), P(i)); hit('reconnect') }
      }
      settle()
      invariants()
    }
    // Край: всичко се затваря; нищо не остава.
    w.ctx.clock.advance(60 * 60_000)
    for (const [matchId] of liveMatches) { liveMatches.delete(matchId); w.matches.delete(matchId); w.comm.matchRemoved(matchId) }
    for (const [, { roomId, claim }] of claims) { w.ctx.store.abortStart(roomId, claim.claimId); w.ctx.store.releaseStartHold(roomId, claim.claimId) }
    w.ctx.clock.advance(60 * 60_000)
    settle()
    invariants()
    eq(w.ctx.store.listRooms().map((room) => ({ id: room.id, state: room.startState, members: room.members.length, expiresAt: room.expiresAt, now: w.ctx.clock.now() })), [], 'no table survives its deadline')
    eq(w.comm.stats(), { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 }, 'nothing is tracked at the end')
    for (const [id, item] of book) {
      ok(item.aborted + item.ended + item.removed === 1, `${id}: every reserved table was released exactly once in the end (${JSON.stringify(item)})`)
    }
    ok(book.size > 5, `seed ${seed}: the model really created voice tables (${book.size})`)
    eq(w.errors, [], 'no hook failed')
  }
  for (const needed of ['create:ok', 'create:domino_room_voice_unavailable', 'join:ok', 'leave:ok', 'kick:ok', 'claim:finalize', 'claim:abort', 'claim:hold', 'match:leave', 'match:finished', 'match:removed', 'time']) {
    ok((coverage.get(needed) ?? 0) > 0, `the model exercised ${needed}`)
  }
  console.log(`        fuzz: ${operations} operations over 6 seeds; ${[...coverage].sort().map(([name, count]) => `${name}=${count}`).join(' ')}`)
})

// ═══ [8] Изолация и документация ════════════════════════════════════════════

await check('[8] изолация и документация: общите гласови модули са непроменени; свързването в index.ts е ограничено; преградата остава затворена; списъкът на масите за публичното пускане е записан', () => {
  const read = (path: string): string => readFileSync(joinPath(serverRoot, path), 'utf8')
  const indexSource = read('src/index.ts')
  // Нищо за Домино в общите гласови модули (всичко е в адаптера).
  for (const file of readdirSync(joinPath(serverRoot, 'src/voice')).filter((name) => name.endsWith('.ts'))) {
    ok(!/domino/i.test(read(`src/voice/${file}`)), `src/voice/${file} does not mention Domino`)
  }
  for (const file of ['src/tables/tableInviteService.ts', 'src/tables/tableChatService.ts', 'src/tables/gameTableRegistry.ts']) ok(!/domino/i.test(read(file)), `${file} stays game-agnostic`)
  // Свързването: адаптерът, портът и комуникацията — и нищо, което отваря преградата.
  ok(/gameId: 'domino',\s*\n\s*resolveSeat: \(profileId, table\) => dominoComm\.resolveVoiceSeat\(profileId, table\)/.test(indexSource), 'the voice game registry has the Domino adapter')
  ok(/voiceChatService\.reserveVoiceTable\(\{ gameId: 'domino', profileId, isFullAdmin: authStore\.getAccountRoleForProfile\(profileId\) === 'admin' \}\)/.test(indexSource), 'reservation goes only through the shared service, with the full-admin flag taken from the real account role (as the other games)')
  ok(indexSource.includes('voice: dominoComm.storePort') && indexSource.includes('communication: dominoComm'), 'the port and the communication layer are wired')
  // Всяка кука е вързана към ПРАВИЛНИЯ метод на общата услуга (тестът на интеграцията повтаря това свързване, затова се доказва и в самия index.ts).
  const commStart = indexSource.indexOf('const dominoComm = createDominoTableCommunication({')
  const commBlock = indexSource.slice(commStart, indexSource.indexOf('const dominoLobby = createDominoLobby({', commStart))
  ok(commStart > 0 && commBlock.length > 100, 'the communication wiring block is there')
  for (const [hook, method] of [
    ['abortReservation: (voiceTableId)', 'voiceChatService.abortReservation(voiceTableId)'],
    ['attachWaitingTable: (voiceTableId, roomId, creatorProfileId)', 'voiceChatService.attachWaitingTable(voiceTableId, roomId, creatorProfileId)'],
    ['memberSeated: (voiceTableId, profileId)', 'voiceChatService.onMemberSeated(voiceTableId, profileId)'],
    ['memberRemoved: (voiceTableId, profileId, reason)', 'voiceChatService.onMemberRemoved(voiceTableId, profileId, reason)'],
    ['waitingEnded: (voiceTableId, reason)', 'voiceChatService.onWaitingRoomEnded(voiceTableId, reason)'],
    ['matchStarted: (voiceTableId, matchId)', 'voiceChatService.onMatchStarted(voiceTableId, matchId)'],
    ['matchRemoved: (voiceTableId)', 'voiceChatService.onMatchRemoved(voiceTableId)'],
    ['describeSpeak: (voiceTableId, profileId)', 'voiceChatService.describeSpeakPreview(voiceTableId, profileId)'],
  ] as const) {
    ok(commBlock.includes(`${hook} => ${method}`), `index.ts wires ${hook.split(':')[0]} to ${method.split('(')[0]}`)
  }
  ok(/canProfileAccess: \(profileId\) => dominoLobby\.canProfileAccess\(profileId\)/.test(commBlock) && /getRoomById: \(roomId\) => dominoLobby\.store\.getRoomById\(roomId\)/.test(commBlock), 'the seat lookup uses the real table store and the real access decision')
  ok(!/paidMatchesAvailable/.test(indexSource), 'the production wiring never passes the paid-match seam (the gate stays closed until Stage 6)')
  // 5Д добави свързването на модула на мачовете (≈ +43), 5Е — канала, ангажиментите и защитите (≈ +45 споменавания); границата пази намерението — логиката не се връща в index.ts.
  // 9А добави админ настройките и прегледа (≈ +65 споменавания: полетата на PATCH, регистрацията на контролния модул и на маршрута); логиката е в integration/dominoAdminControl.ts и dominoAdminOverview.ts.
  // Етап 10 добави ≈ +13 споменавания (PATCH на настройката „платени мачове“, провайдерът на преградата, подсказката на кампаниите по достъп) — все регистрации/glue; логиката е в tables/ и integration/.
  ok((indexSource.match(/domino/gi) ?? []).length < 330, 'index.ts keeps only registrations and glue')
  // Новите модули са чисти: без таймери, случайност, логове, база, мрежа; не знаят за другите игри.
  for (const file of ['integration/dominoTableCommunication.ts', 'integration/dominoVoiceSettings.ts']) {
    const source = read(`src/games/domino/${file}`).replace(/\/\/.*$/gm, '')
    ok(!/setTimeout|setInterval|Math\.random|randomUUID|console\.|node:sqlite|from '\.\.\/\.\.\/\.\.\/index|WebSocket|svara|ludo|belot/i.test(source), `${file}: pure — no timers, randomness, logs, database or other games`)
  }
  ok(!/\bsetTimeout\b|\bsetInterval\b/.test(read('src/games/domino/tables/dominoWaitingRoomsStore.ts').replace(/\/\/.*$/gm, '')), 'the store still has no timers of its own (no absence timer)')
  // Документация: раздел 42.
  const doc = readFileSync(joinPath(repoRoot, 'docs/domino-architecture.md'), 'utf8')
  ok(/## 42\. Етап 5Г/.test(doc), 'section 42 exists')
  for (const phrase of ['оптимизиран списък на масите', 'преди публичното пускане', 'точно веднъж', 'check:domino-voice-stage5g', 'check:domino-voice-integration-stage5g', 'check:domino-voice-real-stage5g']) ok(doc.includes(phrase), `section 42 mentions "${phrase}"`)
  ok(/Етап 5Д НЕ е започнат/.test(doc), 'the status says Stage 5Д is not started')
})

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino voice Stage 5G (check:domino-voice-stage5g): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
process.exit(failedChecks === 0 ? 0 : 1)

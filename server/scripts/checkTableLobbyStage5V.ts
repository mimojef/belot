/**
 * checkTableLobbyStage5V — Етап 5В на Домино: протокол, лоби, чат на масата, покани и известия върху изолирана конструкция с РЕАЛЕН WebSocket сървър, реалния парсер и реалните общи
 * услуги (чат, покани, известие за нова маса). Production свързването е в `checkTableLobbyRealStage5V.ts` (реалният сървър). Името на скрипта нарочно не съдържа „omino“ (виж handoff-а в документацията).
 *
 *   [1]  Протокол: строг парсер (точни ключове, идентификатори, requestId, ≤ 16 полета), реалният parseClientMessage, типизиран отказ за познат тип с грешна форма
 *   [2]  Достъп: флаг + роли (admin, subadmin, pika_team, marketing, top_chat_admin); един и същ отказ при изключен флаг и при липсваща роля; без сесия; без публично показване
 *   [3]  Поток на лобито: списък, създаване, сядане, права на създателя във видовете, ръчен старт, претенция без оркестратор и с оркестратор, закриване при старт
 *   [4]  Права на създателя и премахване: само създателят, само ръчен старт, забрана за тази маса; напускане; създателят закрива масата; остарели и повторени команди
 *   [5]  Излизане от изгледа и връщане: списъкът не освобождава мястото; затворена връзка пази мястото до срока; reconnect през списъка; остарели връзки не пипат нищо; срок
 *   [6]  Конкурентни команди: състезание за последното място, двойно създаване/старт/напускане, сядане и напускане в един тик
 *   [7]  Заключени маси и покани (реалната услуга): без покана не сяда; приемане дава право; повторена покана и повторен отговор; премахнатият; роля; срок на поканата; затваряне отменя
 *   [8]  Чат на масата (общата услуга): само седнал участник с достъп, само живата връзка; край с масата
 *   [9]  Известие за нова маса (общото): само отключена маса, само получатели с достъп, не към създателя
 *   [10] Участие в друга игра, допустимост на входа, бариера и преграда за платени мачове (по подразбиране в production)
 *   [11] Без скрити данни и без публично показване: списъкът, чат и покани не разкриват вътрешно състояние; потребител без достъп не вижда нищо
 *   [12] Изолация и документация: единствените точки на свързване, шевът за платени мачове не излиза от tables/ и тестовете, раздел 41
 *
 * Пускане: npm run check:domino-lobby-stage5v (от папка server). Само локален WebSocket на порт 0; без база, без реален часовник.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join as joinPath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import {
  DOMINO_CREATE_ROOM_MAX_FIELDS,
  DOMINO_LOBBY_MESSAGE_TYPES,
  parseDominoLobbyMessage,
  readDominoRequestId,
} from '../src/games/domino/protocol/dominoLobbyProtocol.js'
import { createDominoCrossGameFinder, isKnownCrossGameLocation } from '../src/games/domino/integration/dominoCrossGame.js'
import { DOMINO_ALLOWED_ROLES, checkDominoCrossGame } from '../src/games/domino/tables/index.js'
import { startLobbyHarness, type Frame, type HarnessOptions, type HarnessUser, type LobbyHarness, type TestClient } from './tableLobbyTestHarness.js'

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

/** Изпълнява сценарий върху нова конструкция и я спира винаги. */
async function withHarness(options: HarnessOptions, scenario: (h: LobbyHarness) => Promise<void>): Promise<void> {
  const h = await startLobbyHarness(options)
  try {
    await scenario(h)
    eq(h.state.errors, [], 'no internal error was reported by the lobby, the store or the shared services')
  } finally {
    await h.stop()
  }
}

const CREATE = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15, ...extra })
const ROOM_FRAMES = ['domino_room_updated', 'domino_error', 'cross_game_commitment_blocked']

/** Изпраща команда и връща първия отговор (изглед на масата, отказ или попъп за друга игра). */
async function ask(client: TestClient, message: Record<string, unknown>, accept: readonly string[] = ROOM_FRAMES): Promise<Frame> {
  const from = client.mark()
  client.send(message)
  return client.until(`reply to ${String(message.type)}`, () => client.frames.slice(from).find((frame) => accept.includes(frame.type)))
}
const create = (client: TestClient, extra: Record<string, unknown> = {}): Promise<Frame> => ask(client, CREATE(extra))
const join = (client: TestClient, roomId: string): Promise<Frame> => ask(client, { type: 'join_domino_room', roomId })
const lastFrame = (client: TestClient, type: string): Frame | undefined => [...client.frames].reverse().find((frame) => frame.type === type)
const list = async (client: TestClient): Promise<Frame> => {
  const from = client.mark()
  client.send({ type: 'request_domino_rooms_list' })
  return client.next('domino_rooms_list', from)
}
/** Администратор + връзка, абониран за списъка. */
async function admin(h: LobbyHarness, role = 'admin'): Promise<{ user: HarnessUser; client: TestClient }> {
  const user = h.addUser(role)
  const client = await h.connect(user)
  await list(client)
  return { user, client }
}
const names = (view: Frame): string[] => view.players.map((player: Frame) => player.profileId)

// ── [1] Протокол ────────────────────────────────────────────────────────────

await check('[1] протокол: строг парсер (точни ключове, идентификатори, requestId, ≤ 16 полета); реалният parseClientMessage; типизиран отказ за познат тип с грешна форма', async () => {
  eq([...DOMINO_LOBBY_MESSAGE_TYPES].sort(), ['create_domino_room', 'join_domino_room', 'leave_domino_room', 'remove_domino_room_player', 'request_domino_games_list', 'request_domino_rooms_list', 'start_domino_room'])
  // Валидни форми.
  eq(parseDominoLobbyMessage({ type: 'request_domino_rooms_list' }), { type: 'request_domino_rooms_list' })
  eq(parseDominoLobbyMessage({ type: 'request_domino_rooms_list', requestId: 'r-1' }), { type: 'request_domino_rooms_list', requestId: 'r-1' })
  eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', requestId: 'g-1' }), { type: 'request_domino_games_list', requestId: 'g-1' })
  eq(parseDominoLobbyMessage({ type: 'request_domino_games_list', roomId: 'x' }), null)
  for (const type of ['join_domino_room', 'leave_domino_room', 'start_domino_room'] as const) eq(parseDominoLobbyMessage({ type, roomId: 'abc', requestId: 'q' }), { type, requestId: 'q', roomId: 'abc' })
  eq(parseDominoLobbyMessage({ type: 'remove_domino_room_player', roomId: 'r', targetProfileId: 'p' }), { type: 'remove_domino_room_player', roomId: 'r', targetProfileId: 'p' })
  const created = parseDominoLobbyMessage({ type: 'create_domino_room', capacity: 4, entryFee: 5000, startMode: 'auto', waitMinutes: 30, requestId: 'x' })
  ok(created !== null && created.type === 'create_domino_room' && created.requestId === 'x' && Object.isFrozen(created.fields), 'create keeps the request fields frozen')
  eq(created !== null && created.type === 'create_domino_room' ? { ...created.fields } : null, { capacity: 4, entryFee: 5000, startMode: 'auto', waitMinutes: 30 })
  // Невалидни форми → null (познат тип с грешна форма; типизираният отказ е в лобито).
  const long = 'x'.repeat(129)
  const bad: unknown[] = [
    { type: 'join_domino_room' }, { type: 'join_domino_room', roomId: '' }, { type: 'join_domino_room', roomId: 5 }, { type: 'join_domino_room', roomId: long }, { type: 'join_domino_room', roomId: ' padded ' },
    { type: 'join_domino_room', roomId: 'ok', extra: 1 }, { type: 'join_domino_room', roomId: 'ok', requestId: '' }, { type: 'join_domino_room', roomId: 'ok', requestId: 'r'.repeat(65) }, { type: 'join_domino_room', roomId: 'ok', requestId: 7 },
    { type: 'leave_domino_room' }, { type: 'start_domino_room', roomId: null }, { type: 'remove_domino_room_player', roomId: 'r' }, { type: 'remove_domino_room_player', roomId: 'r', targetProfileId: '' },
    { type: 'remove_domino_room_player', roomId: 'r', targetProfileId: 'p', teams: true }, { type: 'request_domino_rooms_list', page: 2 },
    JSON.parse('{"type":"join_domino_room","roomId":"ok","__proto__":{"x":1}}'),
    JSON.parse(`{"type":"create_domino_room",${Array.from({ length: DOMINO_CREATE_ROOM_MAX_FIELDS + 1 }, (_, index) => `"f${index}":1`).join(',')}}`),
  ]
  for (const input of bad) eq(parseDominoLobbyMessage(input as Record<string, unknown>), null, JSON.stringify(input).slice(0, 80))
  eq(parseDominoLobbyMessage({ type: 'ping' }), null, 'not a lobby message')
  eq(readDominoRequestId({ requestId: 'ok' }), 'ok')
  eq([readDominoRequestId(null), readDominoRequestId({ requestId: 5 }), readDominoRequestId({ requestId: '' })], [undefined, undefined, undefined])
  // Реалният общ парсер маршрутизира към тях; чат и покани за gameId 'domino' минават през ОБЩИТЕ съобщения.
  eq(parseClientMessage('{"type":"join_domino_room","roomId":"r1"}'), { type: 'join_domino_room', roomId: 'r1' })
  eq(parseClientMessage('{"type":"join_domino_room"}'), null)
  eq(parseClientMessage('{"type":"subscribe_table_chat","gameId":"domino","tableId":"t"}'), { type: 'subscribe_table_chat', gameId: 'domino', tableId: 't' })
  eq(parseClientMessage('{"type":"invite_to_table","gameId":"domino","tableId":"t","toProfileIds":["a"]}'), { type: 'invite_to_table', gameId: 'domino', tableId: 't', toProfileIds: ['a'] })
  // Върху реалния сървър: познат тип с грешна форма → типизиран отказ (с requestId, ако е валиден); непознат → общият отказ.
  await withHarness({}, async (h) => {
    const { client } = await admin(h)
    for (const raw of ['{"type":"join_domino_room","requestId":"r9"}', '{"type":"start_domino_room","roomId":5,"requestId":"r9"}', '{"type":"remove_domino_room_player","roomId":"a","targetProfileId":"b","x":1,"requestId":"r9"}']) {
      const from = client.mark()
      client.sendRaw(raw)
      const frame = await client.next('domino_error', from)
      eq([frame.code, frame.requestId], ['invalid_input', 'r9'], raw)
    }
    const from = client.mark()
    client.sendRaw('{"type":"join_domino_room","roomId":"a","requestId":""}')
    eq((await client.next('domino_error', from)).requestId, undefined, 'an invalid requestId is not echoed')
    const unknownFrom = client.mark()
    client.sendRaw('not json')
    eq((await client.next('error', unknownFrom)).message, 'Invalid message payload.')
    // Невалиден JSON и непознат тип не са съобщения на Домино.
    client.sendRaw('{"type":"domino_unknown"}')
    await client.barrier()
    eq(client.since(unknownFrom, 'domino_error'), [])
    // Структурата на заявката: общият парсер на 5А отказва с точен код и поле (никога тихо коригиране).
    for (const [extra, code, field] of [[{ capacity: 3 }, 'invalid_capacity', 'capacity'], [{ waitMinutes: undefined }, 'invalid_wait_minutes', 'waitMinutes'], [{ teams: true }, 'unknown_field', 'teams'], [{ startMode: 'random' }, 'invalid_start_mode', 'startMode'], [{ entryFee: 50 }, 'invalid_entry_fee', 'entryFee'], [{ turnSeconds: 7 }, 'invalid_turn_seconds', 'turnSeconds'], [{ locked: 'yes' }, 'invalid_locked', 'locked'], [{ botCount: 1 }, 'unknown_field', 'botCount']] as const) {
      const reply = await ask(client, { ...CREATE(extra as Record<string, unknown>), requestId: 'c' })
      eq([reply.type, reply.code, reply.field, reply.requestId], ['domino_error', code, field, 'c'], `${code}`)
    }
    eq(h.store.listRooms(), [], 'nothing was created')
  })
})

// ── [2] Достъп ──────────────────────────────────────────────────────────────

await check('[2] достъп: флаг + роли; един и същ отказ при изключен флаг и при липсваща роля; без сесия; седнал участник може да напусне; без абонамент за отказаните', async () => {
  await withHarness({}, async (h) => {
    // Всички пет роли могат да ползват лобито.
    for (const role of DOMINO_ALLOWED_ROLES) {
      const user = h.addUser(role)
      const client = await h.connect(user)
      const reply = await ask(client, { type: 'request_domino_rooms_list' }, ['domino_rooms_list', 'domino_error'])
      eq(reply.type, 'domino_rooms_list', role)
      await client.close()
    }
    // Роля без право (и непозната роля): ЕДИН и същ отказ за всички съобщения.
    const allMessages: Array<Record<string, unknown>> = [
      { type: 'request_domino_rooms_list' }, CREATE(), { type: 'join_domino_room', roomId: 'r' }, { type: 'leave_domino_room', roomId: 'r' }, { type: 'start_domino_room', roomId: 'r' },
      { type: 'remove_domino_room_player', roomId: 'r', targetProfileId: 'p' },
    ]
    const denied: Frame[][] = []
    for (const role of ['user', 'vip', 'moderator', 'ADMIN', ' admin', '']) {
      const user = h.addUser(role)
      const client = await h.connect(user)
      const replies: Frame[] = []
      for (const message of allMessages) replies.push(await ask(client, { ...message, requestId: 'q' }, ['domino_error', 'domino_rooms_list', 'domino_room_updated']))
      ok(replies.every((reply) => reply.type === 'domino_error' && reply.code === 'domino_not_available' && reply.requestId === 'q'), `role ${JSON.stringify(role)} is denied uniformly`)
      const rawFrom = client.mark()
      client.sendRaw('{"type":"join_domino_room"}')
      eq((await client.next('domino_error', rawFrom)).code, 'domino_not_available', 'a malformed message gets the same access refusal')
      denied.push(replies)
    }
    eq(h.store.listRooms(), [], 'no table was created by a denied role')
    // Флагът е първи: при изключен флаг и администраторът получава ТОЧНО същия отказ — не се разкрива дали играта е изключена или ролята липсва.
    const flagOffAdmin = h.addUser('admin')
    const flagClient = await h.connect(flagOffAdmin)
    h.state.featureEnabled = false
    const replies: Frame[] = []
    for (const message of allMessages) replies.push(await ask(flagClient, { ...message, requestId: 'q' }, ['domino_error', 'domino_rooms_list', 'domino_room_updated']))
    eq(replies, denied[0], 'flag OFF gives exactly the same refusal as a missing role')
    h.state.featureEnabled = true
    // Без сесия (валидна връзка, но няма авторитетна сесия) → unauthenticated.
    const guest = h.addUser('admin')
    const guestClient = await h.connect(guest)
    h.state.sessionless.add(guest.profileId)
    eq((await ask(guestClient, { type: 'request_domino_rooms_list' })).code, 'unauthenticated')
    h.state.sessionless.delete(guest.profileId)
  })
  // Седнал участник, който е загубил достъп, може само да напусне масата (безопасно действие); за останалото получава същия отказ като всеки без достъп.
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const bUser = h.addUser('marketing')
    const b = await h.connect(bUser)
    await list(b)
    const room = (await create(a.client)).room
    await join(b, room.id)
    bUser.role = 'user' // ролята е отнета
    eq((await ask(b, { type: 'start_domino_room', roomId: room.id })).code, 'domino_not_available')
    eq((await ask(b, { type: 'join_domino_room', roomId: room.id })).code, 'domino_not_available')
    const from = b.mark()
    b.send({ type: 'leave_domino_room', roomId: room.id })
    eq((await b.next('domino_room_left', from)).reason, 'left', 'a seated member may still leave')
    await a.client.until('the creator sees the member gone', () => lastFrame(a.client, 'domino_room_updated')?.room.players.length === 1)
    // Вече не седи и няма достъп → същият „няма достъп“ (не „няма такава маса“): не се разкрива съществуването на масите.
    eq((await ask(b, { type: 'leave_domino_room', roomId: room.id })).code, 'domino_not_available')
    // Отказаният вече не е абониран: следваща промяна не му праща списък.
    const mark = b.mark()
    const other = await admin(h)
    await create(other.client)
    await b.barrier()
    eq(b.since(mark, 'domino_rooms_list'), [])
  })
})

// ── [3] Поток на лобито ─────────────────────────────────────────────────────

await check('[3] поток на лобито: списък, създаване, сядане, изгледи по права, ръчен старт; претенция без оркестратор (връща се) и с оркестратор (старт → напускане на чакалнята)', async () => {
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h, 'marketing')
    const initial = lastFrame(a.client, 'domino_rooms_list')!
    eq([initial.rooms, initial.ownRoomId], [[], null], 'an empty list and no own table')
    const aFrom = a.client.mark()
    const bFrom = b.client.mark()
    // Създаване: изглед за създателя; другите абонирани получават СПИСЪКА, не изгледа на масата.
    const reply = await ask(a.client, { ...CREATE(), requestId: 'c1' })
    eq(reply.type, 'domino_room_updated')
    const room = reply.room
    eq([room.capacity, room.entryFee, room.startMode, room.turnSeconds, room.waitMinutes, room.locked, room.voice, room.state, room.freeSeats], [2, 5000, 'manual', 15, 15, false, false, 'waiting', 1])
    eq(room.viewer, { seated: true, isCreator: true, removed: false, authorized: false, canStart: false, canRemovePlayers: true })
    eq(names(room), [a.user.profileId])
    const broadcast = await b.client.next('domino_rooms_list', bFrom, (frame) => frame.rooms.length === 1)
    eq([broadcast.rooms[0].id, broadcast.rooms[0].viewer.seated, broadcast.ownRoomId], [room.id, false, null])
    eq(b.client.since(bFrom, 'domino_room_updated'), [], 'a non-member never receives the room update')
    // Сядане: и двамата получават състоянието със СВОИТЕ права.
    const joined = await join(b.client, room.id)
    eq(joined.type, 'domino_room_updated')
    eq(joined.room.viewer, { seated: true, isCreator: false, removed: false, authorized: false, canStart: false, canRemovePlayers: false })
    const creatorView = await a.client.next('domino_room_updated', aFrom, (frame) => frame.room.players.length === 2)
    eq([creatorView.room.viewer.canStart, creatorView.room.freeSeats, names(creatorView.room)], [true, 0, [a.user.profileId, b.user.profileId]], 'the creator may start a full manual table')
    await b.client.until('own table in the list', () => lastFrame(b.client, 'domino_rooms_list')?.ownRoomId === room.id)
    // Ръчен старт без оркестратор (production 5В): претенцията веднага се връща, участниците получават отказ; масата пак чака.
    const a1 = a.client.mark()
    const b1 = b.client.mark()
    a.client.send({ type: 'start_domino_room', roomId: room.id, requestId: 's1' })
    for (const [client, from] of [[a.client, a1], [b.client, b1]] as const) eq((await client.next('domino_error', from)).code, 'domino_start_unavailable')
    eq(a.client.since(a1, 'domino_room_updated').map((frame) => frame.room.state), ['starting', 'waiting'], 'starting, then back to waiting')
    eq(h.store.getRoomById(room.id)?.startState, 'idle')
  })
  await withHarness({ recordClaims: true }, async (h) => {
    const a = await admin(h)
    const b = await admin(h, 'subadmin')
    const room = (await create(a.client, { startMode: 'auto' })).room
    const a0 = a.client.mark()
    const b0 = b.client.mark()
    // Автоматичен старт при запълване: претенцията е в същата стъпка; оркестраторът я получава; участниците виждат „starting“.
    await join(b.client, room.id)
    await a.client.next('domino_room_updated', a0, (frame) => frame.room.state === 'starting')
    await b.client.next('domino_room_updated', b0, (frame) => frame.room.state === 'starting')
    eq(h.state.claims.length, 1)
    eq([h.state.claims[0]!.claim.trigger, h.state.claims[0]!.claim.profileIds, h.state.claims[0]!.claim.capacity], ['auto', [a.user.profileId, b.user.profileId], 2])
    eq(b.client.since(b0, 'domino_error'), [], 'no refusal when the start is taken')
    // Жив старт: командите, които променят състава, се отказват.
    eq((await ask(a.client, { type: 'leave_domino_room', roomId: room.id })).code, 'domino_room_start_pending')
    eq((await ask(a.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId })).code, 'domino_room_start_pending', 'a live start locks the roster')
    eq((await ask(a.client, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_start_pending')
    // Оркестраторът доказва записа → масата се закрива като „started“; участниците напускат чакалнята; списъкът се изчиства.
    const claim = h.state.claims[0]!.claim
    const a1 = a.client.mark()
    const b1 = b.client.mark()
    ok(h.store.finalizeStart(claim.roomId, claim.claimId).ok)
    eq((await a.client.next('domino_room_left', a1)).reason, 'started')
    eq((await b.client.next('domino_room_left', b1)).reason, 'started')
    await b.client.until('the list is empty', () => lastFrame(b.client, 'domino_rooms_list')?.rooms.length === 0)
    eq(lastFrame(b.client, 'domino_rooms_list')?.ownRoomId, null)
  })
})

// ── [4] Права на създателя, премахване, напускане ───────────────────────────

await check('[4] права на създателя и премахване: само създателят, само ръчен старт, забрана за ТАЗИ маса; напускане; създателят закрива масата; остарели и повторени команди', async () => {
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const c = await admin(h)
    const d = await admin(h)
    const room = (await create(a.client, { capacity: 4 })).room
    for (const guest of [b, c, d]) await join(guest.client, room.id)
    await a.client.until('four seated', () => lastFrame(a.client, 'domino_room_updated')?.room.players.length === 4)
    // Права: не-създател не стартира и не премахва; създателят не премахва себе си; непознат/остарял roomId не засяга нищо.
    eq((await ask(b.client, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_not_host')
    eq((await ask(b.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: c.user.profileId })).code, 'domino_room_not_host')
    eq((await ask(a.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: a.user.profileId })).code, 'domino_room_invalid_target')
    eq((await ask(a.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: 'nobody' })).code, 'domino_room_invalid_target')
    for (const message of [{ type: 'start_domino_room', roomId: 'other-room' }, { type: 'leave_domino_room', roomId: 'other-room' }, { type: 'remove_domino_room_player', roomId: 'other-room', targetProfileId: b.user.profileId }]) {
      eq((await ask(a.client, message)).code, 'domino_room_not_found', `a stale ${message.type} does not touch the current table`)
    }
    eq(h.store.getRoomById(room.id)?.members.length, 4)
    // Премахване: премахнатият получава причината; останалите — новото състояние; забраната важи само за тази маса.
    const b0 = b.client.mark()
    const c0 = c.client.mark()
    a.client.send({ type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId, requestId: 'rm' })
    eq((await b.client.next('domino_room_left', b0)).reason, 'removed')
    const afterRemoval = await c.client.next('domino_room_updated', c0, (frame) => frame.room.players.length === 3)
    eq(names(afterRemoval.room), [a.user.profileId, c.user.profileId, d.user.profileId])
    eq((await join(b.client, room.id)).code, 'domino_room_removed', 'the removed profile cannot sit again at THIS table')
    const bList = await list(b.client)
    eq(bList.rooms[0].viewer, { seated: false, isCreator: false, removed: true, authorized: false, canStart: false, canRemovePlayers: false })
    eq((await ask(a.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId })).code, 'domino_room_invalid_target', 'a repeated removal is refused')
    const other = (await create(b.client)).room
    ok(other.id !== room.id, 'the removed player may create/sit at another table')
    await b.client.close()
    // Ръчен старт само при пълна маса.
    eq((await ask(a.client, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_not_full')
    // Напускане: обикновен участник освобождава мястото; повторната команда е отказана без следа.
    const d0 = d.client.mark()
    d.client.send({ type: 'leave_domino_room', roomId: room.id })
    eq((await d.client.next('domino_room_left', d0)).reason, 'left')
    eq((await ask(d.client, { type: 'leave_domino_room', roomId: room.id })).code, 'domino_room_not_found')
    eq(h.store.getRoomById(room.id)?.members.length, 2)
    // Създателят напуска: масата се закрива, останалите се освобождават без наказание.
    const a0 = a.client.mark()
    const c1 = c.client.mark()
    a.client.send({ type: 'leave_domino_room', roomId: room.id })
    eq((await a.client.next('domino_room_left', a0)).reason, 'left')
    eq((await c.client.next('domino_room_left', c1)).reason, 'closed')
    await a.client.barrier()
    await c.client.barrier()
    eq(a.client.since(a0, 'domino_room_left').length, 1, 'the leaving creator is told exactly once')
    eq(c.client.since(c1, 'domino_room_updated'), [], 'no intermediate update when the table closes')
    eq(h.store.getRoomById(room.id), null)
    await a.client.until('the list is empty', () => lastFrame(a.client, 'domino_rooms_list')?.rooms.every((view: Frame) => view.id !== room.id))
    ok((await create(c.client)).type === 'domino_room_updated', 'the released player may create a new table at once')
  })
  // При автоматичен старт премахване не е позволено; създателят не може да стартира ръчно.
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const room = (await create(a.client, { capacity: 4, startMode: 'auto' })).room
    await join(b.client, room.id)
    eq((await ask(a.client, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId })).code, 'domino_room_removal_unavailable')
    eq((await ask(a.client, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_not_manual')
    eq(h.store.getRoomById(room.id)?.members.length, 2)
  })
})

// ── [5] Излизане от изгледа, връщане, остарели връзки, срок ─────────────────

await check('[5] излизане от изгледа и връщане: списъкът не освобождава мястото; затворена връзка го пази до срока; reconnect през списъка; остарели връзки не пипат нищо; без таймер за отсъствие', async () => {
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const room = (await create(a.client, { capacity: 4, waitMinutes: 10 })).room
    await join(b.client, room.id)
    const third = await admin(h)
    const otherRoom = (await create(third.client, { capacity: 2 })).room
    // (1) Излизане от изгледа: разглеждането на списъка и на чуждите маси не освобождава мястото; докато седи, не може да седне другаде.
    for (let index = 0; index < 3; index += 1) {
      const view = await list(b.client)
      eq([view.ownRoomId, view.rooms.length], [room.id, 2])
    }
    eq(h.store.getRoomByProfileId(b.user.profileId)?.id, room.id)
    eq((await join(b.client, otherRoom.id)).code, 'domino_room_duplicate_member')
    // (2) Затворена връзка не е напускане: мястото се пази, създателят не получава „напусна“.
    const a0 = a.client.mark()
    await b.client.close()
    await a.client.until('the server saw the close', () => h.store.getRoomById(room.id)?.members[1]?.connectionId === null)
    eq(h.store.getRoomById(room.id)?.members.map((member) => member.profileId), [a.user.profileId, b.user.profileId], 'the seat is kept')
    eq(a.client.since(a0, 'domino_room_left'), [])
    eq(h.clock.pending(), h.store.stats().rooms, 'no absence timer: the only timers are the table deadlines')
    // (3) Връщане: нова връзка + заявка за списъка → мястото се връща към нея (същият ред), старата не е влязла в играта.
    const b2 = await h.connect(b.user)
    const r0 = b2.mark()
    b2.send({ type: 'request_domino_rooms_list' })
    const back = await b2.next('domino_room_updated', r0)
    eq([back.room.id, back.room.viewer.seated, names(back.room)], [room.id, true, [a.user.profileId, b.user.profileId]])
    eq((await b2.next('domino_rooms_list', r0)).ownRoomId, room.id)
    eq(h.store.getRoomById(room.id)?.members[1]?.connectionId, b2.connectionId)
    // (4) Остарели връзки (W2): новата връзка на A изтласква старата; закъснели команди от старата нямат отговор и ефект.
    const a2 = await h.connect(a.user)
    const s0 = a.client.mark()
    for (const message of [{ type: 'leave_domino_room', roomId: room.id }, { type: 'start_domino_room', roomId: room.id }, { type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId }, CREATE(), { type: 'join_domino_room', roomId: otherRoom.id }, { type: 'request_domino_rooms_list' }]) a.client.send(message)
    await a.client.barrier()
    eq(a.client.since(s0).filter((frame) => frame.type.startsWith('domino_')), [], 'a displaced connection gets no reply and changes nothing')
    eq([h.store.getRoomById(room.id)?.members.length, h.store.stats().rooms], [2, 2])
    // Новата връзка се връща през списъка; затварянето на старата след това не освобождава мястото.
    const c0 = a2.mark()
    a2.send({ type: 'request_domino_rooms_list' })
    eq((await a2.next('domino_room_updated', c0)).room.id, room.id)
    await a.client.close()
    eq(h.store.getRoomById(room.id)?.members[0]?.connectionId, a2.connectionId, 'a stale close does not take the seat from the live connection')
    eq((await ask(a2, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_not_full', 'the live connection acts normally')
    // (5) Мястото се пази ТОЧНО до общия срок: всички са офлайн, 1 ms преди срока масата е цяла; точно в срока се закрива.
    await a2.close()
    await b2.close()
    await third.client.close()
    await a.client.until('closed', () => h.store.getRoomByConnectionId(a2.connectionId) === null)
    h.clock.advance(10 * 60_000 - 1)
    eq(h.store.getRoomById(room.id)?.members.length, 2, 'the absent members keep their seats until the deadline')
    const a3 = await h.connect(a.user)
    const e0 = a3.mark()
    a3.send({ type: 'request_domino_rooms_list' })
    await a3.next('domino_room_updated', e0)
    h.clock.advance(1)
    eq((await a3.next('domino_room_left', e0)).reason, 'expired', 'at the common deadline the table closes for the returned member')
    eq([h.store.getRoomById(room.id), h.store.getRoomByProfileId(b.user.profileId)], [null, null])
    // Върналият се след срока не намира маса (и няма „призрачно“ състояние).
    const b3 = await h.connect(b.user)
    const f0 = b3.mark()
    b3.send({ type: 'request_domino_rooms_list' })
    const afterDeadline = await b3.next('domino_rooms_list', f0)
    eq([afterDeadline.ownRoomId, b3.since(f0, 'domino_room_updated')], [null, []])
  })
})

// ── [6] Конкурентни команди ─────────────────────────────────────────────────

await check('[6] конкурентни команди: състезание за последното място (ръчна и автоматична маса), двойно създаване/старт/напускане, сядане+напускане и премахване+напускане в един тик', async () => {
  await withHarness({ recordClaims: true }, async (h) => {
    const a = await admin(h)
    const racers = [await admin(h), await admin(h), await admin(h), await admin(h)]
    const outcomes = (marks: number[]): Array<{ seated: boolean; full: boolean }> => racers.map((racer, index) => ({
      seated: racer.client.since(marks[index]!, 'domino_room_updated').some((frame) => frame.room.viewer.seated),
      full: racer.client.since(marks[index]!, 'domino_error').some((frame) => frame.code === 'domino_room_full'),
    }))
    // Ръчна маса, едно свободно място, четирима кандидати в един тик: точно един печели, останалите получават „пълна“.
    const room = (await create(a.client, { capacity: 2 })).room
    let marks = racers.map((racer) => racer.client.mark())
    for (const racer of racers) racer.client.send({ type: 'join_domino_room', roomId: room.id })
    for (const racer of racers) await racer.client.barrier()
    let result = outcomes(marks)
    eq([result.filter((item) => item.seated).length, result.filter((item) => item.full).length], [1, 3])
    eq(h.store.getRoomById(room.id)?.members.length, 2)
    // Автоматична маса: състезанието дава точно ЕДНА претенция.
    const claimsBefore = h.state.claims.length
    const autoRoom = (await create(racers.find((_, index) => result[index]!.seated === false)!.client, { capacity: 2, startMode: 'auto' })).room
    const lateComers = [await admin(h), await admin(h)]
    marks = lateComers.map((client) => client.client.mark())
    for (const lateComer of lateComers) lateComer.client.send({ type: 'join_domino_room', roomId: autoRoom.id })
    for (const lateComer of lateComers) await lateComer.client.barrier()
    eq(h.state.claims.length - claimsBefore, 1, 'exactly one start claim for the last seat of an auto table')
    eq(lateComers.map((lateComer, index) => lateComer.client.since(marks[index]!, 'domino_error').some((frame) => frame.code === 'domino_room_full')).sort(), [false, true])
  })
  await withHarness({ recordClaims: true }, async (h) => {
    // Двойно създаване: първото успява, второто е „вече участваш“; една маса.
    const a = await admin(h)
    const from = a.client.mark()
    a.client.send({ ...CREATE(), requestId: 'x1' })
    a.client.send({ ...CREATE(), requestId: 'x2' })
    await a.client.barrier()
    eq(a.client.since(from, 'domino_room_updated').length, 1)
    eq(a.client.since(from, 'domino_error').map((frame) => [frame.code, frame.requestId]), [['domino_room_duplicate_member', 'x2']])
    eq(h.store.listRooms().length, 1)
    // Двойно натискане на „Старт“ върху пълна ръчна маса: една претенция; втората команда — „стартът се проверява“.
    const b = await admin(h)
    const room = h.store.listRooms()[0]!
    await join(b.client, room.id)
    const s0 = a.client.mark()
    a.client.send({ type: 'start_domino_room', roomId: room.id, requestId: 's1' })
    a.client.send({ type: 'start_domino_room', roomId: room.id, requestId: 's2' })
    await a.client.barrier()
    eq(h.state.claims.length, 1)
    eq(a.client.since(s0, 'domino_error').map((frame) => [frame.code, frame.requestId]), [['domino_room_start_pending', 's2']])
    // Напускане по време на старта и повторено напускане: отказани, масата е непроменена.
    eq((await ask(b.client, { type: 'leave_domino_room', roomId: room.id })).code, 'domino_room_start_pending')
    eq(h.store.getRoomById(room.id)?.members.length, 2)
  })
  await withHarness({}, async (h) => {
    // Сядане и напускане в един тик (по реда на пристигане): краен резултат — не седи, един `left`, без вътрешна грешка.
    const a = await admin(h)
    const b = await admin(h)
    const room = (await create(a.client, { capacity: 4 })).room
    const from = b.client.mark()
    b.client.send({ type: 'join_domino_room', roomId: room.id })
    b.client.send({ type: 'leave_domino_room', roomId: room.id })
    await b.client.barrier()
    eq(b.client.since(from, 'domino_room_left').map((frame) => frame.reason), ['left'])
    eq(h.store.getRoomByProfileId(b.user.profileId), null)
    // Премахване и напускане на същия играч в един тик: изходът зависи от реда, но играчът излиза точно веднъж и никой не получава втори „напуснал“.
    await join(b.client, room.id)
    const c = await admin(h)
    await join(c.client, room.id)
    const marker = b.client.mark()
    a.client.send({ type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId })
    b.client.send({ type: 'leave_domino_room', roomId: room.id })
    await a.client.barrier()
    await b.client.barrier()
    eq(b.client.since(marker, 'domino_room_left').length, 1, 'exactly one exit for the player')
    eq(h.store.getRoomByProfileId(b.user.profileId), null)
    eq(h.store.getRoomById(room.id)?.members.map((member) => member.profileId), [a.user.profileId, c.user.profileId])
    // Много създатели едновременно: всеки има своя маса, без смесване на състава.
    const makers = [await admin(h), await admin(h), await admin(h), await admin(h)]
    const marks = makers.map((maker) => maker.client.mark())
    for (const maker of makers) maker.client.send(CREATE({ capacity: 2 }))
    for (const maker of makers) await maker.client.barrier()
    const created = makers.map((maker, index) => maker.client.since(marks[index]!, 'domino_room_updated')[0]!.room)
    eq(new Set(created.map((view) => view.id)).size, 4)
    for (const [index, view] of created.entries()) eq(names(view), [makers[index]!.user.profileId])
  })
})

// ── [7] Заключени маси и покани ─────────────────────────────────────────────

await check('[7] заключени маси и покани (РЕАЛНАТА услуга): без покана не сяда; приемането дава само право; повторена покана/отговор; премахнатият; без роля; срок; затваряне; остарели връзки', async () => {
  await withHarness({ recordClaims: true }, async (h) => {
    const a = await admin(h)
    const b = await admin(h, 'marketing')
    const c = await admin(h, 'pika_team')
    const dUser = h.addUser('user')
    const d = await h.connect(dUser)
    h.befriend(a.user, b.user)
    h.befriend(a.user, dUser)
    const room = (await create(a.client, { capacity: 4, locked: true })).room
    eq([room.locked, room.viewer.authorized], [true, true], 'the creator holds the right to sit')
    const inviteTo = async (client: TestClient, ids: string[], tableId = room.id): Promise<Frame> => {
      const from = client.mark()
      client.send({ type: 'invite_to_table', gameId: 'domino', tableId, toProfileIds: ids })
      return client.until('invite reply', () => client.frames.slice(from).find((frame) => frame.type === 'table_invite_result' || frame.type === 'table_invite_error'))
    }
    const respond = async (client: TestClient, inviteId: string, accept: boolean, expect: string): Promise<Frame> => {
      const from = client.mark()
      client.send({ type: 'respond_table_invite', gameId: 'domino', inviteId, accept })
      return client.next(expect, from)
    }
    // Заключена маса: без покана не сяда (нито приятел, нито друг профил с достъп) — преди каквото и да е друго.
    eq((await join(b.client, room.id)).code, 'domino_room_locked')
    eq((await join(c.client, room.id)).code, 'domino_room_locked')
    // Покана: приятел с достъп → изпратена; не-приятел, приятел без достъп и непознат профил → отказ с причина (както при другите игри).
    const result = await inviteTo(a.client, [b.user.profileId, c.user.profileId, dUser.profileId, 'ghost'])
    eq(result.sent.map((item: Frame) => item.toProfileId), [b.user.profileId])
    eq(result.rejected.map((item: Frame) => [item.toProfileId, item.code]).sort(), [[c.user.profileId, 'not_friend'], [dUser.profileId, 'no_game_access'], ['ghost', 'not_friend']].sort())
    const received = await b.client.next('table_invite_received', 0)
    eq([received.gameId, received.tableId, received.fromProfileId], ['domino', room.id, a.user.profileId])
    // Повторена покана до същия профил — отказ „вече поканен“.
    eq((await inviteTo(a.client, [b.user.profileId])).rejected, [{ toProfileId: b.user.profileId, code: 'already_invited' }])
    // Приемане: само право за сядане, не сяда; повторният отговор е „няма такава покана“.
    const inviteId = result.sent[0].inviteId as string
    await respond(b.client, inviteId, true, 'table_invite_accept_confirmed')
    await a.client.next('table_invite_accepted', 0)
    eq(h.store.getRoomById(room.id)?.members.length, 1, 'accepting does not seat the player')
    eq((await respond(b.client, inviteId, true, 'table_invite_error')).code, 'invite_not_found', 'a repeated answer is refused')
    const stateFrom = b.client.mark()
    b.client.send({ type: 'request_table_invite_state', gameId: 'domino' })
    eq((await b.client.next('table_invite_state', stateFrom)).authorizedTableIds, [room.id], 'the own right to sit survives a refresh')
    const joined = await join(b.client, room.id)
    eq([joined.type, joined.room.viewer.authorized, joined.room.players.length], ['domino_room_updated', true, 2])
    eq((await join(c.client, room.id)).code, 'domino_room_locked', 'another profile still cannot sit')
    // Премахнатият губи правото и не може да бъде поканен отново на ТАЗИ маса.
    a.client.send({ type: 'remove_domino_room_player', roomId: room.id, targetProfileId: b.user.profileId })
    await b.client.next('domino_room_left', 0, (frame) => frame.reason === 'removed')
    eq((await join(b.client, room.id)).code, 'domino_room_removed')
    eq((await inviteTo(a.client, [b.user.profileId])).rejected, [{ toProfileId: b.user.profileId, code: 'invalid_target' }])
    // Покана със срок (60 s): изтича; приемането е отказано; нова покана и приемане → право.
    h.befriend(a.user, c.user)
    const expiring = (await inviteTo(a.client, [c.user.profileId])).sent[0].inviteId as string
    const expiredFrom = c.client.mark()
    h.clock.advance(60_000)
    await c.client.next('table_invite_expired', expiredFrom)
    eq((await respond(c.client, expiring, true, 'table_invite_error')).code, 'invite_not_found')
    // Роля, отнета след поканата: приемането се отказва, правото не се дава, сядането е отказано.
    const eUser = h.addUser('marketing')
    const e = await h.connect(eUser)
    h.befriend(a.user, eUser)
    const eInvite = (await inviteTo(a.client, [eUser.profileId])).sent[0].inviteId as string
    eUser.role = 'user'
    eq((await respond(e, eInvite, true, 'table_invite_error')).code, 'no_game_access')
    eq(h.store.getRoomById(room.id)?.authorizedProfileIds.includes(eUser.profileId), false)
    eq((await join(e, room.id)).code, 'domino_not_available')
    // Остаряла връзка: изтласканата връзка на създателя не може да кани.
    const a2 = await h.connect(a.user)
    eq((await inviteTo(a.client, [c.user.profileId])).code, 'not_seated')
    await list(a2)
    ok((await inviteTo(a2, [c.user.profileId])).type === 'table_invite_result', 'the live connection invites normally')
    // Масата се закрива (създателят напуска): висящите покани се отменят, правата изчезват заедно с масата.
    const pending = await c.client.next('table_invite_received', expiredFrom)
    const cancelFrom = c.client.mark()
    a2.send({ type: 'leave_domino_room', roomId: room.id })
    await c.client.next('table_invite_cancelled', cancelFrom)
    eq((await respond(c.client, pending.inviteId, true, 'table_invite_error')).code, 'invite_not_found')
    eq((await join(c.client, room.id)).code, 'domino_room_not_found')
  })
  // Покана към отключена, пълна и вече стартираща маса.
  await withHarness({ recordClaims: true }, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const c = await admin(h)
    h.befriend(a.user, b.user)
    h.befriend(a.user, c.user)
    const code = async (client: TestClient, tableId: string): Promise<string> => {
      const from = client.mark()
      client.send({ type: 'invite_to_table', gameId: 'domino', tableId, toProfileIds: [b.user.profileId] })
      const frame = await client.until('invite reply', () => client.frames.slice(from).find((item) => item.type === 'table_invite_result' || item.type === 'table_invite_error'))
      return frame.type === 'table_invite_error' ? frame.code : `result:${JSON.stringify(frame.rejected)}`
    }
    const open = (await create(a.client, { capacity: 2 })).room
    eq(await code(a.client, open.id), 'table_not_locked', 'only locked tables take invitations')
    eq(await code(a.client, 'not-mine'), 'not_seated', 'an invitation for a table the sender does not sit at')
    await a.client.close()
    const locked = (await create(c.client, { capacity: 2, locked: true, startMode: 'auto' })).room
    h.befriend(c.user, b.user)
    const inviteFrom = c.client.mark()
    c.client.send({ type: 'invite_to_table', gameId: 'domino', tableId: locked.id, toProfileIds: [b.user.profileId] })
    const sent = (await c.client.next('table_invite_result', inviteFrom)).sent[0].inviteId as string
    const acceptFrom = b.client.mark()
    b.client.send({ type: 'respond_table_invite', gameId: 'domino', inviteId: sent, accept: true })
    await b.client.next('table_invite_accept_confirmed', acceptFrom)
    await join(b.client, locked.id) // автоматичен старт → претенция → масата не е „чакаща“
    eq(h.state.claims.length, 1)
    eq(await code(c.client, locked.id), 'table_not_waiting', 'a starting table takes no invitations')
  })
})

// ── [8] Чат на масата ───────────────────────────────────────────────────────

await check('[8] чат на масата (общата услуга): само седнал участник с достъп и само живата му връзка; край с масата', async () => {
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const c = await admin(h)
    const room = (await create(a.client, { capacity: 4 })).room
    await join(b.client, room.id)
    const chat = (client: TestClient, body: string, tableId = room.id, gameId = 'domino'): void => client.send({ type: 'send_table_chat_message', gameId, tableId, body })
    const subscribe = (client: TestClient, tableId = room.id, gameId = 'domino'): void => client.send({ type: 'subscribe_table_chat', gameId, tableId })
    let from = a.client.mark()
    subscribe(a.client)
    eq((await a.client.next('table_chat_history', from)).messages, [])
    // Съобщение: получават точно седналите (вкл. подателя); непричастен не получава.
    const a0 = a.client.mark(), b0 = b.client.mark(), c0 = c.client.mark()
    chat(a.client, 'здравей')
    eq((await a.client.next('table_chat_message', a0)).body, 'здравей')
    const received = await b.client.next('table_chat_message', b0)
    eq([received.senderProfileId, received.gameId, received.tableId], [a.user.profileId, 'domino', room.id])
    await c.client.barrier()
    eq(c.client.since(c0, 'table_chat_message'), [])
    // Не-член: абониране и изпращане се отказват; чужд tableId / друга игра — също.
    for (const attempt of [() => subscribe(c.client), () => chat(c.client, 'x'), () => chat(a.client, 'x', 'wrong-table'), () => chat(a.client, 'x', room.id, 'ludo'), () => subscribe(a.client, room.id, 'belot')]) {
      const client = attempt.toString().includes('c.client') ? c.client : a.client
      const f = client.mark()
      attempt()
      await client.next('table_chat_error', f)
    }
    // Новият участник вижда историята.
    await join(c.client, room.id)
    from = c.client.mark()
    subscribe(c.client)
    eq((await c.client.next('table_chat_history', from)).messages.map((message: Frame) => message.body), ['здравей'])
    // Остаряла връзка: изтласканата не чете и не пише; новата — след връщане през списъка.
    const b2 = await h.connect(b.user)
    for (const action of [() => chat(b.client, 'stale'), () => chat(b2, 'not rebound yet')]) {
      const client = action.toString().includes('b.client') ? b.client : b2
      const f = client.mark()
      action()
      eq((await client.next('table_chat_error', f)).code, 'not_member')
    }
    await list(b2)
    const b2From = b2.mark()
    chat(b2, 'back')
    eq((await b2.next('table_chat_message', b2From)).body, 'back')
    // Напуснал не получава и не пише; оставащите виждат само членовете.
    b2.send({ type: 'leave_domino_room', roomId: room.id })
    await b2.next('domino_room_left', b2From)
    const leftFrom = b2.mark()
    const aFrom = a.client.mark()
    chat(b2, 'after leaving')
    eq((await b2.next('table_chat_error', leftFrom)).code, 'not_member')
    chat(a.client, 'still here')
    await a.client.next('table_chat_message', aFrom, (frame) => frame.body === 'still here')
    await b2.barrier()
    eq(b2.since(leftFrom, 'table_chat_message'), [])
    // Загубен достъп (роля) → чатът се отказва, дори седнал.
    a.user.role = 'user'
    const roleFrom = a.client.mark()
    chat(a.client, 'no role')
    eq((await a.client.next('table_chat_error', roleFrom)).code, 'not_member')
    a.user.role = 'admin'
    // Край с масата: създателят напуска → няма членство → отказ.
    a.client.send({ type: 'leave_domino_room', roomId: room.id })
    await c.client.next('domino_room_left', 0, (frame) => frame.reason === 'closed')
    const endFrom = c.client.mark()
    chat(c.client, 'late')
    eq((await c.client.next('table_chat_error', endFrom)).code, 'not_member')
  })
})

// ── [9] Известие за нова маса ───────────────────────────────────────────────

await check('[9] известие „[Никнейм] създаде маса за [Игра]“ (общото): само отключена маса, само получатели с достъп, не към създателя, не при отказ', async () => {
  await withHarness({}, async (h) => {
    const creator = await admin(h)
    const staff = await admin(h, 'marketing')
    const plainUser = h.addUser('user')
    const plain = await h.connect(plainUser)
    const sessionless = h.addUser('admin')
    const noSession = await h.connect(sessionless)
    h.state.sessionless.add(sessionless.profileId)
    const marks = { staff: staff.client.mark(), plain: plain.mark(), none: noSession.mark(), creator: creator.client.mark() }
    const room = (await create(creator.client)).room
    const notice = await staff.client.next('private_room_created_notice', marks.staff)
    eq([notice.gameId, notice.notificationId, notice.creatorDisplayName, notice.recipientInActiveGame], ['domino', `domino:${room.id}`, creator.user.displayName, false])
    await plain.barrier()
    await noSession.barrier()
    eq([plain.since(marks.plain, 'private_room_created_notice'), noSession.since(marks.none, 'private_room_created_notice'), creator.client.since(marks.creator, 'private_room_created_notice')], [[], [], []], 'not to a profile without access, without a session, or to the creator')
    // Заключена маса — без общо известие (само персонални покани).
    const second = await admin(h)
    const afterFirst = staff.client.mark()
    await create(second.client, { locked: true })
    await staff.client.barrier()
    eq(staff.client.since(afterFirst, 'private_room_created_notice'), [])
    // Неуспешно създаване (невалидна заявка, дубликат) — без известие.
    const third = await admin(h)
    const beforeFailures = staff.client.mark()
    await create(third.client, { capacity: 3 })
    await create(creator.client)
    await staff.client.barrier()
    eq(staff.client.since(beforeFailures, 'private_room_created_notice'), [])
    // Загубен достъп на получателя → без известие.
    const staffUser = staff.user
    staffUser.role = 'user'
    const noAccess = staff.client.mark()
    await create(third.client)
    await staff.client.barrier()
    eq(staff.client.since(noAccess, 'private_room_created_notice'), [])
  })
})

// ── [10] Участие в друга игра, допустимост, бариера, преграда за платени мачове ─

await check('[10] участие в друга игра (общият попъп, fail-closed), допустимост на входа, бариера и преградата за платени мачове по подразбиране (production)', async () => {
  // Съставният търсач на index.ts (там е с реалните източници): ангажиментът има предимство пред „недостъпно“; без ангажимент „недостъпно“ ≠ „свободен“; спира при първия ангажимент.
  const ludo = { gameType: 'ludo', kind: 'active_match', matchId: 'm1' }
  eq(createDominoCrossGameFinder([])('p'), { status: 'free' })
  eq(createDominoCrossGameFinder([() => null, () => null])('p'), { status: 'free' })
  eq(createDominoCrossGameFinder([() => null, () => 'unavailable', () => null])('p'), { status: 'unavailable' }, 'an unavailable source is NOT free')
  eq(createDominoCrossGameFinder([() => 'unavailable', () => ludo])('p'), { status: 'committed', location: ludo }, 'a commitment wins over an unavailable source')
  const asked: string[] = []
  eq(createDominoCrossGameFinder([() => { asked.push('1'); return null }, () => { asked.push('2'); return ludo }, () => { asked.push('3'); return null }])('p'), { status: 'committed', location: ludo })
  eq(asked, ['1', '2'], 'it stops at the first commitment')
  const throwing = createDominoCrossGameFinder([() => { throw new Error('storage down') }])
  eq(checkDominoCrossGame(throwing, 'p'), { ok: false, code: 'cross_game_check_unavailable', message: 'Проверката за участие в друга игра не е възможна в момента. Опитай отново.' }, 'a failing source refuses (fail-closed)')
  // 5Е: Домино е познато местоположение на общия попъп (чакаща маса и активен мач) — само с правилните полета.
  for (const known of [{ gameType: 'domino', kind: 'waiting_room', roomId: 'r' }, { gameType: 'domino', kind: 'active_match', matchId: 'm' }]) ok(isKnownCrossGameLocation(known), JSON.stringify(known))
  for (const known of [ludo, { gameType: 'ludo', kind: 'waiting_room', ludoRoomId: 'r' }, { gameType: 'belot', kind: 'waiting_room', privateRoomId: 'r' }, { gameType: 'belot', kind: 'matchmaking', stake: 5000 }, { gameType: 'svara', kind: 'waiting_room', matchId: 'm' }, { gameType: 'svara', kind: 'active_match', matchId: 'm' }]) ok(isKnownCrossGameLocation(known), JSON.stringify(known))
  for (const unknown of [{ gameType: 'belot', kind: 'active_match' }, { gameType: 'ludo', kind: 'waiting_room' }, { gameType: 'ludo', kind: 'active_match', matchId: 5 }, { gameType: 'svara', kind: 'matchmaking', matchId: 'm' }, { gameType: 'domino', kind: 'waiting_room' }, { gameType: 'domino', kind: 'active_match', matchId: 5 }, { gameType: 'domino', kind: 'matchmaking', roomId: 'r' }, { gameType: 'x' }, {}]) ok(!isKnownCrossGameLocation(unknown), JSON.stringify(unknown))
  await withHarness({}, async (h) => {
    const a = await admin(h)
    const b = await admin(h)
    const location = { gameType: 'ludo', kind: 'waiting_room', ludoRoomId: 'L1' }
    h.state.otherGame.set(a.user.profileId, location)
    const blocked = await create(a.client)
    eq([blocked.type, blocked.location], ['cross_game_commitment_blocked', location], 'the shared pop-up with the “See” location')
    h.state.otherGame.set(a.user.profileId, 'unavailable')
    eq((await create(a.client)).code, 'cross_game_check_unavailable', 'an unavailable check refuses (fail-closed)')
    h.state.otherGame.delete(a.user.profileId)
    // Допустимост на входа: баланс, неактивен вход — същите кодове като при другите игри.
    a.user.balance = 100
    eq((await create(a.client)).code, 'private_room_insufficient_balance')
    a.user.balance = 1_000_000
    eq((await create(a.client, { entryFee: 7777 })).code, 'private_room_stake_unavailable')
    eq(h.store.listRooms(), [], 'nothing was created by a refusal')
    // Гласов чат: 5Г не е започнат — стая с глас не се създава автоматично без резервация.
    eq((await create(a.client, { voiceEnabled: true })).code, 'domino_room_voice_unavailable')
    const room = (await create(a.client)).room
    // Сядане при участие в друга игра → попъп; нищо не се променя.
    h.state.otherGame.set(b.user.profileId, location)
    eq((await join(b.client, room.id)).type, 'cross_game_commitment_blocked')
    eq(h.store.getRoomById(room.id)?.members.length, 1)
    h.state.otherGame.delete(b.user.profileId)
    // Бариера на готовността: създаване, сядане и старт се отказват; напускането остава.
    h.state.open = false
    eq((await join(b.client, room.id)).code, 'domino_room_unavailable')
    eq((await create(b.client)).code, 'domino_room_unavailable')
    eq((await ask(a.client, { type: 'start_domino_room', roomId: room.id })).code, 'domino_room_unavailable')
    h.state.open = true
    // Спиране на сървъра: командите (освен напускане) се отказват.
    h.state.shuttingDown = true
    eq((await ask(b.client, { type: 'join_domino_room', roomId: room.id })).code, 'server_unavailable')
    const leaveFrom = a.client.mark()
    a.client.send({ type: 'leave_domino_room', roomId: room.id })
    eq((await a.client.next('domino_room_left', leaveFrom)).reason, 'left', 'leaving stays possible while shutting down')
    h.state.shuttingDown = false
  })
  // Production: преградата за платени мачове е ЗАТВОРЕНА (шевът не се подава) — нищо не може да се създаде или заеме; без маса, без известие.
  await withHarness({ paid: false }, async (h) => {
    const a = await admin(h)
    const b = await admin(h, 'marketing')
    const from = b.client.mark()
    const reply = await create(a.client)
    eq([reply.type, reply.code], ['domino_error', 'domino_paid_matches_unavailable'])
    for (const fee of [5000, 10_000, 100, 1_000_000]) eq((await create(a.client, { entryFee: fee })).code, 'domino_paid_matches_unavailable', `entry ${fee}`)
    eq((await join(b.client, 'any')).code, 'domino_room_not_found')
    await b.client.barrier()
    eq([h.store.listRooms(), b.client.since(from, 'private_room_created_notice')], [[], []])
  })
})

// ── [11] Без скрити данни и без публично показване ──────────────────────────

await check('[11] без скрити данни и без публично показване: списък, изгледи, чат и покани не разкриват вътрешно състояние; потребител без достъп не вижда нищо за Домино', async () => {
  await withHarness({ recordClaims: true }, async (h) => {
    const plainUser = h.addUser('user')
    const plain = await h.connect(plainUser)
    const a = await admin(h)
    const b = await admin(h, 'marketing')
    h.befriend(a.user, b.user)
    const locked = (await create(a.client, { capacity: 4, locked: true })).room
    a.client.send({ type: 'invite_to_table', gameId: 'domino', tableId: locked.id, toProfileIds: [b.user.profileId] })
    const invite = await a.client.next('table_invite_result', 0)
    b.client.send({ type: 'respond_table_invite', gameId: 'domino', inviteId: invite.sent[0].inviteId, accept: true })
    await b.client.next('table_invite_accept_confirmed', 0)
    await join(b.client, locked.id)
    a.client.send({ type: 'subscribe_table_chat', gameId: 'domino', tableId: locked.id })
    a.client.send({ type: 'send_table_chat_message', gameId: 'domino', tableId: locked.id, body: 'hello' })
    await b.client.next('table_chat_message', 0)
    const maker = await admin(h)
    const open = (await create(maker.client, { capacity: 2, startMode: 'auto' })).room
    await join(plain, open.id).catch(() => undefined)
    a.client.send({ type: 'remove_domino_room_player', roomId: locked.id, targetProfileId: b.user.profileId })
    await b.client.next('domino_room_left', 0, (frame) => frame.reason === 'removed')
    await list(b.client)
    // Вътрешното състояние никога не излиза: връзки, права за сядане, премахнати, гласова маса, претенция, matchId.
    const FORBIDDEN_KEYS = ['connectionId', 'authorizedProfileIds', 'removedProfileIds', 'voiceTableId', 'startMatchId', 'claimId', 'matchId', 'creatorProfileId', 'claimedAt']
    const keysOf = (value: unknown, found: Set<string> = new Set()): Set<string> => {
      if (Array.isArray(value)) for (const item of value) keysOf(item, found)
      else if (typeof value === 'object' && value !== null) for (const [key, child] of Object.entries(value)) { found.add(key); keysOf(child, found) }
      return found
    }
    for (const client of [a.client, b.client]) {
      for (const frame of client.frames.filter((item) => item.type.startsWith('domino_') || item.type.startsWith('table_invite') || item.type === 'private_room_created_notice' || item.type === 'table_chat_message')) {
        const leaked = FORBIDDEN_KEYS.filter((key) => keysOf(frame).has(key))
        eq(leaked, [], `${frame.type} exposes no internal state`)
        ok(!/conn\d+/.test(JSON.stringify(frame)), `${frame.type} carries no connection id`)
      }
    }
    // Потребител без достъп: нито известие, нито списък, нито промяна, нито някакъв кадър, който споменава играта (освен прекия отказ на ЕГО съобщение).
    await plain.barrier()
    // (изключени: преките откази на негови съобщения и отговорите на бариерата — те само отразяват подадения от него gameId)
    const everything = JSON.stringify(plain.frames.filter((frame) => frame.type !== 'domino_error' && frame.type !== 'table_invite_state'))
    ok(!/domino/i.test(everything), 'a profile without access receives nothing about Domino')
    eq(plain.frames.filter((frame) => frame.type === 'domino_error').map((frame) => frame.code), ['domino_not_available'])
  })
})

// ── [12] Изолация и документация ────────────────────────────────────────────

await check('[12] изолация и документация: единствените точки на свързване; шевът за платени мачове не излиза от tables/ и тестовете; тънко лепило; раздел 41', () => {
  const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const srcDir = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(joinPath(dir, entry.name)) : [joinPath(dir, entry.name)]))
  const rel = (file: string): string => file.slice(srcDir.length + 1).replace(/\\/g, '/')
  const all = walk(srcDir).filter((file) => file.endsWith('.ts'))
  const dominoDir = joinPath('games', 'domino')
  // Единствените файлове извън games/domino, които споменават Домино: сървърният вход и протоколът (по един ред типове/парсер) + (5Е) името на флага `dominoCtx` в списъка на диагностичното резюме на net-recovery.
  eq(all.filter((file) => !file.includes(dominoDir) && /domino/i.test(stripComments(readFileSync(file, 'utf8')))).map(rel).sort(), ['campaigns/campaignAdminStore.ts', 'campaigns/campaignArchiveStore.ts', 'campaigns/campaignCreditStore.ts', 'campaigns/campaignEarnHint.ts', 'campaigns/campaignEarnRuleSet.ts', 'campaigns/campaignGameHooks.ts', 'campaigns/campaignTableKind.ts', 'campaigns/campaignsStore.ts', 'core/serverTypes.ts', 'db/adminSettingsStore.ts', 'db/playerProgressStore.ts', 'db/profileDeletionExecutor.ts', 'db/profileDeletionParticipationChecks.ts', 'db/profileHardDeleteService.ts', 'diagnostics/netDiagSummary.ts', 'index.ts', 'monitoring/httpRouteClassifier.ts', 'protocol/messageTypes.ts', 'protocol/parseClientMessage.ts'])
  for (const file of ['protocol/messageTypes.ts', 'protocol/parseClientMessage.ts']) {
    const lines = stripComments(readFileSync(joinPath(srcDir, file), 'utf8')).split('\n').filter((line) => /domino/i.test(line))
    ok(lines.length <= 12, `${file}: only the type/parser hooks (5E added the match messages and the two commitment locations) (${lines.length} lines)`)
  }
  // Общите услуги, регистри и мрежови услуги не са променяни да знаят за Домино (регистрациите са в index.ts).
  for (const shared of ['tables', 'notifications', 'voice', 'economy', 'db', 'game']) {
    const files = all.filter((file) => rel(file).startsWith(`${shared}/`)).filter((file) => /domino/i.test(stripComments(readFileSync(file, 'utf8'))))
    // Етап 5Ж (R4): единственото допустимо споменаване в db/ е интеграцията с изтриването на профил (проверки за участие, анонимизация, отказ на администратора).
    eq(files.map(rel), shared === 'db' ? ['db/adminSettingsStore.ts', 'db/playerProgressStore.ts', 'db/profileDeletionExecutor.ts', 'db/profileDeletionParticipationChecks.ts', 'db/profileHardDeleteService.ts'] : [], `src/${shared} does not mention Domino (5J: only the profile deletion integration in db/)`)
  }
  // Шевът на преградата за платени мачове е само в tables/ (и в тестовете); никога в протокола, лобито и index.ts.
  for (const file of all.filter((item) => !item.includes(joinPath(dominoDir, 'tables')))) {
    ok(!/paidMatchesAvailable|DOMINO_PAID_MATCHES_AVAILABLE|evaluateDominoPaidMatchGate|evaluateDominoTableAdmission/.test(stripComments(readFileSync(file, 'utf8'))), `${rel(file)} does not touch the paid-match seam`)
  }
  // Лобито и протоколът: чисти (без реален часовник/случайност/околна среда/логове/сокет/база), без финанси, без други игри, без модулите на Етап 4.
  for (const folder of ['integration', 'protocol']) {
    for (const file of readdirSync(joinPath(srcDir, 'games/domino', folder))) {
      const source = readFileSync(joinPath(srcDir, 'games/domino', folder, file), 'utf8')
      const code = stripComments(source)
      ok(!/\b(setTimeout|setInterval|setImmediate|Math\.random|Date\.now|new Date|randomUUID|console\.|process\.|require\(|node:sqlite|from 'ws'|WebSocket|fetch\()/.test(code), `${folder}/${file}: no real clock, randomness, environment, logs, sockets or database`)
      // Етап 9А: полето `refunded` на известието за анулиран мач е само ПРОЧЕТЕНА стойност (сумата идва готова от леджъра през хранилището) — не е движение на пари.
      ok(!/\b(ledger|debit|credit|refund(?!ed\b)|payout|deduct|wallet|settle)\w*/i.test(code), `${folder}/${file}: no money movement (Stage 6)`)
      // 5Д: модулът на мачовете и оркестраторът са ЕДИНСТВЕНИТЕ места в integration/, които свързват лобито с модулите на Етап 4 (runtime, хранилище, възстановяване, спиране); всичко друго остава несвързано.
      // Каналът на мача (5Е) знае модулите на Етап 4 САМО като типове (`import type`): портовете му се изпълняват от модула; стойностен внос от тях е забранен.
      // Протоколът на мача (5Е) знае двигателя само като типове на изгледите (`import type`).
      const typeOnlyBridge = (folder === 'integration' && file === 'dominoMatchChannel.ts') || (folder === 'protocol' && file === 'dominoMatchProtocol.ts')
      if (typeOnlyBridge) {
        const valueImports = source.split('\n').filter((line) => /^import\s/.test(line) && !/^import\s+type\s/.test(line) && /\.\.\/(engine|store|runtime|recovery|shutdown|persistence)\//.test(line))
        ok(valueImports.length === 0, `${folder}/${file}: imports the Stage 4 modules as types only`)
      }
      const stageFourBridge = typeOnlyBridge || (folder === 'integration' && (file === 'dominoMatchModule.ts' || file === 'dominoMatchOrchestrator.ts'))
      ok(stageFourBridge || !/\.\.\/(store|runtime|recovery|shutdown|persistence|engine)\//.test(code), `${folder}/${file}: not tied to the Stage 4 modules`)
      // Единственото място, което назовава другите игри, е разпознаването на местоположенията на ОБЩИЯ попъп „Виж“ (формите на CrossGameCommitmentLocation) в dominoCrossGame.ts.
      if (file !== 'dominoCrossGame.ts') ok(!/\b(Belot|Svara|Ludo|belot|svara|ludo)\b/.test(code.replace(/cross_game|crossGame/g, '')), `${folder}/${file}: no other game`)
    }
  }
  // Тънко лепило: index.ts не вкарва логиката на Домино (импортира само integration, protocol и tables), без нови общи типове.
  const indexSource = readFileSync(joinPath(srcDir, 'index.ts'), 'utf8')
  const dominoImports = [...indexSource.matchAll(/from '(\.\/games\/domino\/[^']+)'/g)].map((match) => match[1])
  // От 5Г: + комуникационният слой за гласа (dominoTableCommunication) — единственият нов импорт.
  eq(dominoImports, ['./games/domino/integration/dominoCrossGame.js', './games/domino/integration/dominoLobby.js', './games/domino/integration/dominoMatchModule.js', './games/domino/integration/dominoProfileDeletion.js', './games/domino/integration/dominoCommitment.js', './games/domino/finance/dominoFinanceEffects.js', './games/domino/integration/dominoMatchChannel.js', './games/domino/integration/dominoTableCommunication.js', './games/domino/protocol/dominoLobbyProtocol.js', './games/domino/protocol/dominoMatchProtocol.js', './games/domino/tables/index.js', './games/domino/integration/dominoAdminControl.js', './games/domino/integration/dominoCompletion.js', './games/domino/integration/dominoAdminOverview.js', './games/domino/integration/dominoHttp.js'])
  const glueLines = stripComments(indexSource).split('\n').filter((line) => /domino/i.test(line)).length
  // От 5Е: + каналът на мача, финдерът на ангажимента и защитите в другите игри (≤ 130). От Етап 6: + портът на финансите и потребителят на outbox; от Етап 7А: + сигналът за достъп и HTTP маршрутът (общо ≤ 145 реда само регистрации и лепило).
  // Етап 9А: + полетата на админ настройките в PATCH (≈ 25), контролният модул и неговото свързване, маршрутът на прегледа и новите съобщения (≈ +40 реда общо); логиката е в integration/dominoAdminControl.ts и dominoAdminOverview.ts.
  // Етап 9Б: + регистрацията на обработчика на приключил мач (портове към общите системи; ≈ +10 реда). Логиката е в integration/dominoCompletion.ts и campaigns/campaignGameHooks.ts.
  ok(glueLines <= 205, `index.ts keeps only registrations and glue (${glueLines} lines mention Domino)`)
  ok(!/paidMatchesAvailable/.test(indexSource), 'the production wiring does not open the paid-match gate')
  // Миграции, скрипт и документация.
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-lobby-stage5v'], 'tsx scripts/checkTableLobbyStage5V.ts')
  eq(packageJson.scripts['check:domino-lobby-real-stage5v'], 'tsx scripts/checkTableLobbyRealStage5V.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 41. Етап 5В', 'check:domino-lobby-stage5v', 'check:domino-lobby-real-stage5v', 'dominoLobby', 'dominoLobbyProtocol', 'domino_not_available', 'domino_rooms_list', 'domino_room_updated', 'domino_room_left',
    'domino_error', 'W2', 'Етап 5Г НЕ е започнат', 'ludo-waiting-room-expiry-timer-task', 'задължителен', 'DOMINO_TEST_ENABLED',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino lobby Stage 5V (check:domino-lobby-stage5v): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

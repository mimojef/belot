/**
 * checkDominoSpectator — НАБЛЮДЕНИЕ на активен мач на Домино („Гледай“): сигурност и поведение върху РЕАЛНИТЕ лоби, хранилище на масите, канал, модул на мачовете (оркестратор, runtime, трайно хранилище)
 * върху ИЗОЛИРАНА SQLite база; фалшиво време. Целеви проверки (не пълна регресия).
 *
 *   [1]  Протокол: строг парсер на `watch_domino_match` / `unwatch_domino_match`
 *   [2]  Право за наблюдение в настройките на масата: пакетиране/четене, участниците се изключват, повредата е fail-closed
 *   [3]  Публичният изглед: зрителят не получава ръце, купчина, позиции, семе, глас, награда — във всяко съобщение през целия мач (до края); броячите съвпадат с истинските
 *   [4]  Откази: без VIP, без достъп до Домино, изключен флаг, участник, профил със собствен мач, непознат/приключил мач, неудостоверена връзка, изместена връзка
 *   [5]  Заключена маса: само поканените (и след рестарт — правото е трайно), VIP не отключва
 *   [6]  Зрителят не влияе: игровите команди, емотиконите и заявките за състояние се отказват; нищо не се променя в мача, участниците, финансите
 *   [7]  Край: крайното състояние → изричен край `finished`; регистърът е празен; нов „Гледай“ → `wrong_phase`
 *   [8]  Живот на наблюдението: една връзка — един мач; изход; затворена връзка; периодична проверка (VIP, роля/флаг); участник, който започва свой мач
 *   [9]  Индикатор „Гледат“: само към участниците; пълен списък при връщане на участник; никога към зрителите
 *   [10] Fail-closed: подозрителен изглед не се праща никому; изключване на модула
 *   [11] Чистота на кода: без реално време, таймери, случайност, логване, пари
 *
 * Пускане: npm run check:domino-spectator (от папка server).
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DominoMatchView } from '../src/games/domino/engine/index.js'
import { createDominoSpectators } from '../src/games/domino/integration/dominoSpectators.js'
import { DOMINO_WATCH_AUTH_MAX_KEYS, dominoWatchAccessSettings, readDominoWatchAccess } from '../src/games/domino/integration/dominoWatchAccess.js'
import { DOMINO_SPECTATOR_MESSAGE_TYPES, parseDominoSpectatorMessage, readDominoSpectatorRequestId } from '../src/games/domino/protocol/dominoSpectatorProtocol.js'
import { P, createStartWorld, type Frame, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const startedAt = Date.now()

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
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

// ── помощници ───────────────────────────────────────────────────────────────

let requestSeq = 0
const nextRequest = (): string => `w${(requestSeq += 1)}`
const runtimeOf = (w: StartWorld) => w.proc.module.parts().runtime!
const framesOn = (w: StartWorld, connectionId: string, type: string): Frame[] => w.framesOfConnection(connectionId, type)
const all = (w: StartWorld, connectionId: string): Frame[] => w.proc.frames.get(connectionId) ?? []
const lastOf = (frames: Frame[], type: string): Frame | undefined => [...frames].reverse().find((frame) => frame.type === type)
const world = (): StartWorld => createStartWorld({ ledger: true, spectators: true })

/** Двама играчи (p1 създава, p2 сяда): мачът е започнал; връзките на участниците са отворени преди старта. */
function startedPair(w: StartWorld, fields: Record<string, unknown> = {}, players: [number, number] = [1, 2], authorize: readonly number[] = []): { matchId: string; c1: string; c2: string } {
  const c1 = w.openConnection(players[0], `c${players[0]}`)
  const c2 = w.openConnection(players[1], `c${players[1]}`)
  const roomId = w.create(players[0], { turnSeconds: 5, ...fields })
  if (roomId === null) throw new Error('the table was not created')
  for (const i of authorize) w.proc.lobby.store.authorizeProfile(roomId, P(i))
  w.join(players[1], roomId)
  const matchId = w.activeMatchOf(players[0])
  if (matchId === null) throw new Error(`the match did not start: ${JSON.stringify(w.frames(players[0]).slice(-3))}`)
  w.pump(1500)
  return { matchId, c1, c2 }
}

/** Отваря връзка на зрител и подава „Гледай“; връща идентификатора на връзката и заявката. */
function watch(w: StartWorld, i: number, matchId: string, connectionId = `s${i}`): { connectionId: string; requestId: string } {
  if (!w.proc.conns.has(connectionId)) w.openSpectatorConnection(i, connectionId)
  const requestId = nextRequest()
  w.spectatorSend(connectionId, { type: 'watch_domino_match', matchId, requestId })
  return { connectionId, requestId }
}
const errorOf = (w: StartWorld, connectionId: string): Frame | undefined => lastOf(all(w, connectionId), 'domino_spectator_error')

/** Ключовете на всички обекти в JSON (за позволен/забранен набор). */
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) { for (const item of value) keysOf(item, into); return into }
  if (typeof value === 'object' && value !== null) { for (const [key, item] of Object.entries(value)) { into.add(key); keysOf(item, into) } }
  return into
}
const HIDDEN_KEYS = ['slotId', 'slotIds', 'drawSlotIds', 'seed', 'snapshot', 'botActionAt', 'boneyard', 'hand', 'hands', 'actions', 'moves', 'voiceTableId', 'voiceSpeak', 'prizeAmount', 'playerOrder', 'botSeed']

// ── [1] ─────────────────────────────────────────────────────────────────────

await check('[1] протокол: строг парсер на „Гледай“/„Излез“; непознати ключове, невалидни идентификатори и заявки се отказват', () => {
  eq([...DOMINO_SPECTATOR_MESSAGE_TYPES].sort(), ['unwatch_domino_match', 'watch_domino_match'])
  eq(parseDominoSpectatorMessage({ type: 'watch_domino_match', matchId: 'm1' }), { type: 'watch_domino_match', matchId: 'm1' })
  eq(parseDominoSpectatorMessage({ type: 'watch_domino_match', matchId: 'm1', requestId: 'r1' }), { type: 'watch_domino_match', requestId: 'r1', matchId: 'm1' })
  eq(parseDominoSpectatorMessage({ type: 'unwatch_domino_match', matchId: 'm1' }), { type: 'unwatch_domino_match', matchId: 'm1' })
  for (const bad of [
    { type: 'watch_domino_match' },
    { type: 'watch_domino_match', matchId: '' },
    { type: 'watch_domino_match', matchId: ' m1' },
    { type: 'watch_domino_match', matchId: 'x'.repeat(129) },
    { type: 'watch_domino_match', matchId: 7 },
    { type: 'watch_domino_match', matchId: 'm1', profileId: 'p9' },
    { type: 'watch_domino_match', matchId: 'm1', playerId: 'p9' },
    { type: 'watch_domino_match', matchId: 'm1', requestId: '' },
    { type: 'watch_domino_match', matchId: 'm1', requestId: 'r'.repeat(65) },
    { type: 'watch_domino_match', matchId: 'm1', requestId: 3 },
    { type: 'unwatch_domino_match', matchId: 'm1', extra: true },
    { type: 'something_else', matchId: 'm1' },
  ]) eq(parseDominoSpectatorMessage(bad as Record<string, unknown>), null, JSON.stringify(bad))
  eq(readDominoSpectatorRequestId({ requestId: 'r1' }), 'r1')
  eq(readDominoSpectatorRequestId({ requestId: '' }), undefined)
  eq(readDominoSpectatorRequestId(null), undefined)
})

// ── [2] ─────────────────────────────────────────────────────────────────────

await check('[2] право за наблюдение в настройките на масата: отворена маса — нищо; заключена — само поканените извън участниците; повредата е fail-closed', () => {
  eq(dominoWatchAccessSettings(false, ['a', 'b'], ['a']), {}, 'an open table writes nothing')
  eq(readDominoWatchAccess({}), { locked: false, authorizedProfileIds: new Set() })
  eq(readDominoWatchAccess({ voiceTableId: 'v1' }), { locked: false, authorizedProfileIds: new Set() })
  const locked = dominoWatchAccessSettings(true, ['a', 'b', 'c', 'b', 'bad id', 'x,y'], ['a'])
  eq(locked.watchLocked, true)
  const read = readDominoWatchAccess(locked)
  eq(read.locked, true)
  eq([...read.authorizedProfileIds].sort(), ['b', 'c'], 'participants and malformed identifiers are not kept; duplicates collapse')
  // Преминава през JSON (settings_json) без загуба.
  eq(readDominoWatchAccess(JSON.parse(JSON.stringify(locked))), read)
  // Много поканени: пакетиране в ограничен брой низове ≤ 128 знака; какво не се побира, не се записва (никога „отворено“).
  const many = Array.from({ length: 80 }, (_, i) => `profile-${String(i).padStart(30, '0')}`)
  const packed = dominoWatchAccessSettings(true, many, [])
  const keys = Object.keys(packed)
  ok(keys.length <= 1 + DOMINO_WATCH_AUTH_MAX_KEYS, `at most ${1 + DOMINO_WATCH_AUTH_MAX_KEYS} keys (got ${keys.length})`)
  ok(Object.values(packed).every((value) => typeof value === 'boolean' || value.length <= 128), 'every packed string fits the store limit')
  ok(JSON.stringify(packed).length < 1800, 'the packed settings stay far below the settings_json limit')
  const readMany = readDominoWatchAccess(packed)
  ok(readMany.authorizedProfileIds.size > 0 && readMany.authorizedProfileIds.size <= many.length, 'the first part is kept')
  ok([...readMany.authorizedProfileIds].every((id) => many.includes(id)), 'nothing invented')
  // Повредена/неочаквана стойност → заключен мач без право за никого; обекти, функции и т.н. не хвърлят.
  for (const broken of [{ watchLocked: 'yes' }, { watchLocked: 1 }, { watchLocked: {} }, { watchLocked: true, watchAuth0: 5 }]) {
    const value = readDominoWatchAccess(broken)
    eq([value.locked, value.authorizedProfileIds.size], [true, 0], JSON.stringify(broken))
  }
  eq(readDominoWatchAccess(null).locked, false)
  eq(readDominoWatchAccess([]).locked, false)
  eq(readDominoWatchAccess(new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('boom') } })).locked, true, 'a throwing settings object is treated as locked')
})

// ── [3] ─────────────────────────────────────────────────────────────────────

await check('[3] публичният изглед: през целия мач до края зрителят не получава ръце, купчина, позиции, семе, глас или награда; броячите съвпадат с истинските', () => {
  const w = world()
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    const s = watch(w, 3, matchId)
    const first = framesOn(w, s.connectionId, 'domino_spectator_update')
    eq(first.length, 1, 'one full state on watching')
    ok(first[0]!.resync === true && (first[0]!.events as unknown[]).length === 0, 'the first state is a full resync without events')
    eq(first[0]!.matchId, matchId)
    // Играем до края с ботове; на всяка стъпка сравняваме с истинското състояние.
    const checkSpectatorFrame = (frame: Frame): void => {
      const view = frame.view as DominoMatchView
      eq([view.round.own, view.round.viewer.playerId, view.round.viewer.role], [null, null, 'spectator'], 'public audience only')
      const real = runtimeOf(w).getMatchStateCopy(matchId)
      if (real !== null && (real.revision as number | undefined) === undefined) { /* ревизията е в доставката, не в състоянието */ }
    }
    checkSpectatorFrame(first[0]!)
    let guard = 0
    while (w.matchInfo(matchId)?.lifecycle !== 'finished' && guard < 20_000) { w.pump(500); guard += 1 }
    eq(w.matchInfo(matchId)?.lifecycle, 'finished', 'the match finished')
    const frames = all(w, s.connectionId)
    const updates = frames.filter((frame) => frame.type === 'domino_spectator_update')
    ok(updates.length > 5, `the spectator followed the match (${updates.length} states)`)
    for (const frame of updates) checkSpectatorFrame(frame)
    const seen = keysOf(frames)
    for (const hidden of HIDDEN_KEYS) ok(!seen.has(hidden), `no "${hidden}" in any frame to the spectator`)
    // Събитията „теглене“ към зрителя — само поредния номер и броячите.
    const drawn = updates.flatMap((frame) => (frame.events as Array<Record<string, unknown>>).filter((event) => event.type === 'tile-drawn'))
    for (const event of drawn) eq(Object.keys(event).sort(), ['boneyardCount', 'handCount', 'playerId', 'slotIndex', 'type'], 'a tile-drawn event carries no tile and no position id')
    // Същите ревизии като при участниците (нищо не се губи); зрителят вижда крайното състояние.
    const lastUpdate = updates[updates.length - 1]!
    eq((lastUpdate.view as DominoMatchView).phase, 'finished')
    const participantLast = lastOf(all(w, c1), 'domino_match_state')!
    eq(lastUpdate.revision, participantLast.revision, 'the spectator got the same last revision as the participants')
    // Участниците СА получавали скритите данни за себе си (контрола: проверката наистина може да види ключ).
    ok(keysOf(all(w, c1)).has('own') && keysOf(all(w, c2)).has('hand'), 'control: the participant frames do carry the hidden-hand keys')
    // Нищо от личното за победителя: без награда/глас към зрителя (контрола: участниците имат полето за глас/награда само ако са налице).
    ok(!JSON.stringify(frames).includes('voiceSpeak'), 'no voice data')
  } finally { w.dispose() }
})

await check('[3b] броячите в изгледа на зрителя съвпадат с истинското състояние; изгледът е еднакъв за всички зрители (един общ публичен изглед)', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const a = watch(w, 3, matchId)
    const b = watch(w, 4, matchId)
    w.pump(5000)
    const real = runtimeOf(w).getMatchStateCopy(matchId)!
    const viewA = lastOf(all(w, a.connectionId), 'domino_spectator_update')!.view as DominoMatchView
    const viewB = lastOf(all(w, b.connectionId), 'domino_spectator_update')!.view as DominoMatchView
    eq(viewA, viewB, 'one public view for every spectator')
    eq(viewA.round.players.map((p) => p.handCount), real.playerOrder.map((id: string) => real.round.hands[id]!.length), 'hand counts equal the real hands')
    eq(viewA.round.boneyardCount, real.round.boneyard.length, 'the draw pile is only a count')
    // Скритите плочки на играчите не се срещат като „ръка“ никъде в изгледа: единствените плочки са във веригата (и в обобщението на приключил рунд).
    const chainTiles = new Set(viewA.round.chain.tiles.map((entry) => entry.tile))
    for (const id of real.playerOrder) for (const tile of real.round.hands[id]!) ok(!chainTiles.has(tile), 'a tile in a hand is not on the chain')
    eq(Object.keys(viewA.round).sort(), ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer'])
  } finally { w.dispose() }
})

// ── [4] ─────────────────────────────────────────────────────────────────────

await check('[4] откази: без VIP, без достъп до Домино, изключен флаг, участник, профил със собствен мач, непознат мач, неудостоверена и изместена връзка', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const refuse = (i: number, id: string, code: string, message = 'refused'): void => {
      const s = watch(w, i, id)
      const error = errorOf(w, s.connectionId)
      ok(error !== undefined && error.code === code && error.requestId === s.requestId && error.matchId === id, `${message}: ${JSON.stringify(error)}`)
      eq(framesOn(w, s.connectionId, 'domino_spectator_update').length, 0, `${message}: nothing was delivered`)
      eq(w.proc.spectators.isSpectating(s.connectionId), false, `${message}: not registered`)
    }
    w.ports.notVip.add(P(3)); refuse(3, matchId, 'vip_required', 'without VIP')
    w.ports.noRole.add(P(4)); refuse(4, matchId, 'domino_not_available', 'without Domino access')
    refuse(1, matchId, 'not_allowed', 'a participant never watches their own match')
    refuse(2, matchId, 'not_allowed', 'the other participant too')
    refuse(5, 'no-such-match', 'match_not_found', 'an unknown match')
    // Профил със собствен активен мач (друг) не гледа.
    const second = startedPair(w, {}, [6, 7])
    refuse(6, matchId, 'not_allowed', 'a profile with its own active match')
    ok(second.matchId !== matchId)
    // Изключен флаг → еднакъв отказ.
    w.ports.flagOff = true
    refuse(8, matchId, 'domino_not_available', 'the feature flag is off')
    w.ports.flagOff = false
    // Неудостоверена връзка (няма сесия/връзка).
    w.spectatorSend('ghost', { type: 'watch_domino_match', matchId })
    eq(framesOn(w, 'ghost', 'domino_spectator_error').length, 0, 'an unknown connection gets nothing')
    // Изместена връзка — без отговор и без запис.
    w.openSpectatorConnection(9, 'gone9')
    w.displace('gone9')
    w.spectatorSend('gone9', { type: 'watch_domino_match', matchId })
    eq(all(w, 'gone9').length, 0, 'a displaced connection is ignored')
    // Невалидна форма → типизиран отказ след проверка на връзката.
    w.openSpectatorConnection(10, 's10')
    w.proc.spectators.rejectInvalid('s10', { type: 'watch_domino_match', requestId: 'r-bad' })
    eq([errorOf(w, 's10')?.code, errorOf(w, 's10')?.requestId], ['invalid_input', 'r-bad'])
    eq(w.proc.spectators.stats().watching, 0, 'no refusal left a registration')
  } finally { w.dispose() }
})

await check('[4b] приключил мач не се гледа (`wrong_phase`)', () => {
  const w = world()
  try {
    w.boot()
    const { matchId, c2 } = startedPair(w)
    w.channelSend(c2, { type: 'submit_domino_command', matchId, requestId: 'q-leave', command: { type: 'leave' } })
    w.playToEnd(matchId)
    const s = watch(w, 3, matchId)
    const error = errorOf(w, s.connectionId)
    ok(error !== undefined && ['wrong_phase', 'match_not_found'].includes(String(error.code)), `a finished match is refused: ${JSON.stringify(error)}`)
    eq(w.proc.spectators.stats().watching, 0)
  } finally { w.dispose() }
})

// ── [5] ─────────────────────────────────────────────────────────────────────

await check('[5] заключена маса: гледат само поканените; VIP не отключва; правото е трайно (и след рестарт)', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w, { locked: true }, [1, 2], [2, 3])
    const record = w.proc.store.getTableRecord(matchId)
    ok(record.status === 'ok' && record.value !== null)
    const settings = (record as { value: { settings: Record<string, unknown> } }).value.settings
    eq(settings.watchLocked, true, 'the lock is saved with the match')
    ok(String(settings.watchAuth0 ?? '').includes(P(3)) && !String(settings.watchAuth0 ?? '').includes(P(1)) && !String(settings.watchAuth0 ?? '').includes(P(2)), 'only the invited non-participant is listed')
    const stranger = watch(w, 4, matchId)
    eq(errorOf(w, stranger.connectionId)?.code, 'table_locked', 'a VIP that was not invited is refused')
    const invited = watch(w, 3, matchId)
    eq(framesOn(w, invited.connectionId, 'domino_spectator_update').length, 1, 'the invited profile watches')
    // Рестарт на процеса: правото се чете от трайното хранилище.
    w.crash()
    w.restart()
    w.boot()
    w.pump(2000)
    w.openSpectatorConnection(3, 'r3')
    w.openSpectatorConnection(4, 'r4')
    w.spectatorSend('r4', { type: 'watch_domino_match', matchId })
    eq(errorOf(w, 'r4')?.code, 'table_locked', 'still locked after a restart')
    w.spectatorSend('r3', { type: 'watch_domino_match', matchId })
    eq(framesOn(w, 'r3', 'domino_spectator_update').length, 1, 'the invited profile still watches after a restart')
  } finally { w.dispose() }
})

await check('[5b] отворена маса не записва настройка за наблюдение', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const record = w.proc.store.getTableRecord(matchId) as { value: { settings: Record<string, unknown> } }
    ok(!('watchLocked' in record.value.settings) && !Object.keys(record.value.settings).some((key) => key.startsWith('watchAuth')))
    const s = watch(w, 3, matchId)
    eq(framesOn(w, s.connectionId, 'domino_spectator_update').length, 1, 'any VIP with access watches an open table')
  } finally { w.dispose() }
})

// ── [6] ─────────────────────────────────────────────────────────────────────

await check('[6] зрителят не влияе: команди, емотикони и заявки за състояние се отказват; мачът, участниците и сметките не се променят', () => {
  const w = world()
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    const ledgerBefore = w.ledgerRows()
    const playersBefore = w.proc.store.listParticipants(matchId)
    const s = watch(w, 3, matchId)
    const sc = s.connectionId
    const revisionBefore = runtimeOf(w).getDelivery(matchId, P(1))!.revision
    const countFrames = (id: string, type: string): number => framesOn(w, id, type).length
    const participantStatesBefore = [countFrames(c1, 'domino_match_state'), countFrames(c2, 'domino_match_state')]
    const turn = runtimeOf(w).getMatchStateCopy(matchId)!.round
    // Команда от зрител: място/играч на ход, подправен playerId, leave, resume — всички през канала на мача.
    const current = turn.currentPlayerId as string
    const commands: Array<Record<string, unknown>> = [
      { type: 'place', roundNo: turn.roundNo, turnSeq: turn.turnSeq, step: turn.step, tile: 0, playerId: current },
      { type: 'draw', roundNo: turn.roundNo, turnSeq: turn.turnSeq, step: turn.step, slotId: 'x', playerId: current },
      { type: 'leave', playerId: current },
      { type: 'leave' },
      { type: 'resume', controlEpoch: 0 },
    ]
    for (const command of commands) {
      const requestId = nextRequest()
      // Командата тръгва от ВРЪЗКАТА НА ЗРИТЕЛЯ към канала на мача (както би направил подправен клиент).
      w.channelSend(sc, { type: 'submit_domino_command', matchId, requestId, command })
      const error = framesOn(w, sc, 'domino_match_error').find((frame) => frame.requestId === requestId)
      ok(error !== undefined && error.code === 'not_a_participant', `a command from a spectator is refused: ${JSON.stringify(command)} → ${JSON.stringify(error)}`)
      eq(framesOn(w, sc, 'domino_command_result').filter((frame) => frame.requestId === requestId).length, 0, 'it never reached the runtime')
    }
    // Емотикон и заявки за състояние/резултати.
    const emojisBefore = [countFrames(c1, 'domino_emoji_reaction'), countFrames(c2, 'domino_emoji_reaction')]
    w.pump(1000) // изчаква минимален интервал
    w.channelSend(sc, { type: 'send_domino_emoji_reaction', matchId, emojiId: '01' })
    eq([countFrames(c1, 'domino_emoji_reaction'), countFrames(c2, 'domino_emoji_reaction')], emojisBefore, 'a spectator emoji reaches nobody')
    w.channelSend(sc, { type: 'request_domino_match_state', matchId, requestId: 'rs' })
    eq(framesOn(w, sc, 'domino_match_error').filter((frame) => frame.requestId === 'rs').map((frame) => frame.code), ['not_a_participant'], 'the participant state is not given to a spectator')
    eq(framesOn(w, sc, 'domino_match_state').length, 0, 'a spectator never gets a participant state')
    eq(framesOn(w, sc, 'domino_active_match').length, 0)
    // Нищо в мача.
    eq(runtimeOf(w).getDelivery(matchId, P(1))!.revision, revisionBefore, 'the match revision is unchanged by the refused attempts')
    eq([countFrames(c1, 'domino_match_state'), countFrames(c2, 'domino_match_state')], participantStatesBefore, 'the participants received nothing from the attempts')
    eq(w.proc.store.listParticipants(matchId), playersBefore, 'the participants of the match are unchanged')
    eq(w.ledgerRows(), ledgerBefore, 'no money movement')
    eq([...runtimeOf(w).getMatchStateCopy(matchId)!.playerOrder].sort(), [P(1), P(2)])
    eq(w.activeMatchOf(3), null, 'the spectator has no match')
    // Командите на самите участници продължават да работят (зрителят не е в пътя им).
    const view = runtimeOf(w).getDelivery(matchId, current)!.view
    ok(view.round.own !== null, 'the participant still has the private view')
  } finally { w.dispose() }
})

await check('[6b] „Излез“ връща зрителя към нормалното; повторен „Излез“ и „Излез“ на чужд мач нямат ефект', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const s = watch(w, 3, matchId)
    w.spectatorSend(s.connectionId, { type: 'unwatch_domino_match', matchId: 'other' })
    eq(w.proc.spectators.isSpectating(s.connectionId), true, 'unwatching another match changes nothing')
    w.spectatorSend(s.connectionId, { type: 'unwatch_domino_match', matchId })
    eq(w.proc.spectators.isSpectating(s.connectionId), false)
    eq(lastOf(all(w, s.connectionId), 'domino_spectator_ended'), { type: 'domino_spectator_ended', matchId, reason: 'left' })
    const before = all(w, s.connectionId).length
    w.spectatorSend(s.connectionId, { type: 'unwatch_domino_match', matchId })
    eq(all(w, s.connectionId).length, before, 'a repeated exit is silent')
    w.pump(3000)
    eq(all(w, s.connectionId).length, before, 'after leaving no more states arrive')
  } finally { w.dispose() }
})

// ── [7] ─────────────────────────────────────────────────────────────────────

await check('[7] край на мача: крайното състояние, после изричен край `finished`; регистърът е празен', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const s = watch(w, 3, matchId)
    w.playToEnd(matchId)
    const frames = all(w, s.connectionId)
    const endIndex = frames.findIndex((frame) => frame.type === 'domino_spectator_ended')
    ok(endIndex >= 0, 'an explicit end')
    eq(frames[endIndex], { type: 'domino_spectator_ended', matchId, reason: 'finished' })
    const finalIndex = frames.map((frame) => frame.type === 'domino_spectator_update' && (frame.view as DominoMatchView).phase === 'finished').lastIndexOf(true)
    ok(finalIndex >= 0 && finalIndex < endIndex, 'the final state comes BEFORE the end')
    eq(frames.slice(endIndex + 1).filter((frame) => frame.type === 'domino_spectator_update').length, 0, 'nothing after the end')
    eq(w.proc.spectators.stats().watching, 0, 'the registry is empty')
    eq(w.proc.spectators.spectatorCount(matchId), 0)
    const final = frames[finalIndex]!.view as DominoMatchView
    ok(final.result !== null && typeof final.result.winnerId === 'string', 'the result is public')
    eq(keysOf(frames).has('prizeAmount'), false, 'no prize in any spectator frame')
    const again = watch(w, 3, matchId, 'again')
    ok(['wrong_phase', 'match_not_found'].includes(String(errorOf(w, again.connectionId)?.code)), 'a finished match cannot be watched again')
  } finally { w.dispose() }
})

// ── [8] ─────────────────────────────────────────────────────────────────────

await check('[8] живот на наблюдението: един мач на връзка; затворена връзка; периодична проверка (VIP, флаг); участник, който започва свой мач', () => {
  const w = world()
  try {
    w.boot()
    const a = startedPair(w, {}, [1, 2])
    const b = startedPair(w, {}, [4, 5])
    // Смяна на мача: старият се освобождава (без ended — зрителят сам е поискал новия), участниците на стария виждат празен списък.
    const s = watch(w, 3, a.matchId)
    eq(w.proc.spectators.spectatorCount(a.matchId), 1)
    w.spectatorSend(s.connectionId, { type: 'watch_domino_match', matchId: b.matchId, requestId: 'sw' })
    eq([w.proc.spectators.spectatorCount(a.matchId), w.proc.spectators.spectatorCount(b.matchId)], [0, 1], 'one subscription per connection')
    eq(lastOf(all(w, a.c1), 'domino_spectators')?.spectators, [], 'the first match no longer shows the viewer')
    const statesBefore = framesOn(w, s.connectionId, 'domino_spectator_update').filter((frame) => frame.matchId === a.matchId).length
    w.pump(4000)
    eq(framesOn(w, s.connectionId, 'domino_spectator_update').filter((frame) => frame.matchId === a.matchId).length, statesBefore, 'no more states of the old match')
    ok(framesOn(w, s.connectionId, 'domino_spectator_update').some((frame) => frame.matchId === b.matchId), 'states of the new match')
    // Затворена връзка → регистърът се чисти, участниците виждат празен списък.
    w.closeConnection(s.connectionId)
    eq(w.proc.spectators.stats().watching, 0)
    eq(lastOf(all(w, b.c1), 'domino_spectators')?.spectators, [])
    // VIP изтича → периодичната проверка прекратява с причина.
    const v = watch(w, 6, a.matchId, 'v6')
    w.ports.notVip.add(P(6))
    w.proc.spectators.revalidate()
    eq(lastOf(all(w, v.connectionId), 'domino_spectator_ended')?.reason, 'vip_required')
    eq(w.proc.spectators.isSpectating('v6'), false)
    // Флагът е изключен → правото отпада.
    const f = watch(w, 7, a.matchId, 'f7')
    w.ports.flagOff = true
    w.proc.spectators.revalidate()
    eq(lastOf(all(w, f.connectionId), 'domino_spectator_ended')?.reason, 'forbidden')
    w.ports.flagOff = false
    // При доставка (не само при периодичната проверка) правото се проверява наново.
    const d = watch(w, 8, a.matchId, 'd8')
    w.ports.notVip.add(P(8))
    w.pump(9000) // изтича срокът на хода → нов преход
    eq(lastOf(all(w, d.connectionId), 'domino_spectator_ended')?.reason, 'vip_required', 'the right is re-checked on delivery')
    // Зрител, който започва свой мач, спира да гледа.
    const k = watch(w, 9, a.matchId, 'k9')
    eq(w.proc.spectators.isSpectating('k9'), true)
    const own = startedPair(w, {}, [9, 10])
    ok(own.matchId !== a.matchId)
    eq(w.proc.spectators.isSpectating('k9'), false, 'a profile whose own match started stops watching')
    eq(lastOf(all(w, k.connectionId), 'domino_spectator_ended')?.matchId, a.matchId)
  } finally { w.dispose() }
})

// ── [9] ─────────────────────────────────────────────────────────────────────

await check('[9] индикатор „Гледат“: само към участниците; списък при връщане на участник; никога към зрителите', () => {
  const w = world()
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    const s3 = watch(w, 3, matchId)
    const s4 = watch(w, 4, matchId)
    const list = lastOf(all(w, c1), 'domino_spectators')!
    eq(list.matchId, matchId)
    eq((list.spectators as Array<{ profileId: string }>).map((viewer) => viewer.profileId).sort(), [P(3), P(4)])
    eq((list.spectators as Array<{ displayName: string }>).map((viewer) => viewer.displayName).sort(), [`Player ${P(3)}`, `Player ${P(4)}`])
    eq(lastOf(all(w, c2), 'domino_spectators'), list, 'both participants see the same list')
    eq(framesOn(w, s3.connectionId, 'domino_spectators').length + framesOn(w, s4.connectionId, 'domino_spectators').length, 0, 'spectators never get the viewers list')
    // Връщане на участник (нова връзка + пълно състояние): веднага вижда и зрителите.
    const back = w.openConnection(1, 'back1')
    w.channelSend(back, { type: 'request_domino_match_state', matchId, requestId: 'rb' })
    eq((lastOf(all(w, back), 'domino_spectators')!.spectators as unknown[]).length, 2, 'a returning participant sees the viewers')
    // Един профил с две връзки се брои веднъж.
    watch(w, 3, matchId, 's3b')
    eq((lastOf(all(w, back), 'domino_spectators')!.spectators as unknown[]).length, 2, 'a profile counts once')
    w.spectatorSend(s3.connectionId, { type: 'unwatch_domino_match', matchId })
    w.spectatorSend('s3b', { type: 'unwatch_domino_match', matchId })
    eq((lastOf(all(w, back), 'domino_spectators')!.spectators as Array<{ profileId: string }>).map((viewer) => viewer.profileId), [P(4)], 'the live connection of the participant follows the list')
  } finally { w.dispose() }
})

await check('[9б] индикатор „Гледат“: начален (празен) списък след пълно състояние; празен списък, когато последният зрител си тръгне', () => {
  const w = world()
  try {
    w.boot()
    const { matchId, c2 } = startedPair(w)
    // Участник, получил пълно състояние при НУЛА зрители, получава след него празен списък — базата на клиента за звука при реален преход 0 → ≥ 1.
    const early = w.openConnection(1, 'early1')
    w.channelSend(early, { type: 'request_domino_match_state', matchId, requestId: 're' })
    eq(all(w, early).map((frame) => frame.type).filter((type) => type === 'domino_match_state' || type === 'domino_spectators'), ['domino_match_state', 'domino_spectators'], 'a full state with no viewers is followed by the baseline list')
    eq(lastOf(all(w, early), 'domino_spectators')?.spectators, [], 'the baseline list is empty')
    eq(lastOf(all(w, early), 'domino_spectators')?.matchId, matchId)
    // Жив зрител: списъкът с един; последният си тръгва → празен списък към всички участници (иконата изчезва).
    const s5 = watch(w, 5, matchId)
    eq((lastOf(all(w, early), 'domino_spectators')!.spectators as unknown[]).length, 1)
    eq((lastOf(all(w, c2), 'domino_spectators')!.spectators as unknown[]).length, 1)
    w.spectatorSend(s5.connectionId, { type: 'unwatch_domino_match', matchId })
    eq(lastOf(all(w, early), 'domino_spectators')?.spectators, [], 'the last viewer leaving pushes an empty list to the live connection of the participant')
    eq(lastOf(all(w, c2), 'domino_spectators')?.spectators, [], 'and to the other participant')
  } finally { w.dispose() }
})

// ── [10] ────────────────────────────────────────────────────────────────────

await check('[10] fail-closed: изглед, който не е публичен, не се праща никому; наблюдението се прекратява; изключване на модула', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const sent: Array<{ connectionId: string; message: Frame }> = []
    const errors: unknown[] = []
    const participantDelivery = runtimeOf(w).getDelivery(matchId, P(1))!
    ok(participantDelivery.view.round.own !== null, 'control: the participant delivery really is private')
    let mode: 'participant' | 'drawLeak' | 'ok' = 'participant'
    const publicDelivery = runtimeOf(w).getDelivery(matchId, null)!
    const leaky = { ...publicDelivery, events: [{ type: 'tile-drawn', playerId: P(1), slotIndex: 0, boneyardCount: 5, handCount: 8, tile: 12, slotId: 'slot-x' }] } as never
    const conns = new Map<string, { profileId: string; status: string }>([['x1', { profileId: P(3), status: 'connected' }], ['x2', { profileId: P(4), status: 'connected' }]])
    const spectators = createDominoSpectators({
      getConnection: (id) => conns.get(id) ?? null,
      getSession: (id) => { const c = conns.get(id); return c === undefined ? null : { account: { role: 'admin' }, profile: { profileId: c.profileId } } },
      send: (connectionId, message) => { sent.push({ connectionId, message: message as Frame }) },
      module: {
        getPublicDelivery: () => (mode === 'participant' ? participantDelivery : mode === 'drawLeak' ? leaky : publicDelivery),
        getMatchPlayers: () => [P(1), P(2)],
        getWatchAccess: () => ({ status: 'ok', value: { locked: false, authorizedProfileIds: new Set() } }),
        findActiveMatchOf: () => ({ status: 'ok', matchId: null }),
      },
      isVipActive: () => true,
      getDisplayName: () => 'n',
      sendToParticipants: () => { /* няма */ },
      isFeatureEnabled: () => true,
      onError: (cause) => { errors.push(cause) },
    })
    // Лична доставка (с ръка) към зрител — отказ; нищо не е пратено.
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    eq(sent.filter((entry) => entry.message.type === 'domino_spectator_update').length, 0, 'a private view is never sent to a spectator')
    eq(sent.map((entry) => entry.message.code), ['server_unavailable'])
    ok(errors.length > 0, 'the problem is reported')
    ok(!JSON.stringify(sent).includes('"hand"'), 'no hand in any message')
    // Събитие „теглене“ с плочка → отказ.
    mode = 'drawLeak'
    sent.length = 0
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    eq(sent.filter((entry) => entry.message.type === 'domino_spectator_update').length, 0, 'a tile-drawn event with a tile is never sent')
    // Публичен изглед минава; после доставката се подменя с подозрителна → наблюдението се прекратява.
    mode = 'ok'
    sent.length = 0
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    spectators.handle('x2', { type: 'watch_domino_match', matchId })
    eq(sent.filter((entry) => entry.message.type === 'domino_spectator_update').length, 2, 'a public view passes')
    mode = 'participant'
    sent.length = 0
    spectators.onNotification({ kind: 'match-updated', matchId, revision: 99, prevRevision: 98, trigger: 'system', action: 'tick' as never, phase: 'round-active' } as never)
    eq(sent.filter((entry) => entry.message.type === 'domino_spectator_update').length, 0, 'nothing suspicious was delivered')
    eq(sent.filter((entry) => entry.message.type === 'domino_spectator_ended').map((entry) => entry.message.reason), ['unavailable', 'unavailable'], 'both spectators were told it ended')
    eq(spectators.stats().watching, 0)
    // Изключване: нови съобщения се отказват, регистърът е празен.
    mode = 'ok'
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    eq(spectators.stats().watching, 1)
    spectators.shutdown()
    eq(spectators.stats().watching, 0)
    sent.length = 0
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    eq(sent.map((entry) => entry.message.code), ['server_unavailable'], 'refused while stopped')
    spectators.handle('x1', { type: 'unwatch_domino_match', matchId }) // не хвърля
  } finally { w.dispose() }
})

await check('[10b] грешка в получател или в модул никога не се разпространява', () => {
  const w = world()
  try {
    w.boot()
    const { matchId } = startedPair(w)
    const errors: unknown[] = []
    const conns = new Map<string, { profileId: string; status: string }>([['x1', { profileId: P(3), status: 'connected' }]])
    const spectators = createDominoSpectators({
      getConnection: (id) => conns.get(id) ?? null,
      getSession: (id) => { const c = conns.get(id); return c === undefined ? null : { account: { role: 'admin' }, profile: { profileId: c.profileId } } },
      send: () => { throw new Error('socket exploded') },
      module: {
        getPublicDelivery: (id) => runtimeOf(w).getDelivery(id, null),
        getMatchPlayers: () => { throw new Error('module exploded') },
        getWatchAccess: () => { throw new Error('store exploded') },
        findActiveMatchOf: () => ({ status: 'ok', matchId: null }),
      },
      isVipActive: () => { throw new Error('vip exploded') },
      getDisplayName: () => { throw new Error('profile exploded') },
      sendToParticipants: () => { throw new Error('participants exploded') },
      onError: (cause) => { errors.push(cause) },
    })
    spectators.handle('x1', { type: 'watch_domino_match', matchId })
    spectators.onNotification({ kind: 'match-updated', matchId, revision: 1, prevRevision: 0, trigger: 'system', action: 'tick' as never, phase: 'round-active' } as never)
    spectators.revalidate()
    spectators.onConnectionClosed('x1')
    spectators.endForProfiles([P(3)])
    eq(spectators.stats().watching, 0)
    ok(errors.length > 0)
  } finally { w.dispose() }
})

// ── [11] ────────────────────────────────────────────────────────────────────

await check('[11] чистота на кода: без реално време, таймери, случайност, логване и пари в протокола и в интеграцията на наблюдението', () => {
  for (const file of ['src/games/domino/protocol/dominoSpectatorProtocol.ts', 'src/games/domino/integration/dominoSpectators.ts', 'src/games/domino/integration/dominoWatchAccess.ts']) {
    const code = readFileSync(resolve(serverRoot, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    ok(!/Date\.now\(|setTimeout\(|setInterval\(|Math\.random\(|randomUUID|process\.|console\./.test(code), `${file}: no real clock, timer, randomness or logging`)
    ok(!/\b(ledger|debit|credit|refund|payout|wallet|settle)\w*/i.test(code), `${file}: no money`)
    ok(!/\b(submitCommand|submitClientCommand|startMatch|createMatch|markResultSeen|findPrizeAmount)\b/.test(code), `${file}: no runtime/store write path`)
  }
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
if (failedChecks > 0) process.exit(1)

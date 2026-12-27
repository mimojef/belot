/**
 * checkDominoEngineStage3B — Етап 3Б на Домино: чист модел на игровото време и сроковете (изкуствен часовник; без реално изчакване и таймери).
 *
 *   [1]  Конфигурация: петте времена за ход, стойности по подразбиране, невалидни стойности, фиксиране за целия мач
 *   [2]  Довереното `now`: невалидни стойности на всеки вход; часовник назад спрямо последния преход; числови граници
 *   [3]  Интервал за раздаване: без игра, без срок за ход, без timeout и без бот; deal-end — преждевременен, точен, закъснял, повторен, чужд
 *   [4]  Срок на човешкия ход за всяко от петте времена: последната милисекунда, точно на срока, след срока; нов ход — нов срок
 *   [5]  Задължително теглене: общ срок 30 s (всяка плочка не го рестартира); допустима плочка → пълно време за поставяне; невалидните команди не дават време
 *   [6]  Автоматични пасове: незабавни, без timeout; срок само за играча, който действа; връщане на реда — нов ход и нов срок; блокиране → пауза
 *   [7]  turn-timeout: преждевременен, точен, повторен, чужд, по време на раздаване и пауза, за място на бот; записаното изтичане е окончателно
 *   [8]  Пауза: преждевременно стартиране без разбъркване, точно в края, повторено; напускане не рестартира паузата
 *   [9]  Напускане по време на раздаване, при изтекъл срок и в пауза; победа на последния останал без активен срок
 *   [10] Остарели системни команди и команди от друг мач (еднакви мачове)
 *   [11] Следващото системно действие: идентичност, срок, независим оракул; тегленето в срока за теглене не го променя
 *   [12] JSON сериализация и продължаване от възстановено състояние
 *   [13] Повредени времеви състояния: целеви повреди с точния код и матрица от единични промени
 *   [14] Защитени изгледи: публичните срокове; еднакви за всички; клиентските времена не се приемат
 *   [15] Детерминирани симулации на цели мачове с изкуствено време срещу независим модел на сроковете
 *   [16] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3b (от папка server)
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_MAX_TIME_MS,
  DOMINO_TURN_SECONDS_OPTIONS,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoStartNextRoundCommand,
  findDominoMatchViolations,
  getDominoNextDueAction,
  projectDominoMatchEvents,
  startDominoMatch,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchStartInput,
  type DominoMatchState,
  type DominoRandomSource,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { getTestBotTurn, randomViewStrategy } from './dominoTestBot.js' // Етап 3Д: ботът играе само през bot-act

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

function check(label: string, fn: () => void): void {
  const checkStartedAt = Date.now()
  try {
    fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message: string): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

function throwsEngine(fn: () => unknown, code: 'invalid-input' | 'illegal-move' | 'invariant-violation', message: string): void {
  assertions += 1
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof DominoEngineError, `${message}: expected DominoEngineError, got ${error instanceof Error ? `${error.name}: ${error.message}` : typeof error}`)
    assert.equal((error as DominoEngineError).code, code, `${message}: expected ${code}, got ${(error as DominoEngineError).code}`)
    return
  }
  assert.fail(`${message}: expected ${code}, but the call succeeded`)
}

type Obj = Record<string, unknown>
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
const idsFor = (n: number): string[] => PLAYER_IDS.slice(0, n)
const UNLIMITED = DOMINO_MAX_TARGET_SCORE
const T0 = 1_700_000_000_000 // изкуствен часовник в реалистичен диапазон (без реално време)

function makeRng(seed: number): () => number {
  let a = (seed ^ 0x9e3779b9) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = <T>(items: readonly T[], rng: () => number): T => items[Math.floor(rng() * items.length)]!

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, normalize(inner)]))
  }
  return value
}
const canon = (value: unknown): string => JSON.stringify(normalize(value))
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

function countingRandom(seed: number): { source: DominoRandomSource; calls: () => number } {
  const inner = seeded(seed)
  let calls = 0
  return { source: { nextInt(maxExclusive: number): number { calls += 1; return inner.nextInt(maxExclusive) } }, calls: () => calls }
}

function accepted(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'accepted' }> {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  return result
}

// ── Помощници (само публичният интерфейс на каналите) ───────────────────────

/** Следващата игрова команда на играча на ход, обвързана с мача. */
function gameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const options = computeDominoTurnOptions(round)
  const base = { matchId: state.matchId, playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (options.kind === 'root') return { type: 'place', ...base, tile: pick(options.tiles, rng) }
  if (options.kind === 'place') { const move = pick(options.moves, rng); return { type: 'place', ...base, tile: move.tile, end: move.end } }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: pick(options.slotIds, rng) }
  throw new Error('the round is finished')
}

const client = (state: DominoMatchState, command: unknown, now: number, actorId?: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId: actorId ?? ((command as Obj).playerId as string), now })
const system = (state: DominoMatchState, command: unknown, now: number, random?: DominoRandomSource): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, random === undefined ? { now } : { now, random })
/** Ботът довършва цял ход през дължимото `bot-act` (Етап 3Д: единично действие на бот няма); доверен симулатор с произволен позволен избор. */
const bot = (state: DominoMatchState, now: number, rng: () => number): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, getDominoNextDueAction(state)!.command, { now, botStrategy: randomViewStrategy(rng) })
const dealEnd = (state: DominoMatchState, roundNo = state.round.roundNo): Obj => ({ type: 'deal-end', matchId: state.matchId, roundNo })
// Етап 3В: timeout-ът носи и поколението на управлението на мястото на ход.
const epochOnTurn = (state: DominoMatchState): number => (state.round.currentPlayerId === null ? 0 : state.controlEpoch[state.round.currentPlayerId]!)
const timeout = (state: DominoMatchState, turnSeq = state.round.turnSeq, roundNo = state.round.roundNo): Obj => ({ type: 'turn-timeout', matchId: state.matchId, roundNo, turnSeq, controlEpoch: epochOnTurn(state) })
const leaveOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'leave', matchId: state.matchId, playerId })
const resumeOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'resume', matchId: state.matchId, playerId, controlEpoch: state.controlEpoch[playerId]! })

function start(n: 2 | 4, seed: number, options: Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> & { matchId?: string } = {}): DominoMatchState {
  return startDominoMatch({ matchId: options.matchId ?? `t-${n}-${seed}`, playerIds: idsFor(n), random: seeded(seed), seedSource: seeded(seed + 7777), now: T0, targetScore: UNLIMITED, ...options })
}

/** Завършва раздаването точно в края му. */
function afterDeal(state: DominoMatchState): DominoMatchState {
  const timing = state.timing!
  if (timing.kind !== 'deal') return state
  return accepted(system(state, dealEnd(state), timing.endsAt), 'deal-end').state
}

/** Мач с изкуствен часовник: всяко действие е в посочен момент; системните команди — по срока. */
class Clocked {
  state: DominoMatchState
  readonly rng: () => number
  readonly random: DominoRandomSource
  constructor(n: 2 | 4, seed: number, options: Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> & { matchId?: string } = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    this.state = startDominoMatch({ matchId: options.matchId ?? `c-${n}-${seed}`, playerIds: idsFor(n), random: this.random, seedSource: seeded(seed + 7777), now: T0, targetScore: UNLIMITED, ...options })
  }
  get now(): number { return this.state.updatedAt }
  dealDone(): void { this.state = afterDeal(this.state) }
  /** Ход на играча на ход след `delay` ms (човек — клиентски вход, напуснал — бот). */
  play(delay = 1): DominoMatchEvent[] {
    const timing = this.state.timing
    // Етап 3Г: ботът действа не по-рано от срока си за хода.
    const at = Math.max(this.now + delay, timing !== null && timing.kind === 'turn' && timing.botActionAt !== null ? timing.botActionAt : 0)
    const result = getTestBotTurn(this.state) !== null ? bot(this.state, at, this.rng) : client(this.state, gameCommand(this.state, this.rng), at)
    const outcome = accepted(result, 'play')
    this.state = outcome.state
    return outcome.events
  }
  playRound(): void { while (this.state.phase === 'round-active') { if (this.state.timing!.kind === 'deal') this.dealDone(); else this.play() } }
  nextRound(): void {
    const timing = this.state.timing!
    if (timing.kind !== 'pause') throw new Error('not in a pause')
    this.state = accepted(system(this.state, createDominoStartNextRoundCommand(this.state), timing.endsAt, this.random), 'start').state
  }
  leave(playerId: string, delay = 1): DominoMatchEvent[] {
    const outcome = accepted(client(this.state, leaveOf(this.state, playerId), this.now + delay, playerId), `leave ${playerId}`)
    this.state = outcome.state
    return outcome.events
  }
}

/**
 * Етап 3Г: ОТЛОЖЕНО връщане — временно заместеният иска управлението в собствения ход след човешкия срок (закъснял runtime, ботът не е действал).
 * Управлението остава у бота, заявката е записана (`resumeRequestedAt`), а дължимото действие на бота довършва хода. Връща това състояние.
 */
function deferredResume(n: 2 | 4, seed: number, options: Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> = {}, lateBy = 9): { state: DominoMatchState; mover: string; deadline: number } {
  const replaced = replacedOnTurn(n, seed, options)
  const state = accepted(client(replaced.state, resumeOf(replaced.state, replaced.mover), replaced.deadline + lateBy, replaced.mover), 'late resume').state
  return { state, mover: replaced.mover, deadline: replaced.deadline }
}

/** Етап 3В: временно заместеният (поел го е ботът при изтекло време) отново е на ход, а ботът още не е действал. */
function replacedOnTurn(n: 2 | 4, seed: number, options: Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> = {}): { state: DominoMatchState; mover: string; deadline: number } {
  const game = new Clocked(n, seed, options)
  game.dealDone()
  const mover = game.state.round.currentPlayerId!
  const first = game.state.timing!
  if (first.kind !== 'turn') throw new Error('turn timing expected')
  game.state = accepted(system(game.state, timeout(game.state), first.deadlineAt), 'takeover').state
  // До следващия ход на заместения (управлението се запазва и между рундовете); ботът не действа — runtime „закъснява“.
  for (let guard = 0; guard < 5000; guard += 1) {
    const state = game.state
    if (state.phase === 'finished') throw new Error('the match ended before the replaced player was on turn again')
    if (state.phase === 'round-pause') { game.nextRound(); continue }
    if (state.timing!.kind === 'deal') { game.dealDone(); continue }
    if (state.round.currentPlayerId === mover) break
    game.play(3)
  }
  const timing = game.state.timing!
  if (timing.kind !== 'turn' || game.state.round.currentPlayerId !== mover || game.state.control[mover] !== 'bot') throw new Error('the replaced player is not on turn')
  return { state: game.state, mover, deadline: timing.deadlineAt }
}

// ── [1] Конфигурация ────────────────────────────────────────────────────────

check('[1] конфигурация: петте времена за ход, стойности по подразбиране, невалидни стойности; фиксирана за целия мач и недостъпна за игрови команди', () => {
  eq([...DOMINO_TURN_SECONDS_OPTIONS], [5, 10, 15, 20, 30])
  const defaults = startDominoMatch({ matchId: 'd', playerIds: idsFor(2), random: seeded(1), now: T0 })
  eq(defaults.config, { targetScore: 50, roundPauseMs: 5000, turnSeconds: 15, dealMs: 1000 }, 'defaults: 15 s per turn, 5000 ms pause, 1000 ms deal')
  for (const turnSeconds of [5, 10, 15, 20, 30]) {
    const state = afterDeal(start(4, turnSeconds, { turnSeconds }))
    eq(state.config.turnSeconds, turnSeconds)
    eq(state.timing, { kind: 'turn', roundNo: 1, turnSeq: 1, startedAt: T0 + 1000, deadlineAt: T0 + 1000 + turnSeconds * 1000, botActionAt: null, resumeRequestedAt: null }, `${turnSeconds} s: deadline = start + ${turnSeconds} × 1000`)
    eq(createDominoMatchView(state, null).turnSeconds, turnSeconds)
  }
  for (const bad of [0, 1, 3, 4, 6, 7, 14, 16, 25, 31, 60, -5, 15.5, '15', null, Number.NaN, Infinity, true, [15], {}]) {
    throwsEngine(() => startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: T0, turnSeconds: bad as never }), 'invalid-input', `turnSeconds ${String(bad)}`)
  }
  for (const bad of [0, -1, 30_001, 1.5, '1000', null, Number.NaN, -0]) {
    throwsEngine(() => startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: T0, dealMs: bad as never }), 'invalid-input', `dealMs ${String(bad)}`)
  }
  for (const good of [1, 250, 30_000]) eq(startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: T0, dealMs: good, random: seeded(2) }).timing, { kind: 'deal', roundNo: 1, startedAt: T0, endsAt: T0 + good })
  // Фиксирана: игрова или системна команда не може да я промени (непознатите полета са неправилна форма).
  const state = afterDeal(start(2, 3, { turnSeconds: 10 }))
  const move = gameCommand(state, makeRng(1))
  for (const extra of [{ turnSeconds: 30 }, { dealMs: 1 }, { roundPauseMs: 1 }, { deadlineAt: T0 + 999_999 }, { now: T0 }, { config: { turnSeconds: 30 } }]) {
    eq(rejected(client(state, { ...move, ...extra }, state.updatedAt + 1)).reason, 'malformed-command', `a game command cannot carry ${Object.keys(extra)[0]!}`)
    eq(rejected(system(state, { ...timeout(state), ...extra }, state.updatedAt + 1)).reason, 'malformed-command', `a system command cannot carry ${Object.keys(extra)[0]!}`)
  }
  // През целия мач конфигурацията е същата.
  const game = new Clocked(4, 5, { turnSeconds: 20, dealMs: 700, roundPauseMs: 3000, targetScore: 60 })
  const config = canon(game.state.config)
  for (let guard = 0; guard < 4000 && game.state.phase !== 'finished'; guard += 1) {
    if (game.state.phase === 'round-active') { if (game.state.timing!.kind === 'deal') game.dealDone(); else game.play(3) } else game.nextRound()
    eq(canon(game.state.config), config)
  }
  eq(game.state.phase, 'finished')
})

// ── [2] Довереното време ────────────────────────────────────────────────────

check('[2] довереното now: невалидни стойности на всеки вход; часовник назад спрямо последния преход (без промяна); числови граници', () => {
  const badTimes: unknown[] = [undefined, null, -1, -0, 1.5, Number.NaN, Infinity, -Infinity, '1700000000000', DOMINO_MAX_TIME_MS + 1, 2 ** 53, {}, [T0], true]
  for (const now of badTimes) throwsEngine(() => startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: now as never }), 'invalid-input', `start with now ${String(now)}`)
  const deal = start(4, 7)
  const ready = afterDeal(deal)
  const move = gameCommand(ready, makeRng(2))
  for (const now of badTimes) {
    throwsEngine(() => applyDominoClientCommand(ready, move, { actorId: move.playerId as string, now: now as never }), 'invalid-input', `client with now ${String(now)}`)
    throwsEngine(() => applyDominoSystemCommand(deal, dealEnd(deal), { now: now as never }), 'invalid-input', `system with now ${String(now)}`)
  }
  throwsEngine(() => applyDominoSystemCommand(deal, dealEnd(deal), {} as never), 'invalid-input', 'the system entry needs now')
  throwsEngine(() => applyDominoClientCommand(ready, move, { actorId: move.playerId as string } as never), 'invalid-input', 'the client entry needs now')
  // Часовник назад: по-ранно now от последния приет преход → грешка на сървъра, нищо не се променя.
  const before = canon(ready)
  for (const now of [ready.updatedAt - 1, ready.updatedAt - 60_000, 0]) {
    throwsEngine(() => client(ready, move, now), 'invalid-input', `client clock backwards ${now}`)
    throwsEngine(() => system(ready, timeout(ready), now), 'invalid-input', `system clock backwards ${now}`)
    throwsEngine(() => client(ready, leaveOf(ready, 'ann'), now, 'ann'), 'invalid-input', 'a departure with the clock backwards')
  }
  eq(canon(ready), before, 'nothing changed')
  // Същата милисекунда е позволена.
  eq(accepted(client(ready, move, ready.updatedAt)).state.updatedAt, ready.updatedAt)
  // Ботът играе само през системното bot-act (Етап 3Д): контекстът е средата с доверено `now`.
  const botGame = new Clocked(4, 8)
  botGame.dealDone()
  botGame.leave(botGame.state.round.currentPlayerId!)
  const dueBot = getDominoNextDueAction(botGame.state)!
  eq(dueBot.kind, 'bot-act')
  for (const env of [undefined, null, {}, { now: -1 }, { now: 1.5 }, { now: botGame.state.updatedAt - 1 }]) {
    throwsEngine(() => applyDominoSystemCommand(botGame.state, dueBot.command, env as never), 'invalid-input', `bot-act environment ${JSON.stringify(env) ?? String(env)}`)
  }
  // Етап 3Г: ботът на напусналия действа от срока си (1000–2000 ms след напускането).
  const botTiming = botGame.state.timing!
  if (botTiming.kind !== 'turn' || botTiming.botActionAt === null) throw new Error('a bot turn')
  eq(rejected(system(botGame.state, dueBot.command, botTiming.botActionAt - 1)).reason, 'too-early')
  eq(accepted(system(botGame.state, dueBot.command, botTiming.botActionAt + 5)).state.updatedAt, botTiming.botActionAt + 5)
  // Числови граници: до самата граница сроковете са точни безопасни цели числа; време след границата не се приема.
  const edgeStart = DOMINO_MAX_TIME_MS - 60_000
  const edge = startDominoMatch({ matchId: 'edge', playerIds: idsFor(2), now: edgeStart, random: seeded(4), dealMs: 30_000, turnSeconds: 30 })
  eq(edge.timing, { kind: 'deal', roundNo: 1, startedAt: edgeStart, endsAt: edgeStart + 30_000 })
  const edgeReady = afterDeal(edge)
  eq(edgeReady.timing, { kind: 'turn', roundNo: 1, turnSeq: 1, startedAt: edgeStart + 30_000, deadlineAt: DOMINO_MAX_TIME_MS, botActionAt: null, resumeRequestedAt: null }, 'the deadline at the bound is exact')
  ok(Number.isSafeInteger(DOMINO_MAX_TIME_MS + 60_000) && DOMINO_MAX_TIME_MS + 60_000 < Number.MAX_SAFE_INTEGER, 'every derived deadline stays a safe integer')
  eq(findDominoMatchViolations(edgeReady), [])
  eq(rejected(client(edgeReady, gameCommand(edgeReady, makeRng(1)), DOMINO_MAX_TIME_MS)).reason, 'turn-expired', 'the deadline at the bound is reachable')
  eq(accepted(system(edgeReady, timeout(edgeReady), DOMINO_MAX_TIME_MS)).status, 'accepted')
  throwsEngine(() => client(edgeReady, gameCommand(edgeReady, makeRng(1)), DOMINO_MAX_TIME_MS + 1), 'invalid-input', 'time beyond the bound')
})

// ── [3]–[4] Раздаване и срок на хода ────────────────────────────────────────

check('[3] интервал за раздаване: без игра, срок за ход, timeout и бот; deal-end — преждевременен, точен, закъснял, повторен, чужд рунд и мач', () => {
  for (const n of [2, 4] as const) {
    const state = start(n, 11, { dealMs: 1200 })
    eq(state.phase, 'round-active')
    eq(state.timing, { kind: 'deal', roundNo: 1, startedAt: T0, endsAt: T0 + 1200 })
    eq(state.updatedAt, T0)
    const before = canon(state)
    const move = gameCommand(state, makeRng(1))
    // Никакви игрови действия — дори дълго след края, докато сървърът не обработи deal-end (без потвърждение от клиента).
    for (const at of [T0, T0 + 1, T0 + 1199, T0 + 1200, T0 + 60_000]) eq(rejected(client(state, move, at), `move at +${at - T0}`).reason, 'deal-in-progress')
    eq(getTestBotTurn(state), null, 'no bot during the deal')
    eq(rejected(system(state, timeout(state), T0 + 60_000)).reason, 'deal-in-progress', 'no timeout during the deal')
    const due = getDominoNextDueAction(state)!
    eq([due.kind, due.dueAt, due.roundNo, due.turnSeq, due.matchId], ['deal-end', T0 + 1200, 1, null, state.matchId])
    // deal-end: преждевременен → отказ без промяна.
    eq(rejected(system(state, dealEnd(state), T0 + 1199)).reason, 'too-early')
    eq(canon(state), before)
    // Клиент не може да подаде deal-end.
    eq(rejected(client(state, dealEnd(state), T0 + 1200, 'ann')).reason, 'malformed-command')
    // Точно в края.
    const ended = accepted(system(state, dealEnd(state), T0 + 1200))
    eq(ended.state.timing, { kind: 'turn', roundNo: 1, turnSeq: 1, startedAt: T0 + 1200, deadlineAt: T0 + 1200 + 15_000, botActionAt: null, resumeRequestedAt: null })
    eq(ended.events, [{ type: 'deal-ended', roundNo: 1, turnSeq: 1, playerId: state.round.currentPlayerId!, deadlineAt: T0 + 16_200 }])
    eq(canon(ended.state.round), canon(state.round), 'the round itself is unchanged')
    // Закъснял (runtime е обработил таймера по-късно): срокът на хода тече от действителното начало.
    const late = accepted(system(state, dealEnd(state), T0 + 1200 + 700)).state
    eq(late.timing!.kind === 'turn' ? [late.timing!.startedAt, late.timing!.deadlineAt] : null, [T0 + 1900, T0 + 1900 + 15_000])
    // Повторен, чужд рунд, чужд мач, неправилни форми.
    eq(rejected(system(ended.state, dealEnd(state), T0 + 1300)).reason, 'stale-command', 'a repeated deal-end does not start the first turn twice')
    eq(rejected(system(state, dealEnd(state, 2), T0 + 1200)).reason, 'future-command')
    eq(rejected(system(state, { ...dealEnd(state), matchId: 'other' }, T0 + 1200)).reason, 'wrong-match')
    for (const bad of [{ type: 'deal-end', matchId: state.matchId }, { ...dealEnd(state), roundNo: 0 }, { ...dealEnd(state), roundNo: '1' }, { ...dealEnd(state), turnSeq: 1 }, { ...dealEnd(state), now: T0 + 5000 }]) {
      eq(rejected(system(state, bad, T0 + 1200)).reason, 'malformed-command', `malformed deal-end ${JSON.stringify(bad)}`)
    }
  }
  // Раздаването на следващ рунд: започва при start-next-round и е обвързано с новия рунд.
  const game = new Clocked(4, 12, { dealMs: 900 })
  game.playRound()
  const pause = game.state
  const pauseTiming = pause.timing!
  ok(pauseTiming.kind === 'pause', 'a pause')
  game.nextRound()
  eq(game.state.timing, { kind: 'deal', roundNo: 2, startedAt: pauseTiming.kind === 'pause' ? pauseTiming.endsAt : 0, endsAt: (pauseTiming.kind === 'pause' ? pauseTiming.endsAt : 0) + 900 })
  eq(rejected(system(game.state, dealEnd(game.state, 1), game.state.updatedAt + 900)).reason, 'stale-command', 'the deal-end of the previous round')
  eq(rejected(system(pause, dealEnd(pause, 2), pause.updatedAt + 1)).reason, 'future-command', 'the deal-end of a round that has not started')
  eq(rejected(system(pause, dealEnd(pause, 1), pause.updatedAt + 1)).reason, 'stale-command')
})

check('[4] срок на човешкия ход за всяко от петте времена: последната милисекунда е навреме, точно на срока и след него — изтекъл; нов ход — нов срок', () => {
  for (const turnSeconds of [5, 10, 15, 20, 30] as const) {
    for (const n of [2, 4] as const) {
      const state = afterDeal(start(n, 20 + turnSeconds, { turnSeconds }))
      const timing = state.timing!
      if (timing.kind !== 'turn') throw new Error('turn timing expected')
      eq(timing.deadlineAt - timing.startedAt, turnSeconds * 1000)
      const move = gameCommand(state, makeRng(turnSeconds))
      const before = canon(state)
      eq(rejected(client(state, move, timing.deadlineAt)).reason, 'turn-expired', `${turnSeconds} s: exactly at the deadline`)
      eq(rejected(client(state, move, timing.deadlineAt + 1)).reason, 'turn-expired', `${turnSeconds} s: after the deadline`)
      eq(rejected(client(state, move, timing.deadlineAt + 3_600_000)).reason, 'turn-expired')
      eq(canon(state), before, 'a late command changes nothing')
      const inTime = accepted(client(state, move, timing.deadlineAt - 1), `${turnSeconds} s: the last millisecond`)
      // Нов ход (нов turnSeq) — нов срок от момента на прехода.
      const next = inTime.state.timing!
      if (inTime.state.phase === 'round-active') {
        ok(next.kind === 'turn' && next.turnSeq === inTime.state.round.turnSeq && next.turnSeq > timing.turnSeq, 'a new turn')
        eq(next.kind === 'turn' ? [next.startedAt, next.deadlineAt, next.botActionAt] : null, [timing.deadlineAt - 1, timing.deadlineAt - 1 + turnSeconds * 1000, null])
      }
      // Напускането не е ограничено от срока.
      eq(accepted(client(state, leaveOf(state, state.round.currentPlayerId!), timing.deadlineAt + 50_000)).status, 'accepted')
    }
  }
})

// ── [5] Тегленето не рестартира срока ───────────────────────────────────────

/** Двама с изкуствено време до момент, в който играчът на ход трябва да тегли. */
function drawSituation(seed: number): Clocked | null {
  const game = new Clocked(2, seed, { turnSeconds: 10 })
  game.dealDone()
  for (let guard = 0; guard < 80 && game.state.phase === 'round-active'; guard += 1) {
    if (computeDominoTurnOptions(game.state.round).kind === 'draw' && game.state.round.boneyard.length >= 2) return game
    game.play(2)
  }
  return null
}

check('[5] задължително теглене: общ срок 30 s (всяка плочка не го рестартира, срокът за поставяне не тече); допустима плочка → пълно време за поставяне; невалидните команди не дават време', () => {
  let situations = 0
  let multiDraws = 0
  let reachedPlace = 0
  let stayedDrawing = 0
  for (let seed = 1; seed <= 60; seed += 1) {
    const game = drawSituation(seed)
    if (game === null) continue
    situations += 1
    const state = game.state
    const timing = state.timing!
    if (timing.kind !== 'turn') throw new Error('turn timing expected')
    const mover = state.round.currentPlayerId!
    // Ходът започва със задължително теглене: срокът е 30 s (не 10 s — времето за ход на масата в тази проверка).
    eq(timing.deadlineAt - timing.startedAt, 30_000, 'the draw window is 30 s, not the table turn time')
    // Невалидни и повторени команди не дават време.
    const rng = makeRng(seed)
    const invalid: Obj[] = [
      { type: 'draw', matchId: state.matchId, playerId: mover, roundNo: 1, turnSeq: state.round.turnSeq, step: state.round.step, slotId: '0123456789abcdef' },
      { type: 'place', matchId: state.matchId, playerId: mover, roundNo: 1, turnSeq: state.round.turnSeq, step: state.round.step, tile: state.round.hands[mover]![0]! },
      { type: 'draw', matchId: state.matchId, playerId: mover, roundNo: 1, turnSeq: state.round.turnSeq + 1, step: 0, slotId: state.round.boneyard[0]!.slotId },
    ]
    for (const command of invalid) eq(rejected(client(state, command, timing.startedAt + 1)).status, 'rejected')
    // Тегления в един и същ ход: докато още трябва да тегли — същият общ срок; допустима плочка — пълно време за поставяне от момента на тегленето.
    let current = state
    let at = timing.startedAt + 100
    let draws = 0
    while (current.phase === 'round-active' && current.round.currentPlayerId === mover && computeDominoTurnOptions(current.round).kind === 'draw' && at < timing.deadlineAt - 1) {
      const command = gameCommand(current, rng)
      const result = accepted(client(current, command, at), 'draw')
      draws += 1
      if (result.state.round.turnSeq === state.round.turnSeq) {
        ok(result.state.round.step > current.round.step, 'the step grew')
        if (computeDominoTurnOptions(result.state.round).kind === 'draw') {
          eq(result.state.timing, timing, 'a draw that leaves the player drawing keeps the common draw deadline')
          stayedDrawing += 1
        } else {
          // Допустима плочка: пълното време за поставяне започва в момента на тегленето; същият ход, без срок на бот.
          eq(result.state.timing, { kind: 'turn', roundNo: 1, turnSeq: timing.turnSeq, startedAt: at, deadlineAt: at + 10_000, botActionAt: null, resumeRequestedAt: null }, 'a playable tile starts the full placement time')
          reachedPlace += 1
          // Точно на новия срок — изтекъл; в последната милисекунда — навреме.
          eq(rejected(client(result.state, gameCommand(result.state, rng), at + 10_000)).reason, 'turn-expired', 'the placement time is exactly turnSeconds')
          accepted(client(result.state, gameCommand(result.state, rng), at + 10_000 - 1), 'a placement in the last millisecond of the new window')
        }
      }
      current = result.state
      at += 2_000
    }
    if (draws >= 2) multiDraws += 1
    // Ако играчът още трябва да тегли в същия ход, срокът е същият общ срок: на срока е изтекъл и нова плочка не го удължава.
    if (current.phase === 'round-active' && current.round.turnSeq === state.round.turnSeq && computeDominoTurnOptions(current.round).kind === 'draw') {
      eq(current.timing, timing, 'the same common draw deadline after the draws')
      eq(rejected(client(current, gameCommand(current, rng), timing.deadlineAt)).reason, 'turn-expired', 'no extra time after drawing')
      // Теглене в последната милисекунда е навреме.
      accepted(client(current, gameCommand(current, rng), timing.deadlineAt - 1), 'a draw in the last millisecond')
    }
  }
  ok(situations >= 20 && multiDraws >= 5 && reachedPlace >= 5 && stayedDrawing >= 5, `${situations} draw situations, ${multiDraws} with several draws, ${stayedDrawing} draws that kept the deadline, ${reachedPlace} that reached a placement`)
})

// ── [6] Автоматични пасове ──────────────────────────────────────────────────

check('[6] автоматични пасове: незабавни и без timeout; срок само за играча, който действа; връщане на реда е нов ход с нов срок; блокиране → пауза', () => {
  let passTransitions = 0
  let returned = 0
  let blocked = 0
  for (let seed = 1; seed <= 150 && (passTransitions < 40 || returned < 3 || blocked < 5); seed += 1) {
    const game = new Clocked(seed % 2 === 0 ? 4 : 2, 100 + seed)
    game.dealDone()
    while (game.state.phase === 'round-active') {
      const before = game.state
      const events = game.play(7)
      const after = game.state
      const passes = events.filter((event) => event.type === 'turn-passed')
      if (passes.length === 0) continue
      passTransitions += 1
      if (after.phase === 'round-active') {
        // Един срок — за играча, който действително трябва да действа; от момента на прехода.
        const timing = after.timing!
        ok(timing.kind === 'turn' && timing.turnSeq === after.round.turnSeq && timing.startedAt === after.updatedAt, 'the deadline belongs to the player who acts')
        const due = getDominoNextDueAction(after)
        ok(due !== null && due.kind === 'turn-timeout' && due.playerId === after.round.currentPlayerId && due.turnSeq === after.round.turnSeq, 'only the acting player has a timeout')
        for (const pass of passes) ok(pass.type === 'turn-passed' && pass.playerId !== after.round.currentPlayerId || after.round.turnSeq !== (pass as { turnSeq: number }).turnSeq, 'a passed turn has no deadline')
        if (after.round.currentPlayerId === before.round.currentPlayerId && after.round.turnSeq > before.round.turnSeq) {
          returned += 1
          ok(timing.kind === 'turn' && before.timing!.kind === 'turn' && timing.startedAt > before.timing!.startedAt, 'the turn came back: a new turn with a new deadline')
        }
      } else if (after.round.end !== null && after.round.end.reason === 'blocked') {
        blocked += 1
        ok(after.timing === null || (after.timing.kind === 'pause' && after.timing.startedAt === after.updatedAt), 'a blocked round goes straight to the pause')
      }
    }
  }
  ok(passTransitions >= 40 && returned >= 3 && blocked >= 5, `${passTransitions} transitions with automatic passes, ${returned} returned turns, ${blocked} blocked rounds`)
})

// ── [7] turn-timeout ────────────────────────────────────────────────────────

check('[7] turn-timeout: преждевременен, точен, повторен, чужд, по време на раздаване и пауза, за място на бот; записаното изтичане е окончателно', () => {
  const state = afterDeal(start(4, 31, { turnSeconds: 5 }))
  const timing = state.timing!
  if (timing.kind !== 'turn') throw new Error('turn')
  const mover = state.round.currentPlayerId!
  const due = getDominoNextDueAction(state)!
  eq([due.kind, due.dueAt, due.playerId, due.turnSeq], ['turn-timeout', timing.deadlineAt, mover, timing.turnSeq])
  const counter = countingRandom(1)
  eq(rejected(system(state, timeout(state), timing.deadlineAt - 1, counter.source)).reason, 'too-early')
  eq(rejected(client(state, timeout(state), timing.deadlineAt, mover)).reason, 'malformed-command', 'a client cannot time out a turn')
  eq(rejected(system(state, { ...timeout(state), matchId: 'x' }, timing.deadlineAt)).reason, 'wrong-match')
  eq(rejected(system(state, timeout(state, timing.turnSeq + 1), timing.deadlineAt)).reason, 'future-command')
  eq(rejected(system(state, timeout(state, timing.turnSeq, 2), timing.deadlineAt)).reason, 'future-command')
  const expired = accepted(system(state, timeout(state), timing.deadlineAt, counter.source))
  eq(counter.calls(), 0, 'a timeout never shuffles')
  // Етап 3В: при първото изтичане ботът поема мястото и довършва изтеклия ход в същия преход (подробно — check:domino-engine-stage3c).
  eq(expired.events.slice(0, 2), [{ type: 'turn-expired', roundNo: 1, turnSeq: timing.turnSeq, playerId: mover }, { type: 'control-changed', playerId: mover, control: 'bot', reason: 'turn-timeout' }])
  eq([expired.state.statuses[mover], expired.state.control[mover], expired.state.controlEpoch[mover]], ['active', 'bot', 1], 'the bot takes over; the player keeps the right to win')
  ok(expired.state.phase !== 'round-active' || expired.state.round.turnSeq > timing.turnSeq, 'the expired turn is finished in the same transition')
  if (expired.state.phase === 'round-active') {
    eq(expired.state.timing, { kind: 'turn', roundNo: 1, turnSeq: expired.state.round.turnSeq, startedAt: timing.deadlineAt, deadlineAt: timing.deadlineAt + 5000, botActionAt: null, resumeRequestedAt: null }, 'the next turn starts at the takeover')
  }
  const repeated = rejected(system(expired.state, timeout(state), timing.deadlineAt + 10)).reason
  eq(repeated, expired.state.phase === 'round-active' ? 'stale-command' : expired.state.phase === 'round-pause' ? 'round-pause' : 'match-finished', 'a repeated timeout has no effect')
  // Етап 3Г: закъсняло връщане (след човешкия срок на собствения ход, ботът още не е действал) е ОТЛОЖЕНО — управлението остава у бота,
  // човешки ход за този ход няма при никое по-късно време (по-ранно е невъзможно), дължимото действие на бота довършва хода веднага
  // (подробно — check:domino-engine-stage3d).
  const late = deferredResume(4, 31, { turnSeconds: 5 })
  const lateTiming = late.state.timing!
  if (lateTiming.kind !== 'turn') throw new Error('turn')
  eq([lateTiming.resumeRequestedAt, late.state.updatedAt, late.state.control[late.mover]], [late.deadline + 9, late.deadline + 9, 'bot'])
  const lateDue = getDominoNextDueAction(late.state)!
  eq([lateDue.kind, lateDue.dueAt, lateDue.playerId], ['bot-act', lateTiming.botActionAt, late.mover], 'the completion by the bot is due')
  ok(lateDue.dueAt < late.state.updatedAt, 'and already overdue: no new deadline')
  eq(createDominoMatchView(late.state, null).timing, { kind: 'bot-turn', roundNo: lateTiming.roundNo, turnSeq: lateTiming.turnSeq, playerId: late.mover, startedAt: lateTiming.startedAt, resumeBefore: lateTiming.deadlineAt, resumePending: true })
  const move = gameCommand(late.state, makeRng(1))
  for (const at of [late.deadline + 9, late.deadline + 10, late.deadline + 999_999]) eq(rejected(client(late.state, move, at)).reason, 'bot-controlled')
  throwsEngine(() => client(late.state, move, late.deadline - 1), 'invalid-input', 'the clock cannot go back to before the request')
  const finished = accepted(system(late.state, lateDue.command, late.deadline + 9))
  eq(finished.state.control[late.mover], finished.state.phase === 'finished' ? 'bot' : 'human', 'after the turn of the bot the player controls the seat')
  eq(rejected(system(finished.state, lateDue.command, late.deadline + 20)).reason, finished.state.phase === 'round-active' ? 'stale-command' : finished.state.phase === 'round-pause' ? 'round-pause' : 'match-finished', 'a repeated completion')
  // Напускането след срока е позволено: заявката за връщане се отменя, мястото се довършва от бота по същия срок.
  const left = accepted(client(late.state, leaveOf(late.state, late.mover), late.deadline + 20)).state
  eq(left.statuses[late.mover], 'leaving')
  eq(left.timing!.kind === 'turn' ? [left.timing!.resumeRequestedAt, left.timing!.botActionAt] : null, [null, lateTiming.botActionAt], 'the departure cancels the deferred resume and keeps the bot deadline')
  ok(getTestBotTurn(left) !== null, 'the bot can play the expired turn of a leaver')
  eq(getDominoNextDueAction(left)!.kind, 'bot-act', 'no human deadline for the seat of a leaver: only the bot action')
  const played = accepted(bot(left, late.deadline + 1500, makeRng(2))).state
  ok(played.timing === null || played.timing.kind !== 'turn' || played.round.turnSeq === left.round.turnSeq || played.timing.startedAt === late.deadline + 1500, 'the next turn starts when the bot acted')
  // За място на бот няма човешки timeout: доброволно напуснал и временно заместен — само действие на бота.
  const botSeat = afterDeal(start(4, 32))
  const seat = botSeat.round.currentPlayerId!
  const leaving = accepted(client(botSeat, leaveOf(botSeat, seat), botSeat.updatedAt + 1)).state
  eq(getDominoNextDueAction(leaving)!.kind, 'bot-act', 'a seat played by the bot has a bot deadline, not a human one (Stage 3G)')
  eq(rejected(system(leaving, timeout(leaving), leaving.timing!.kind === 'turn' ? leaving.timing!.deadlineAt : 0)).reason, 'not-human-turn')
  eq(rejected(system(leaving, timeout(botSeat), leaving.timing!.kind === 'turn' ? leaving.timing!.deadlineAt : 0)).reason, 'stale-command', 'a timeout scheduled before the departure')
  const replaced = replacedOnTurn(4, 37)
  eq(getDominoNextDueAction(replaced.state)!.kind, 'bot-act', 'a temporarily replaced seat has a bot deadline')
  eq(rejected(system(replaced.state, timeout(replaced.state), replaced.deadline + 60_000)).reason, 'not-human-turn', 'a temporarily replaced seat has no timeout')
  // По време на раздаване, в пауза и след края.
  const dealing = start(2, 33)
  eq(rejected(system(dealing, timeout(dealing), T0 + 999_999)).reason, 'deal-in-progress')
  const game = new Clocked(4, 34)
  game.playRound()
  eq(rejected(system(game.state, timeout(game.state), game.state.updatedAt + 1)).reason, 'round-pause')
  const two = new Clocked(2, 35)
  two.dealDone()
  two.leave('ann')
  eq(rejected(system(two.state, timeout(two.state), two.state.updatedAt + 99_999)).reason, 'match-finished')
  // Остарял timeout от предишен ход.
  const moved = accepted(client(state, gameCommand(state, makeRng(1)), timing.startedAt + 10)).state
  if (moved.phase === 'round-active') eq(rejected(system(moved, timeout(state), timing.deadlineAt + 100)).reason, 'stale-command', 'the timeout of an earlier turn')
})

// ── [8] Пауза ───────────────────────────────────────────────────────────────

check('[8] пауза: начало и край; преждевременно стартиране без разбъркване и без раздаване; точно в края; повторено; напускането не я рестартира', () => {
  for (const roundPauseMs of [1, 5000, 60_000]) {
    const game = new Clocked(4, 40, { roundPauseMs })
    game.playRound()
    const pause = game.state
    eq(pause.phase, 'round-pause')
    eq(pause.timing, { kind: 'pause', roundNo: 1, startedAt: pause.updatedAt, endsAt: pause.updatedAt + roundPauseMs })
    const command = createDominoStartNextRoundCommand(pause)!
    const before = canon(pause)
    const due = getDominoNextDueAction(pause)!
    eq([due.kind, due.dueAt, canon(due.command)], ['start-next-round', pause.updatedAt + roundPauseMs, canon(command)])
    for (const at of [pause.updatedAt, pause.updatedAt + roundPauseMs - 1]) {
      const counter = countingRandom(at)
      eq(rejected(system(pause, command, at, counter.source)).reason, 'too-early')
      eq(counter.calls(), 0, 'a premature start consumes no randomness')
    }
    eq(canon(pause), before, 'no new deal')
    const counter = countingRandom(9)
    const started = accepted(system(pause, command, pause.updatedAt + roundPauseMs, counter.source))
    ok(counter.calls() > 0, 'the start shuffles')
    eq(started.state.timing, { kind: 'deal', roundNo: 2, startedAt: pause.updatedAt + roundPauseMs, endsAt: pause.updatedAt + roundPauseMs + 1000 })
    eq(rejected(system(started.state, command, pause.updatedAt + roundPauseMs + 1)).reason, 'stale-command', 'a repeated start')
    eq(rejected(client(pause, command, pause.updatedAt + roundPauseMs, 'ann')).reason, 'malformed-command', 'not from a client')
    // Напускане в паузата: не рестартира паузата.
    const left = accepted(client(pause, leaveOf(pause, 'cid'), pause.updatedAt, 'cid')).state
    eq(left.timing, pause.timing, 'the pause keeps its end')
    eq(left.updatedAt, pause.updatedAt)
    eq(rejected(system(left, command, pause.updatedAt + roundPauseMs - 1)).reason, 'too-early')
    eq(accepted(system(left, command, pause.updatedAt + roundPauseMs)).state.round.playerOrder.includes('cid'), false)
  }
})

// ── [9] Напускане и последен останал ────────────────────────────────────────

check('[9] напускане по време на раздаване, при изтекъл срок и в пауза; победа на последния останал без активен срок', () => {
  // Четирима: напускане по време на раздаването — раздаването продължава; първият ход може да е на бота.
  for (let seed = 1; seed <= 8; seed += 1) {
    const dealing = start(4, 50 + seed)
    const starter = dealing.round.currentPlayerId!
    const left = accepted(client(dealing, leaveOf(dealing, starter), T0 + 300, starter)).state
    eq(left.timing, dealing.timing, 'the deal goes on')
    eq(left.statuses[starter], 'leaving')
    eq(getTestBotTurn(left), null, 'no bot during the deal')
    eq(rejected(system(left, dealEnd(left), T0 + 999)).reason, 'too-early')
    const ready = accepted(system(left, dealEnd(left), T0 + 1000)).state
    eq(getTestBotTurn(ready)!.playerId, starter, 'after the deal the bot plays the first turn of the leaver')
    eq(getDominoNextDueAction(ready)!.kind, 'bot-act', 'no human timeout for the bot seat: only the bot action')
  }
  // Двама: напускане по време на раздаването → незабавна победа, без активен срок.
  const two = start(2, 60)
  const won = accepted(client(two, leaveOf(two, 'bob'), T0 + 10, 'bob')).state
  eq([won.phase, won.result, won.timing], ['finished', { winnerId: 'ann', reason: 'last-remaining', winnerControlledByBot: false }, null])
  eq(getDominoNextDueAction(won), null)
  // При изтекъл срок: преди timeout и след него (Етап 3В — мястото е поето от бота; Етап 3Г — и при отложено връщане).
  const late = afterDeal(start(2, 61))
  const deadline = late.timing!.kind === 'turn' ? late.timing!.deadlineAt : 0
  const mover = late.round.currentPlayerId!
  const other = idsFor(2).find((id) => id !== mover)!
  eq(accepted(client(late, leaveOf(late, mover), deadline + 5)).state.result, { winnerId: other, reason: 'last-remaining', winnerControlledByBot: false })
  const recorded = accepted(system(late, timeout(late), deadline)).state
  if (recorded.phase !== 'finished') {
    eq(accepted(client(recorded, leaveOf(recorded, other), deadline + 1)).state.result, { winnerId: mover, reason: 'last-remaining', winnerControlledByBot: true }, 'the player who timed out (now played by the bot) still wins when the other one leaves')
  }
  const lateResumed = deferredResume(2, 63)
  const opponent = idsFor(2).find((id) => id !== lateResumed.mover)!
  const lastOne = accepted(client(lateResumed.state, leaveOf(lateResumed.state, opponent), lateResumed.state.updatedAt + 1)).state
  eq(lastOne.result, { winnerId: lateResumed.mover, reason: 'last-remaining', winnerControlledByBot: true }, 'with a deferred resume too')
  eq([lastOne.control[lateResumed.mover], lastOne.timing], ['bot', null], 'the control at the end stays the one at finalization')
  // В паузата: последният останал.
  const pauseGame = new Clocked(2, 62)
  pauseGame.playRound()
  const final = accepted(client(pauseGame.state, leaveOf(pauseGame.state, 'ann'), pauseGame.state.updatedAt + 1, 'ann')).state
  eq([final.phase, final.timing], ['finished', null])
  eq(getDominoNextDueAction(final), null, 'no active deadline after the end')
  for (const command of [createDominoStartNextRoundCommand(pauseGame.state), timeout(final), dealEnd(final)]) eq(rejected(system(final, command, final.updatedAt + 10)).reason, 'match-finished')
})

// ── [10] Остарели и чужди системни команди ──────────────────────────────────

check('[10] остарели системни команди и команди от друг мач (еднакви мачове): без промяна, разбъркване и раздаване', () => {
  const twins = (seed: number): [Clocked, Clocked] => [new Clocked(4, seed, { matchId: 'A' }), new Clocked(4, seed, { matchId: 'B' })]
  const same = (a: DominoMatchState, b: DominoMatchState): boolean => canon({ ...a, matchId: '' }) === canon({ ...b, matchId: '' })
  const [a, b] = twins(70)
  ok(same(a.state, b.state), 'identical matches except for matchId')
  eq(rejected(system(b.state, dealEnd(a.state), T0 + 1000)).reason, 'wrong-match', 'deal-end of A on B')
  a.dealDone(); b.dealDone()
  const deadline = a.state.timing!.kind === 'turn' ? a.state.timing!.deadlineAt : 0
  eq(rejected(system(b.state, timeout(a.state), deadline)).reason, 'wrong-match', 'turn-timeout of A on B')
  a.playRound(); b.playRound()
  ok(same(a.state, b.state), 'still identical')
  const counter = countingRandom(1)
  const before = canon(b.state)
  eq(rejected(system(b.state, createDominoStartNextRoundCommand(a.state), b.state.updatedAt + 10_000, counter.source)).reason, 'wrong-match', 'start of A on B')
  eq(counter.calls(), 0)
  eq(canon(b.state), before)
  // Остарели: команди на минали рундове и ходове.
  const oldStart = createDominoStartNextRoundCommand(a.state)!
  a.nextRound()
  eq(rejected(system(a.state, oldStart, a.state.updatedAt + 10_000)).reason, 'stale-command')
  a.dealDone()
  eq(rejected(system(a.state, dealEnd(a.state, 1), a.state.updatedAt + 10_000)).reason, 'stale-command')
  eq(rejected(system(a.state, timeout(a.state, 1, 1), a.state.updatedAt + 60_000)).reason, 'stale-command', 'a timeout of the previous round')
})

// ── [11] Следващото системно действие ───────────────────────────────────────

/** Независим оракул за следващото системно действие (собствени формули за сроковете). */
function oracleDue(state: DominoMatchState): { kind: string; dueAt: number; roundNo: number; turnSeq: number | null; playerId: string | null } | null {
  if (state.phase === 'finished') return null
  const timing = state.timing as { kind: string; startedAt: number; botActionAt?: number | null }
  if (state.phase === 'round-pause') return { kind: 'start-next-round', dueAt: timing.startedAt + state.config.roundPauseMs, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: null }
  if (timing.kind === 'deal') return { kind: 'deal-end', dueAt: timing.startedAt + state.config.dealMs, roundNo: state.round.roundNo, turnSeq: null, playerId: null }
  const player = state.round.currentPlayerId!
  // Етап 3Г: място под бот (заместен или напуснал) — действие на бота по записания му срок; под човек — човешкият timeout.
  if (state.statuses[player] !== 'active' || state.control[player] !== 'human') return { kind: 'bot-act', dueAt: timing.botActionAt!, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: player }
  return { kind: 'turn-timeout', dueAt: timing.startedAt + oracleWindowMs(state), roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: player }
}

/** Независим оракул за дължината на срока на хода: задължително теглене — 30 s общо; иначе времето за ход на масата. */
const ORACLE_DRAW_MS = 30_000
function oracleWindowMs(state: DominoMatchState): number {
  return computeDominoTurnOptions(state.round).kind === 'draw' ? ORACLE_DRAW_MS : state.config.turnSeconds * 1000
}

check('[11] следващото системно действие: идентичност (мач, рунд, turnSeq, вид, срок), независим оракул; тегленето не обезсилва срока; командата важи точно от срока', () => {
  let compared = 0
  for (let seed = 1; seed <= 12; seed += 1) {
    const game = new Clocked(seed % 2 === 0 ? 4 : 2, 200 + seed, { turnSeconds: DOMINO_TURN_SECONDS_OPTIONS[seed % 5]! })
    if (seed % 3 === 0) game.leave('bob')
    for (let guard = 0; guard < 3000 && game.state.phase !== 'finished' && game.state.roundNo <= 3; guard += 1) {
      const state = game.state
      const due = getDominoNextDueAction(state)
      const expected = oracleDue(state)
      eq(due === null ? null : { kind: due.kind, dueAt: due.dueAt, roundNo: due.roundNo, turnSeq: due.turnSeq, playerId: due.playerId }, expected, 'the due action matches the oracle')
      if (due !== null) {
        eq(due.matchId, state.matchId)
        eq(due.command.matchId, state.matchId)
        // Командата е отказана преди срока и (без промяна на времето в данните) е валидна от срока.
        eq(rejected(system(state, due.command, Math.max(state.updatedAt, due.dueAt - 1))).reason, due.dueAt - 1 >= state.updatedAt ? 'too-early' : rejected(system(state, due.command, state.updatedAt)).reason)
        if (due.kind !== 'turn-timeout') {
          // Срокът на бота на напуснал може да е преди последния преход (напускане в собствения ход) — тогава дължимото е веднага.
          const at = Math.max(due.dueAt, state.updatedAt)
          const done = accepted(system(state, due.command, at, seeded(seed)))
          ok(done.state.updatedAt === at, 'the transition happens at the due time')
        } else {
          // Етап 3В: ботът поема и довършва хода в същия преход — следва нов ход, пауза или край.
          const taken = accepted(system(state, due.command, due.dueAt)).state
          ok(taken.updatedAt === due.dueAt && (taken.phase !== 'round-active' || (taken.timing!.kind === 'turn' && taken.round.turnSeq > state.round.turnSeq)), 'the timeout finishes the turn at the due time')
        }
      }
      compared += 1
      // Ход: тегленето в същия ход при още задължително теглене не мени следващото действие; допустима плочка го насрочва от момента на тегленето (пълно време).
      if (state.phase === 'round-active' && state.timing!.kind === 'turn') {
        const before = getDominoNextDueAction(state)
        game.play(5)
        if (game.state.phase === 'round-active' && game.state.round.turnSeq === state.round.turnSeq) {
          const stillDrawing = computeDominoTurnOptions(game.state.round).kind === 'draw'
          if (stillDrawing || computeDominoTurnOptions(state.round).kind !== 'draw') eq(getDominoNextDueAction(game.state), before, 'a draw does not change the deadline while the draw continues')
          else {
            const after = getDominoNextDueAction(game.state)!
            eq([after.kind, after.turnSeq, after.playerId, after.dueAt], [before!.kind, before!.turnSeq, before!.playerId, game.state.updatedAt + state.config.turnSeconds * 1000], 'a playable drawn tile starts the full placement time')
          }
        }
      } else if (state.phase === 'round-active') game.dealDone()
      else game.nextRound()
    }
  }
  ok(compared > 300, `${compared} states compared with the oracle`)
})

// ── [12] JSON ───────────────────────────────────────────────────────────────

check('[12] JSON: сроковете запазват точните си стойности; продължаването от възстановено състояние е същото', () => {
  const samples: DominoMatchState[] = []
  const g = new Clocked(4, 300, { turnSeconds: 20, dealMs: 777, roundPauseMs: 4321 })
  samples.push(g.state)
  g.dealDone(); samples.push(g.state)
  g.play(123); g.play(456); samples.push(g.state)
  const expiredState = accepted(system(g.state, timeout(g.state), g.state.timing!.kind === 'turn' ? g.state.timing!.deadlineAt + 9 : 0)).state
  samples.push(expiredState) // Етап 3В: след поемане от бота
  samples.push(deferredResume(4, 301, { turnSeconds: 20, dealMs: 777, roundPauseMs: 4321 }).state) // Етап 3Г: отложено връщане
  g.playRound(); samples.push(g.state)
  g.leave('dan', 17); samples.push(g.state)
  g.nextRound(); samples.push(g.state)
  for (const state of samples) {
    const restored = json(state)
    eq(canon(restored), canon(state))
    eq(restored.timing, state.timing, 'exact deadlines')
    eq(restored.updatedAt, state.updatedAt)
    eq(findDominoMatchViolations(restored), [])
    eq(canon(getDominoNextDueAction(restored)), canon(getDominoNextDueAction(state)))
    // Продължаване: същото действие в същия момент дава същия резултат.
    const due = getDominoNextDueAction(state)
    const at = due === null ? state.updatedAt + 1 : Math.max(due.dueAt, state.updatedAt) // при отложено връщане срокът на бота вече е минал
    const command = due !== null ? due.command : state.phase === 'round-active' && state.timing!.kind === 'turn' && getTestBotTurn(state) === null ? gameCommand(state, makeRng(1)) : null
    if (command === null) continue
    const run = (s: DominoMatchState): string => canon(due !== null ? system(s, command, at, seeded(5)) : client(s, command, at))
    eq(run(restored), run(state), 'the same continuation from the restored state')
  }
})

// ── [13] Повредени времеви състояния ────────────────────────────────────────

function* mutations(state: Obj): Generator<{ path: string; mutated: Obj }> {
  const paths: Array<Array<string | number>> = []
  const walk = (value: unknown, path: Array<string | number>): void => {
    paths.push(path)
    if (Array.isArray(value)) value.forEach((inner, index) => walk(inner, [...path, index]))
    else if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) walk((value as Obj)[key], [...path, key])
  }
  walk(state, [])
  const get = (root: unknown, path: Array<string | number>): unknown => path.reduce<unknown>((cursor, key) => (cursor as Obj)[key as string], root)
  for (const path of paths) {
    if (path.length === 0 || (path[0] !== 'timing' && path[0] !== 'updatedAt' && path[0] !== 'config' && path[0] !== 'phase')) continue
    const parentPath = path.slice(0, -1)
    const key = path[path.length - 1]!
    const original = get(state, path)
    const variants: unknown[] = []
    if (typeof original === 'number') variants.push(original + 1, original - 1, original + 1000, original - 1000, 0, -1, 2 ** 53, original + 0.5, String(original), null)
    else if (typeof original === 'string') variants.push('', 'deal', 'turn', 'pause', 'round-active', 'round-pause', 'finished', 'x', 5, null)
    else if (original === null) variants.push(0, 'x', {}, [], T0, T0 + 999_999_999)
    else if (Array.isArray(original)) variants.push(null, 'x', {}, [])
    else if (typeof original === 'object') variants.push(null, 'x', [], {}, { ...(original as Obj), __extra: 1 })
    for (const variant of variants) {
      if (JSON.stringify(variant) === JSON.stringify(original)) continue
      const mutated = JSON.parse(JSON.stringify(state)) as Obj
      ;(get(mutated, parentPath) as Obj)[key as string] = variant
      yield { path: `${path.join('.')} -> ${JSON.stringify(variant)?.slice(0, 30)}`, mutated }
    }
    if (!Array.isArray(get(state, parentPath))) {
      const mutated = JSON.parse(JSON.stringify(state)) as Obj
      delete (get(mutated, parentPath) as Obj)[key as string]
      yield { path: `${path.join('.')} -> <deleted>`, mutated }
    }
  }
}

check('[13] повредени времеви състояния: целеви повреди с точния код; матрица от единични промени по времето, конфигурацията и фазата', () => {
  const g = new Clocked(4, 400, { turnSeconds: 10 })
  const deal = g.state
  g.dealDone()
  const turn = g.state
  g.play(50)
  const turn2 = g.state
  // Етап 3Г: отложено връщане на собствения ход (място под бот със записана заявка).
  const expired = deferredResume(4, 400, { turnSeconds: 10 }, 3).state
  g.playRound()
  const pause = g.state
  const done = new Clocked(2, 401)
  done.leave('ann')
  const finished = done.state
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => { const copy = json(state) as Loose; edit(copy); return copy }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }
  expectCode(mutate(turn, (s) => { s.timing!.deadlineAt += 1 }), 'match-timing', 'a deadline that is not start + turnSeconds')
  expectCode(mutate(turn, (s) => { s.timing.startedAt = s.updatedAt + 1; s.timing!.deadlineAt = s.timing.startedAt + 10_000 }), 'match-timing', 'a turn that starts after the last transition')
  expectCode(mutate(turn, (s) => { s.timing.turnSeq += 1 }), 'match-timing', 'the deadline of another turn')
  expectCode(mutate(turn, (s) => { s.timing.roundNo = 2 }), 'match-timing', 'the deadline of another round')
  expectCode(mutate(turn2, (s) => { s.timing = { kind: 'deal', roundNo: 1, startedAt: T0, endsAt: T0 + 1000 } }), 'match-timing', 'a deal while tiles are on the table')
  expectCode(mutate(turn, (s) => { s.timing = null }), 'match-timing', 'an active round without a deadline')
  expectCode(mutate(turn, (s) => { s.timing.kind = 'pause' }), 'match-timing', 'a pause timing in an active round')
  expectCode(mutate(turn, (s) => { s.timing.extra = 1 }), 'match-timing', 'an extra timing field')
  expectCode(mutate(expired, (s) => { s.timing.resumeRequestedAt = s.timing!.deadlineAt - 1 }), 'match-timing', 'a deferred resume before the deadline')
  expectCode(mutate(expired, (s) => { s.timing.resumeRequestedAt = s.updatedAt + 1 }), 'match-timing', 'a deferred resume after the last transition')
  expectCode(mutate(expired, (s) => { s.timing.botActionAt = null }), 'match-timing', 'a bot seat without a bot deadline')
  expectCode(mutate(expired, (s) => { s.timing.botActionAt += 1 }), 'match-timing', 'a bot deadline that is not start + the derived delay')
  expectCode(mutate(turn, (s) => { s.timing.botActionAt = s.timing.startedAt + 1500 }), 'match-timing', 'a bot deadline for a human seat')
  expectCode(mutate(turn, (s) => { s.timing.resumeRequestedAt = s.timing.deadlineAt }), 'match-timing', 'a deferred resume for a human seat')
  expectCode(mutate(deal, (s) => { s.timing.endsAt += 1 }), 'match-timing', 'a deal end that is not start + dealMs')
  expectCode(mutate(deal, (s) => { s.timing.kind = 'turn' }), 'match-timing', 'a deal turned into a turn without its fields')
  expectCode(mutate(pause, (s) => { s.timing.endsAt -= 1 }), 'match-timing', 'a pause end that is not start + roundPauseMs')
  expectCode(mutate(pause, (s) => { s.timing = { kind: 'deal', roundNo: s.round.roundNo, startedAt: s.timing.startedAt, endsAt: s.timing.startedAt + 1000 } }), 'match-timing', 'a deal timing in a pause')
  expectCode(mutate(finished, (s) => { s.timing = { kind: 'pause', roundNo: 1, startedAt: T0, endsAt: T0 + 5000 } }), 'match-timing', 'a deadline after the end')
  for (const bad of [-1, 1.5, '5', null, DOMINO_MAX_TIME_MS + 1]) expectCode(mutate(turn, (s) => { s.updatedAt = bad }), 'match-timing', `updatedAt ${String(bad)}`)
  for (const bad of [0, 7, 15.5, '15', null]) expectCode(mutate(turn, (s) => { s.config.turnSeconds = bad }), 'match-config', `config.turnSeconds ${String(bad)}`)
  for (const bad of [0, 30_001, 1.5, null]) expectCode(mutate(turn, (s) => { s.config.dealMs = bad }), 'match-config', `config.dealMs ${String(bad)}`)
  expectCode(mutate(turn, (s) => { delete s.timing }), 'match-structure', 'a missing timing field')
  expectCode(mutate(turn, (s) => { delete s.config.dealMs }), 'match-config', 'a missing dealMs')
  // Всички входове отказват повредено време.
  const corrupt = mutate(turn, (s) => { s.timing!.deadlineAt += 1 }) as DominoMatchState
  throwsEngine(() => getDominoNextDueAction(corrupt), 'invariant-violation', 'due action of a corrupt state')
  throwsEngine(() => client(corrupt, gameCommand(turn, makeRng(1)), turn.updatedAt + 1), 'invariant-violation', 'client entry on a corrupt state')
  throwsEngine(() => system(corrupt, timeout(turn), turn.updatedAt + 1), 'invariant-violation', 'system entry on a corrupt state')
  // Матрица: всяка промяна на времето, конфигурацията или фазата се хваща, освен неизвеждаемите.
  const allowed = [/^updatedAt -> /, /^config\.targetScore -> /, /^config\.dealMs -> /, /^config\.roundPauseMs -> /]
  let total = 0
  let caught = 0
  const unknown: string[] = []
  for (const [name, state] of [['deal', deal], ['turn', turn], ['turn2', turn2], ['expired', expired], ['pause', pause], ['finished', finished]] as const) {
    eq(findDominoMatchViolations(state), [], `${name}: valid`)
    for (const { path, mutated } of mutations(json(state) as unknown as Obj)) {
      total += 1
      if (findDominoMatchViolations(mutated).length > 0) { caught += 1; continue }
      // Продължителност, която не участва в активния срок, и времето на последния преход (само долна граница) не се извеждат.
      const binding = (name === 'deal' && path.startsWith('config.dealMs')) || (name === 'pause' && path.startsWith('config.roundPauseMs'))
      // Заявката за отложено връщане (Етап 3Г): точният момент се знае само в границите [deadlineAt, updatedAt], а самата заявка не се извежда
      // от останалото състояние (както и управлението) — без нея състоянието е валидно място под бот. Сроковете не зависят от нея.
      const resumeRecord = name === 'expired' && /^timing\.resumeRequestedAt -> /.test(path)
      if (resumeRecord) {
        const mutatedTiming = (mutated as { timing: { deadlineAt: number; botActionAt: number } }).timing
        const originalTiming = (state as { timing: { botActionAt: number } }).timing
        ok((mutated as { updatedAt: number }).updatedAt >= mutatedTiming.deadlineAt && mutatedTiming.botActionAt === originalTiming.botActionAt, 'an erased or moved request keeps the same bot deadline')
        continue
      }
      if (binding || !allowed.some((pattern) => pattern.test(path))) unknown.push(`${name}: ${path}`)
    }
  }
  if (unknown.length > 0) throw new Error(`${unknown.length} mutations passed: ${unknown.slice(0, 20).join(' | ')}`)
  ok(caught / total > 0.85, `${caught} of ${total} single mutations were caught`)
  console.log(`        мутации на времето, конфигурацията и фазата: ${total}, хванати ${caught}`)
})

// ── [14] Защитени изгледи ───────────────────────────────────────────────────

check('[14] защитени изгледи: публичните срокове във всяка фаза; еднакви за всички зрители; клиентът не подава време', () => {
  const g = new Clocked(4, 500, { turnSeconds: 5, dealMs: 1500 })
  const views: Array<[string, DominoMatchState]> = [['deal', g.state]]
  g.dealDone(); views.push(['turn', g.state])
  views.push(['expired', deferredResume(4, 500, { turnSeconds: 5, dealMs: 1500 }).state]) // Етап 3Г: отложено връщане (ход на бота)
  views.push(['takeover', accepted(system(g.state, timeout(g.state), g.state.timing!.kind === 'turn' ? g.state.timing!.deadlineAt : 0)).state])
  g.playRound(); views.push(['pause', g.state])
  g.leave('ann'); g.leave('bob'); g.leave('cid'); views.push(['finished', g.state])
  for (const [name, state] of views) {
    const reference = createDominoMatchView(state, null)
    const timing = state.timing
    if (timing === null) eq(reference.timing, null, `${name}: no deadline after the end`)
    else if (timing.kind === 'turn' && timing.botActionAt === null) eq(reference.timing, { kind: 'human-turn', roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId: state.round.currentPlayerId!, startedAt: timing.startedAt, deadlineAt: timing.deadlineAt })
    else if (timing.kind === 'turn') {
      // Етап 3Г: ход на бота — без човешкия срок като срок на бота; само до кога заместеният може да се върне веднага.
      const player = state.round.currentPlayerId!
      eq(reference.timing, { kind: 'bot-turn', roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId: player, startedAt: timing.startedAt, resumeBefore: state.statuses[player] === 'active' ? timing.deadlineAt : null, resumePending: timing.resumeRequestedAt !== null })
    } else eq(reference.timing, { kind: timing.kind, roundNo: timing.roundNo, startedAt: timing.startedAt, endsAt: timing.endsAt })
    eq(reference.turnSeconds, 5)
    for (const viewer of [...state.playerOrder, 'stranger']) eq(canon(createDominoMatchView(state, viewer).timing), canon(reference.timing), `${name}: the same deadlines for ${viewer}`)
    const text = JSON.stringify(reference)
    ok(!['updatedAt', 'expiredAt', 'botActionAt', 'resumeRequestedAt', 'botSeed', state.botSeed].some((field) => text.includes(field)), `${name}: no internal time fields and no seed`)
  }
  // Клиентски времена не се приемат и не влияят: командата с време е неправилна форма; решението е по довереното now.
  const s = views[1]![1]
  const move = gameCommand(s, makeRng(1))
  for (const extra of [{ now: T0 }, { sentAt: T0 }, { clientTime: 1 }, { deadlineAt: T0 + 10 ** 9 }]) eq(rejected(client(s, { ...move, ...extra }, s.updatedAt + 1)).reason, 'malformed-command')
  const deadline = s.timing!.kind === 'turn' ? s.timing!.deadlineAt : 0
  eq(rejected(client(s, move, deadline)).reason, 'turn-expired', 'only the trusted server time decides')
  // Събитията на времето са публични и се проектират еднакво за всички.
  const ended = accepted(system(views[0]![1], dealEnd(views[0]![1]), T0 + 1500))
  for (const viewer of [...idsFor(4), null]) eq(projectDominoMatchEvents(ended.events, viewer, ended.state), ended.events, 'deal-ended is public')
  // Етап 3В: timeout-ът носи и действията на бота (събития на рунда с проекция по получател); тук — публичните събития на времето и управлението.
  const takeover = accepted(system(s, timeout(s), deadline))
  const expiredEvents = takeover.events.filter((event) => event.type === 'turn-expired' || event.type === 'control-changed')
  eq(expiredEvents.map((event) => event.type), ['turn-expired', 'control-changed'])
  for (const viewer of [...idsFor(4), null]) eq(projectDominoMatchEvents(expiredEvents, viewer, takeover.state), expiredEvents, 'turn-expired is public')
  ok(JSON.stringify(expiredEvents).length > 2, 'serialisable')
})

// ── [15] Симулации ──────────────────────────────────────────────────────────

type SimStats = { transitions: number; timeouts: number; lateRejected: number; tooEarly: number; deals: number; pauses: number; lastMillisecond: number; resumes: number; lateResumes: number; botActs: number; maxBytes: number; endedBy: string }

/** Независим оракул за закъснението на бота (Етап 3Г): собствено SHA-256 по документираната формула. */
function oracleBotDelay(seed: string, roundNo: number, turnSeq: number, playerId: string): number {
  const digest = createHash('sha256').update(JSON.stringify(['domino-bot-delay', seed, roundNo, turnSeq, playerId])).digest()
  return 1000 + (digest.readUIntBE(0, 6) % 1001)
}

function simulate(n: 2 | 4, seed: number): SimStats {
  const rng = makeRng(seed * 7 + n)
  const random = seeded(seed)
  const turnSeconds = DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!
  const dealMs = 200 + Math.floor(rng() * 1500)
  const roundPauseMs = 1000 + Math.floor(rng() * 6000)
  let state = startDominoMatch({ matchId: `sim-${n}-${seed}`, playerIds: idsFor(n), random, now: T0 + seed, turnSeconds, dealMs, roundPauseMs, targetScore: n === 2 ? 50 : 100 })
  let now = state.updatedAt
  const stat: SimStats = { transitions: 0, timeouts: 0, lateRejected: 0, tooEarly: 0, deals: 0, pauses: 0, lastMillisecond: 0, resumes: 0, lateResumes: 0, botActs: 0, maxBytes: bytesOf(state), endedBy: '' }
  // Независим модел на сроковете (Етап 3Г: и срокът на бота — от собствен оракул за закъснението).
  let model: { kind: string; startedAt: number; turnSeq?: number; botActionAt?: number | null; resumeRequestedAt?: number | null; draw?: boolean } = { kind: 'deal', startedAt: now }
  const botAt = (base: number): number => base + oracleBotDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, state.round.currentPlayerId!)
  const newTurn = (at: number): typeof model => ({ kind: 'turn', startedAt: at, turnSeq: state.round.turnSeq, botActionAt: state.control[state.round.currentPlayerId!] === 'bot' ? botAt(at) : null, resumeRequestedAt: null, draw: computeDominoTurnOptions(state.round).kind === 'draw' })
  const fail = (message: string): never => { throw new Error(`n=${n} seed=${seed}: ${message}`) }
  const take = (result: DominoMatchCommandResult, at: number, label: string): void => {
    if (result.status !== 'accepted') fail(`${label} rejected: ${result.reason}`)
    const previous = state
    state = (result as { state: DominoMatchState }).state
    now = at
    stat.transitions += 1
    if (state.updatedAt !== at) fail('updatedAt must be the time of the transition')
    if (findDominoMatchViolations(json(state)).length > 0) fail(`invariants: ${canon(findDominoMatchViolations(json(state)))}`)
    if (canon(state.config) !== canon(previous.config)) fail('the configuration changed')
    // Модел: нов ход → нов срок от момента на прехода; стъпка в същия ход → същият срок.
    if (state.phase === 'finished') model = { kind: 'none', startedAt: at }
    else if (state.phase === 'round-pause') { if (previous.phase !== 'round-pause') model = { kind: 'pause', startedAt: at } }
    else if (previous.phase === 'round-pause') model = { kind: 'deal', startedAt: at }
    else if (label === 'deal-end') model = newTurn(at)
    // Етап 3Г: timeout и действие на бота довършват хода (нов ход — по общото правило); връщане навреме в собствения ход отменя срока на бота;
    // закъсняло връщане записва заявката; напускане на човек в собствения ход насрочва бота от момента; напускане на заместен отменя заявката.
    else if (model.kind === 'turn' && state.round.turnSeq !== model.turnSeq) model = newTurn(at)
    else if (label === 'resume') model = { ...model, botActionAt: null }
    else if (label === 'late-resume') model = { ...model, resumeRequestedAt: at }
    else if (label === 'leave') model = previous.control[previous.round.currentPlayerId!] === 'human' ? { ...model, botActionAt: botAt(at) } : { ...model, resumeRequestedAt: null }
    // Срокът за теглене тече ОБЩО (не се рестартира с плочка); допустима изтеглена плочка → пълно време за поставяне от момента на тегленето (същият ход).
    if (model.kind === 'turn' && model.draw === true && state.phase === 'round-active' && model.turnSeq === state.round.turnSeq && computeDominoTurnOptions(state.round).kind !== 'draw') model = { ...model, startedAt: at, draw: false }
    const timing = state.timing
    const expected = model.kind === 'none' ? null
      : model.kind === 'deal' ? { kind: 'deal', roundNo: state.round.roundNo, startedAt: model.startedAt, endsAt: model.startedAt + dealMs }
        : model.kind === 'pause' ? { kind: 'pause', roundNo: state.round.roundNo, startedAt: model.startedAt, endsAt: model.startedAt + roundPauseMs }
          : { kind: 'turn', roundNo: state.round.roundNo, turnSeq: model.turnSeq, startedAt: model.startedAt, deadlineAt: model.startedAt + (model.draw === true ? ORACLE_DRAW_MS : turnSeconds * 1000), botActionAt: model.botActionAt ?? null, resumeRequestedAt: model.resumeRequestedAt ?? null }
    if (canon(timing) !== canon(expected)) fail(`timing ${canon(timing)} differs from the model ${canon(expected)} after ${label}`)
    if (canon(getDominoNextDueAction(state) && { kind: getDominoNextDueAction(state)!.kind, dueAt: getDominoNextDueAction(state)!.dueAt }) !== canon(oracleDue(state) && { kind: oracleDue(state)!.kind, dueAt: oracleDue(state)!.dueAt })) fail('due action differs from the oracle')
    stat.maxBytes = Math.max(stat.maxBytes, bytesOf(state))
  }
  for (let guard = 0; guard < 100_000 && state.phase !== 'finished'; guard += 1) {
    const due = getDominoNextDueAction(state)
    const timing = state.timing!
    if (timing.kind === 'deal' || timing.kind === 'pause') {
      // Понякога runtime опитва преди срока: отказ без разбъркване.
      if (rng() < 0.2 && due!.dueAt - 1 >= now) {
        const counter = countingRandom(seed)
        const early = system(state, due!.command, due!.dueAt - 1, counter.source)
        if (early.status !== 'rejected' || early.reason !== 'too-early' || counter.calls() !== 0) fail('a premature system command must be refused without shuffling')
        stat.tooEarly += 1
      }
      // Играч се опитва да играе по време на раздаването.
      if (timing.kind === 'deal' && rng() < 0.2) {
        const attempt = client(state, gameCommand(state, rng), now, state.round.currentPlayerId!)
        if (attempt.status !== 'rejected' || (attempt.reason !== 'deal-in-progress' && attempt.reason !== 'player-left' && attempt.reason !== 'bot-controlled')) fail('no play during the deal')
      }
      const at = due!.dueAt + Math.floor(rng() * 400) // таймерът може да закъснее
      if (timing.kind === 'deal') stat.deals += 1
      else stat.pauses += 1
      take(system(state, due!.command, at, random), at, timing.kind === 'deal' ? 'deal-end' : 'start')
      continue
    }
    // Ход.
    const mover = state.round.currentPlayerId!
    // Закъснели ходове само в половината мачове — другата половина стига до целта.
    const lateAllowed = seed % 2 === 1
    if (getTestBotTurn(state) !== null) {
      // Място под бот (Етап 3Г): временно заместеният понякога се връща (навреме — срокът на бота се отменя; закъснял — заявката се записва)
      // или напуска; иначе — дължимото действие на бота (понякога и преждевременен опит). Напусналият — винаги ботът.
      const roll = rng()
      const pending = timing.resumeRequestedAt !== null
      const botActionAt = timing.botActionAt!
      if (state.statuses[mover] === 'active' && !pending && roll < 0.5 && Math.min(timing.deadlineAt, botActionAt) > now + 1) {
        const at = now + 1 + Math.floor(rng() * (Math.min(timing.deadlineAt, botActionAt) - now - 1))
        take(client(state, resumeOf(state, mover), at, mover), at, 'resume')
        stat.resumes += 1
        continue
      }
      if (state.statuses[mover] === 'active' && !pending && roll < 0.6 && lateAllowed) {
        const at = Math.max(now, timing.deadlineAt) + Math.floor(rng() * 3000)
        take(client(state, resumeOf(state, mover), at, mover), at, 'late-resume')
        stat.lateResumes += 1
        continue
      }
      if (state.statuses[mover] === 'active' && roll < 0.63) {
        const at = now + 1 + Math.floor(rng() * 2000)
        take(client(state, leaveOf(state, mover), at, mover), at, 'leave')
        continue
      }
      if (due!.kind !== 'bot-act' || due!.dueAt !== botActionAt) fail('the due action of a bot seat is its bot action')
      if (botActionAt - 1 >= now && rng() < 0.2) {
        const early = system(state, due!.command, botActionAt - 1)
        if (early.status !== 'rejected' || early.reason !== 'too-early') fail('a premature bot action must be refused')
        stat.tooEarly += 1
      }
      const at = Math.max(now, botActionAt) + (rng() < 0.5 ? 0 : Math.floor(rng() * 300))
      take(system(state, due!.command, at), at, 'bot-act')
      stat.botActs += 1
      const after = state as DominoMatchState
      if (pending && after.phase !== 'finished' && after.control[mover] !== 'human') fail('after the turn of the bot the deferred resume gives the control back')
      if (pending && after.phase === 'finished' && after.control[mover] !== 'bot') fail('at the end the control stays the one at finalization')
      continue
    }
    const roll = rng()
    const think = roll < 0.85 || (!lateAllowed && roll >= 0.93) ? 1 + Math.floor(rng() * (turnSeconds * 1000 - 2)) : roll < 0.93 ? timing.deadlineAt - 1 - timing.startedAt : turnSeconds * 1000 + Math.floor(rng() * 5000)
    const at = Math.max(now, timing.startedAt + think)
    if (at >= timing.deadlineAt) {
      const late = client(state, gameCommand(state, rng), at)
      if (late.status !== 'rejected' || late.reason !== 'turn-expired') fail('a late human command must be refused')
      stat.lateRejected += 1
      take(system(state, timeout(state), Math.max(at, timing.deadlineAt)), Math.max(at, timing.deadlineAt), 'timeout')
      stat.timeouts += 1
      continue
    }
    if (at === timing.deadlineAt - 1) stat.lastMillisecond += 1
    take(client(state, gameCommand(state, rng), at), at, 'move')
  }
  if (state.phase !== 'finished') fail('the match did not finish')
  stat.endedBy = state.result!.reason
  if (getDominoNextDueAction(state) !== null || state.timing !== null) fail('an active deadline after the end')
  return stat
}

check('[15] симулации: 600 пълни мача с изкуствено време (300 с двама, 300 с четирима) срещу независим модел на сроковете; инварианти след всеки преход', () => {
  const all: SimStats[] = []
  for (const n of [2, 4] as const) {
    const results: SimStats[] = []
    for (let seed = 1; seed <= 300; seed += 1) results.push(simulate(n, seed))
    const sum = (key: keyof SimStats): number => results.reduce((total, r) => total + (r[key] as number), 0)
    ok(sum('timeouts') > 50 && sum('lastMillisecond') > 50 && sum('tooEarly') > 50, `n=${n}: timeouts ${sum('timeouts')}, last-millisecond moves ${sum('lastMillisecond')}, premature system commands ${sum('tooEarly')}`)
    ok(sum('resumes') > 50 && sum('lateResumes') > 10 && sum('botActs') > 50, `n=${n}: resumes ${sum('resumes')}, late resumes ${sum('lateResumes')}, bot actions ${sum('botActs')}`)
    console.log(`        ${n} играчи: мачове ${results.length}, преходи ${sum('transitions')}, раздавания ${sum('deals')}, паузи ${sum('pauses')}, изтекли ходове (поемане / довършване) ${sum('timeouts')}, отказани закъснели ходове ${sum('lateRejected')}, ходове в последната милисекунда ${sum('lastMillisecond')}, преждевременни системни команди ${sum('tooEarly')}, връщания ${sum('resumes')}, отложени връщания ${sum('lateResumes')}, действия на бота ${sum('botActs')}; край по цел ${results.filter((r) => r.endedBy === 'target').length}, последен останал ${results.filter((r) => r.endedBy === 'last-remaining').length}; най-голямо състояние ${Math.max(...results.map((r) => r.maxBytes))} байта`)
    all.push(...results)
  }
  eq(all.length, 600)
  console.log(`        общо: ${all.length} мача, ${all.reduce((s, r) => s + r.transitions, 0)} приети прехода, най-голямо състояние ${Math.max(...all.map((r) => r.maxBytes))} байта`)
})

// ── [16] Изолация и документация ────────────────────────────────────────────

check('[16] модулът за времето е чиста логика (без системен часовник, таймери, мрежа, база, други игри); документацията описва Етап 3Б', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const present = readdirSync(engineDir)
  ok(present.includes('dominoMatchTiming.ts'), 'dominoMatchTiming.ts exists')
  for (const file of ['dominoMatchTiming.ts', 'dominoMatchCommands.ts', 'dominoMatch.ts', 'dominoMatchView.ts', 'dominoMatchBot.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js') && present.includes(`${specifier.slice(2, -3)}.ts`)), `${file}: only local imports`)
    ok(!/\b(Date|performance|setTimeout|setInterval|setImmediate|process|console|WebSocket|sqlite|require|Math\.random)\b/.test(source.replace(/\/\/.*$/gm, '')), `${file}: no system clock, timers, environment or I/O`)
  }
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3Б', 'dominoMatchTiming.ts', 'turnSeconds', 'dealMs', 'deal-end', 'turn-timeout', 'getDominoNextDueAction', 'deadlineAt', 'updatedAt', 'too-early', 'turn-expired', 'deal-in-progress', 'check:domino-engine-stage3b', 'часовникът', 'временно ограничение']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3B: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

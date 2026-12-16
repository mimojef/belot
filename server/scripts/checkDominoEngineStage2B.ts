/**
 * checkDominoEngineStage2B — Етап 2Б на Домино: управление на целия мач — старт, рундове, натрупване на точки, пауза между рундовете,
 * следващ рунд, победител, защитен изглед и инварианти (чиста логика).
 *
 *   [1]  Старт с 2 и 4 участници: структура, начални точки 0, цел по подразбиране 50/100, фиксиран ред, пауза 5 s
 *   [2]  Отказ за старт с 0, 1, 3, 5 участници, невалидни идентификатори, невалидни цел и пауза; конфигурируема цел
 *   [3]  Първи рунд: най-голяма двойна, иначе най-голям сбор, иначе по-голяма единична стойност; купчината не участва (независим оракул)
 *   [4]  Фази и преходи: round-active → round-pause → round-active → … → finished; събития по ред; данни за паузата
 *   [5]  Цел: точно на целта, над целта (62 при цел 50), под целта; точките не се ограничават; точки само на победителя
 *   [6]  Поредица от равенства: без точки, същият започващ, без изкуствено приключване
 *   [7]  Следващ рунд: ново раздаване на пълния комплект, натрупани точки, започващ, свободен избор на плочка (само рунд 1 е задължителен)
 *   [8]  Пауза: игровите действия са забранени; повторена, закъсняла, бъдеща и неправилна системна команда; без разбъркване при отказ
 *   [9]  Точкуване точно веднъж: повторена команда, повторно обработване, JSON възстановяване
 *   [10] Глобален turnSeq: строго расте през мача, без повторение на идентичност; граници на безопасните числа
 *   [11] Команди от предходни рундове никога не са валидни в новия
 *   [12] JSON без загуба, непроменени (замразени) входове, детерминираност
 *   [13] След приключил мач нищо няма ефект
 *   [14] Защитени изгледи във всяка фаза за всеки зрител; близнаци; проекция на събитията
 *   [15] Повредени състояния: целеви повреди, матрица от единични промени, отказ на всички функции
 *   [16] Компактност: състоянието не расте с броя рундове
 *   [17] 2000 пълни мача (1000 с двама и 1000 с четирима) срещу независим оракул + статистика
 *   [18] Изолация и документация
 *
 * Оракулът е НЕЗАВИСИМ: собствена таблица на двойките, собствено правило за началната плочка, собствени формули за точките на рунда
 * (последна плочка: сборът на противниците; блокиране: общ сбор − 2 × най-малкия сбор; равенство за най-малкия → без победител),
 * собствено натрупване и собствено правило за края на мача. Всички случайни избори са с фиксирано семе. Симулациите НЕ доказват
 * реалната продължителност на мачовете в минути; защитният лимит на рундовете е само в тестовия runner, не в двигателя.
 *
 * Пускане: npm run check:domino-engine-stage2b (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { types as utilTypes } from 'node:util'
import {
  DOMINO_DEFAULT_ROUND_PAUSE_MS,
  DOMINO_MAX_ROUND_PAUSE_MS,
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_MAX_TURN_SEQ,
  DOMINO_ROUND_TURN_HEADROOM,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  applyDominoRoundCommand,
  assertDominoMatchState,
  cloneDominoMatchState,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoStartNextRoundCommand,
  dealDomino,
  defaultDominoTargetScore,
  findDominoMatchViolations,
  findDominoRoundViolations,
  projectDominoMatchEvents,
  scoreDominoRound,
  startDominoMatch,
  startDominoRound,
  type DominoMatchCommandResult,
  type DominoMatchEnv,
  type DominoMatchStartInput,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundState,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js' // Етап 3А: тестовият източник е извън двигателя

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

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as object)) deepFreeze(inner)
  }
  return value
}

/** Дълбоко копие с подредени ключове, без да вика toJSON (сървърните събития го отказват нарочно). */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, normalize(inner)]))
  }
  return value
}
const canon = (value: unknown): string => JSON.stringify(normalize(value))

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1))
    ;[items[index], items[other]] = [items[other]!, items[index]!]
  }
}

function stats(values: number[]): { mean: number; median: number; p95: number; max: number; min: number } {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!
  return { mean: values.reduce((sum, value) => sum + value, 0) / values.length, median: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]!, min: sorted[0]! }
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

// ── Независим оракул (само двойки стойности; без кода на двигателя за плочки, точкуване и мач) ─────────────

const PAIRS: Array<[number, number]> = []
for (let a = 0; a <= 6; a += 1) for (let b = a; b <= 6; b += 1) PAIRS.push([a, b])
const pipsOf = (tile: number): number => PAIRS[tile]![0] + PAIRS[tile]![1]
const handPips = (tiles: readonly number[]): number => tiles.reduce((sum, tile) => sum + pipsOf(tile), 0)

/** Началният ход на първия рунд само по раздадените ръце: най-голяма двойна; иначе най-голям сбор; иначе по-голяма единична стойност. */
function oracleOpening(hands: Record<string, readonly number[]>): { playerId: string; tile: number } {
  let best: { playerId: string; tile: number; key: [number, number, number] } | null = null
  for (const [playerId, hand] of Object.entries(hands)) {
    for (const tile of hand) {
      const [low, high] = PAIRS[tile]!
      const key: [number, number, number] = low === high ? [1, low, low] : [0, low + high, high]
      if (best === null || key[0] > best.key[0] || (key[0] === best.key[0] && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])))) best = { playerId, tile, key }
    }
  }
  return { playerId: best!.playerId, tile: best!.tile }
}

type RoundOutcome = { kind: 'winner'; winnerId: string; points: number } | { kind: 'tie'; points: 0 }

/** Точките на приключил рунд от оставащите ръце — независима формула. */
function oracleRound(round: DominoRoundState): RoundOutcome {
  const totals = Object.fromEntries(round.playerOrder.map((id) => [id, handPips(round.hands[id]!)]))
  const all = Object.values(totals).reduce((sum, value) => sum + value, 0)
  if (round.end!.reason === 'domino') {
    const winnerId = round.end!.winnerId
    assert.equal(round.hands[winnerId]!.length, 0, 'oracle: the winner of a last-tile round has an empty hand')
    return { kind: 'winner', winnerId, points: all }
  }
  const least = Math.min(...Object.values(totals))
  const holders = round.playerOrder.filter((id) => totals[id] === least)
  if (holders.length !== 1) return { kind: 'tie', points: 0 }
  return { kind: 'winner', winnerId: holders[0]!, points: all - 2 * least }
}

// ── Помощници за игра ───────────────────────────────────────────────────────

/** Следващата игрова команда по ПРАВИЛАТА на играча на ход (произволен позволен избор). */
function nextGameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const options = computeDominoTurnOptions(round)
  const base = { playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (options.kind === 'root') return { type: 'place', ...base, tile: options.tiles[Math.floor(rng() * options.tiles.length)]! }
  if (options.kind === 'place') {
    const move = options.moves[Math.floor(rng() * options.moves.length)]!
    return { type: 'place', ...base, tile: move.tile, end: move.end }
  }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)]! }
  throw new Error('the round is finished but the match phase is round-active')
}

function accepted(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'accepted' }> {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  return result
}

// ── Изкуствен часовник и runtime на времето (Етап 3Б) ───────────────────────

/** Началото на изкуствения часовник в тестовете (без реално изчакване). */
const TEST_T0 = 1_000_000

/** Следващият момент след последния приет преход: никога назад и далеч преди срока на хода (Етап 3Б: всеки вход иска доверено `now`). */
function nextNow(state: unknown): number {
  const updatedAt = typeof state === 'object' && state !== null ? (state as { updatedAt?: unknown }).updatedAt : undefined
  return typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) ? updatedAt + 1 : TEST_T0
}

/** Момент за системна команда: не по-рано от края на паузата или на раздаването (runtime я подава по срока). */
function systemNow(state: unknown): number {
  const timing = typeof state === 'object' && state !== null ? (state as { timing?: { kind?: string; endsAt?: number } | null }).timing : null
  const due = timing !== null && timing !== undefined && (timing.kind === 'pause' || timing.kind === 'deal') && typeof timing.endsAt === 'number' ? timing.endsAt : 0
  return Math.max(nextNow(state), due)
}

/** Runtime на времето: завършва сървърния интервал за раздаване точно в края му (deal-end). */
function finishDeal(state: DominoMatchState): DominoMatchState {
  if (state.timing === null || state.timing.kind !== 'deal') return state
  const result = applyDominoSystemCommand(state, { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo }, { now: state.timing.endsAt })
  if (result.status !== 'accepted') throw new Error(`deal-end: ${result.reason}`)
  return result.state
}

/** Старт на мач с изкуствено време; раздаването е завършено (първият ход е започнал). Невалидният вход се отказва както преди. */
function startReadyMatch(input: Omit<DominoMatchStartInput, 'now'> & { now?: number }): DominoMatchState {
  const base = typeof input === 'object' && input !== null ? input : {}
  // Етап 3Г: детерминирано семе на мача (нов източник с фиксирано семе при всяко извикване) — еднакви входове дават еднакви мачове.
  const seedSource = (base as { seedSource?: unknown }).seedSource ?? createSeededDominoRandomSourceForTests(0x5eed)
  return finishDeal(startDominoMatch({ ...base, seedSource, now: (base as { now?: number }).now ?? TEST_T0 } as DominoMatchStartInput))
}

// ── Обвивка на runtime (Етап 3А) ────────────────────────────────────────────

/**
 * Етап 3А раздели общия вход на клиентски, системен и доверен бот. Тази ТЕСТОВА обвивка играе ролята на runtime, за да запази покритието:
 *   • системната команда (start-next-round) runtime я подава САМ — през applyDominoSystemCommand (с източника на случайност);
 *   • всичко останало е клиентска команда — през applyDominoClientCommand от името на автентикирания подател (actorId = playerId на командата,
 *     т.е. честен клиент; подправеният подател се проверява в check:domino-engine-stage3a) и с matchId на мача, ако командата го няма;
 *   • враждебни обекти (прокси, акцесори, наследници, класове, масиви) се подават НЕПРОМЕНЕНИ.
 * Изборът на канал по `type` е само в теста (сървърът знае кои команди създава сам); двигателят никога не избира канала по данните.
 */
function applyAsRuntime(state: DominoMatchState, command: unknown, env: unknown = {}): DominoMatchCommandResult {
  const plain = plainDataObject(command)
  if (plain !== null && plain.type === 'start-next-round') {
    // Runtime подава системната команда по срока на паузата и после завършва раздаването в края му (Етап 3Б); тук се връщат само
    // събитията на началото на рунда, а състоянието е след раздаването (първият ход е започнал).
    const systemEnv = typeof env === 'object' && env !== null ? { ...(env as object), now: systemNow(state) } : env
    const result = applyDominoSystemCommand(state, withMatchId(command, plain, state), systemEnv as DominoMatchEnv)
    return result.status === 'accepted' ? { status: 'accepted', state: finishDeal(result.state), events: result.events } : result
  }
  const playerId = plain === null ? undefined : plain.playerId
  const actorId = typeof playerId === 'string' && playerId.trim() !== '' && playerId.length <= 128 ? playerId : 'runtime-actor'
  return applyDominoClientCommand(state, plain === null ? command : withMatchId(command, plain, state), { actorId, now: nextNow(state) })
}

/** Собствените полета на обикновен обект само с данни (без прокси и акцесори); иначе null. */
function plainDataObject(command: unknown): Record<string, unknown> | null {
  try {
    if (typeof command !== 'object' || command === null || utilTypes.isProxy(command) || Array.isArray(command)) return null
    const prototype: unknown = Object.getPrototypeOf(command)
    if (prototype !== Object.prototype && prototype !== null) return null
    if (Object.values(Object.getOwnPropertyDescriptors(command)).some((descriptor) => !('value' in descriptor))) return null
    return command as Record<string, unknown>
  } catch {
    return null
  }
}

/** Добавя matchId на мача, ако командата го няма (замразената остава замразена); иначе я връща непроменена. */
function withMatchId(command: unknown, plain: Record<string, unknown>, state: DominoMatchState): unknown {
  if (Object.prototype.hasOwnProperty.call(plain, 'matchId')) return command
  const copy = Object.assign(Object.create(Object.getPrototypeOf(plain) as object | null) as object, plain, { matchId: state.matchId })
  return Object.isFrozen(command) ? Object.freeze(copy) : copy
}

function withScores(state: DominoMatchState, scores: Record<string, number>): DominoMatchState {
  return { ...json(state), scores: { ...scores } }
}

function countingRandom(seed: number): { source: DominoRandomSource; calls: () => number } {
  const inner = seeded(seed)
  let calls = 0
  return { source: { nextInt(maxExclusive: number): number { calls += 1; return inner.nextInt(maxExclusive) } }, calls: () => calls }
}

/** Мач, който се играе стъпка по стъпка със записване на командите и събитията. */
class Session {
  state: DominoMatchState
  readonly random: DominoRandomSource
  readonly rng: () => number
  readonly commands: Obj[] = []
  readonly eventLog: DominoMatchEvent[][] = []
  readonly states: DominoMatchState[] = []
  constructor(readonly n: 2 | 4, readonly seed: number, options: { target?: number; scores?: Record<string, number>; keepStates?: boolean } = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 7919 + 17)
    const started = startReadyMatch({ matchId: `t-${n}-${seed}`, playerIds: idsFor(n), targetScore: options.target, random: this.random })
    this.state = options.scores === undefined ? started : withScores(started, options.scores)
    this.keepStates = options.keepStates === true
    if (this.keepStates) this.states.push(this.state)
  }
  private readonly keepStates: boolean
  private record(events: DominoMatchEvent[], command: Obj): void {
    this.commands.push(command)
    this.eventLog.push(events)
    if (this.keepStates) this.states.push(this.state)
  }
  step(): DominoMatchEvent[] {
    const command = nextGameCommand(this.state, this.rng)
    const result = accepted(applyAsRuntime(this.state, command, { random: this.random }), 'step')
    this.state = result.state
    this.record(result.events, command)
    return result.events
  }
  playRound(): DominoMatchEvent[] {
    const events: DominoMatchEvent[] = []
    do { events.push(...this.step()) } while (this.state.phase === 'round-active')
    return events
  }
  startNext(): DominoMatchEvent[] {
    const command = createDominoStartNextRoundCommand(this.state)
    if (command === null) throw new Error('startNext: the match is not in a pause')
    const result = accepted(applyAsRuntime(this.state, command, { random: this.random }), 'start-next-round')
    this.state = result.state
    this.record(result.events, command as unknown as Obj)
    return result.events
  }
  playMatch(maxRounds = 5000): void {
    let rounds = this.state.roundNo
    while (this.state.phase !== 'finished') {
      if (this.state.phase === 'round-active') this.playRound()
      else {
        rounds += 1
        if (rounds > maxRounds) throw new Error('runner guard: too many rounds')
        this.startNext()
      }
    }
  }
}

/** Започва следващия рунд от паузата с нов източник и го играе до края — без да променя нищо извън резултата. */
function startNextAndPlay(pause: DominoMatchState, random: DominoRandomSource, rng: () => number): { ended: DominoMatchState; started: DominoMatchState; commands: Obj[] } {
  const startedResult = accepted(applyAsRuntime(pause, createDominoStartNextRoundCommand(pause), { random }))
  let state = startedResult.state
  const commands: Obj[] = []
  while (state.phase === 'round-active') {
    const command = nextGameCommand(state, rng)
    state = accepted(applyAsRuntime(state, command, { random })).state
    commands.push(command)
  }
  return { ended: state, started: startedResult.state, commands }
}

function roundOneOutcome(n: 2 | 4, seed: number): RoundOutcome {
  const session = new Session(n, seed, { target: UNLIMITED })
  session.playRound()
  return oracleRound(session.state.round)
}

function findSeed(n: 2 | 4, predicate: (outcome: RoundOutcome) => boolean, limit = 30000): number {
  for (let seed = 1; seed <= limit; seed += 1) if (predicate(roundOneOutcome(n, seed))) return seed
  throw new Error(`no seed found for n=${n}`)
}

function allDealtTiles(round: DominoRoundState): number[] {
  return [...round.playerOrder.flatMap((id) => round.hands[id]!), ...round.boneyard.map((slot) => slot.tile)].sort((a, b) => a - b)
}
const FULL_SET: readonly number[] = Array.from({ length: 28 }, (_unused, index) => index)

// ── [1] Старт ───────────────────────────────────────────────────────────────

// Етап 3В добави `control` и `controlEpoch` (управлението на местата и поколението му).
const MATCH_KEYS = ['botSeed', 'config', 'control', 'controlEpoch', 'formatVersion', 'initialPlayerCount', 'lastRound', 'lastRoundAward', 'matchId', 'phase', 'playerOrder', 'result', 'round', 'roundNo', 'scores', 'statuses', 'timing', 'turnSeq', 'updatedAt']

check('[1] старт с 2 и 4 участници: структура, нулеви точки, цел 50/100, фиксиран ред, пауза 5 s, първият рунд е раздаден по правилата', () => {
  for (const n of [2, 4] as const) {
    const ids = idsFor(n)
    const state = startReadyMatch({ matchId: `m-${n}`, playerIds: ids, random: seeded(11 + n) })
    eq(Object.keys(state).sort(), MATCH_KEYS, 'the exact set of state fields')
    eq(state.formatVersion, 1)
    eq(state.matchId, `m-${n}`)
    eq(state.playerOrder, ids, 'the order of participants is the given one')
    eq(state.initialPlayerCount, n)
    eq(state.config, { targetScore: n === 2 ? 50 : 100, roundPauseMs: 5000, turnSeconds: 15, dealMs: 1000 }, 'default target 50 / 100, pause 5000 ms, 15 s per turn, 1000 ms deal (Етап 3Б)')
    eq(defaultDominoTargetScore(n), n === 2 ? 50 : 100)
    eq(DOMINO_DEFAULT_ROUND_PAUSE_MS, 5000)
    eq(state.scores, Object.fromEntries(ids.map((id) => [id, 0])), 'every score starts at 0')
    eq(state.phase, 'round-active')
    eq(state.roundNo, 1)
    eq(state.turnSeq, 1)
    eq(state.lastRound, null)
    eq(state.result, null)
    eq(state.round.roundNo, 1)
    eq(state.round.turnSeq, 1)
    eq(state.round.status, 'playing')
    eq(state.round.playerOrder, ids)
    ok(state.round.mandatoryTile !== null, 'the first round has a mandatory opening tile')
    for (const id of ids) eq(state.round.hands[id]!.length, 7, 'seven tiles each')
    eq(state.round.boneyard.length, n === 2 ? 14 : 0)
    eq(allDealtTiles(state.round), [...FULL_SET], 'the full set of 28 tiles, once each')
    eq(findDominoMatchViolations(state), [])
    eq(json(state), state, 'the state is plain JSON')
  }
  throwsEngine(() => defaultDominoTargetScore(3), 'invalid-input', 'no default target for 3')
})

// ── [2] Невалиден старт, конфигурация ───────────────────────────────────────

check('[2] отказ за старт с 0, 1, 3, 5 участници, невалидни идентификатори, цел и пауза; конфигурируема цел', () => {
  const start = (input: unknown): unknown => startReadyMatch(input as Parameters<typeof startDominoMatch>[0])
  const base = { matchId: 'm', playerIds: ['a', 'b'], random: seeded(1) }
  for (const playerIds of [[], ['a'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e']]) {
    throwsEngine(() => start({ ...base, playerIds }), 'invalid-input', `${playerIds.length} players`)
  }
  const badPlayers: unknown[] = [null, undefined, 'ab', { length: 2 }, ['a', 'a'], ['a', ''], ['a', ' '], ['a', 5], ['a', null], ['a', 'x'.repeat(129)], [['a'], 'b'], new Set(['a', 'b'])]
  for (const playerIds of badPlayers) throwsEngine(() => start({ ...base, playerIds }), 'invalid-input', `playerIds ${JSON.stringify(playerIds)}`)
  const badIds: unknown[] = [undefined, null, '', '  ', 5, {}, [], 'x'.repeat(129)]
  for (const matchId of badIds) throwsEngine(() => start({ ...base, matchId }), 'invalid-input', `matchId ${JSON.stringify(matchId)}`)
  for (const bad of [null, undefined, 1, 'x', [], true]) throwsEngine(() => start(bad), 'invalid-input', 'input')
  // Конфигурируема цел: само положително цяло число.
  for (const targetScore of [1, 2, 7, 50, 51, 99, 100, 250, 12345, DOMINO_MAX_TARGET_SCORE]) {
    eq(startReadyMatch({ ...base, random: seeded(2), targetScore }).config.targetScore, targetScore, `target ${targetScore}`)
  }
  const badTargets: unknown[] = [0, -0, -1, -50, 0.5, 1.5, 49.999, NaN, Infinity, -Infinity, '50', '', null, true, false, [], {}, [50], 2 ** 53, Number.MAX_SAFE_INTEGER, DOMINO_MAX_TARGET_SCORE + 1, 10n]
  for (const targetScore of badTargets) {
    throwsEngine(() => start({ ...base, targetScore }), 'invalid-input', `target ${String(typeof targetScore === 'bigint' ? 'bigint' : JSON.stringify(targetScore))}`)
  }
  eq(startReadyMatch({ ...base, random: seeded(3), targetScore: undefined }).config.targetScore, 50, 'an undefined target means the default')
  eq(startReadyMatch({ matchId: 'm', playerIds: ['a', 'b', 'c', 'd'], random: seeded(3), targetScore: undefined }).config.targetScore, 100)
  // Пауза.
  for (const roundPauseMs of [1, 5000, 12345, DOMINO_MAX_ROUND_PAUSE_MS]) eq(startReadyMatch({ ...base, random: seeded(4), roundPauseMs }).config.roundPauseMs, roundPauseMs)
  for (const roundPauseMs of [0, -1, 1.5, NaN, Infinity, '5000', null, DOMINO_MAX_ROUND_PAUSE_MS + 1]) throwsEngine(() => start({ ...base, roundPauseMs }), 'invalid-input', `pause ${String(roundPauseMs)}`)
  // Невалидният старт не ползва случайност.
  const counter = countingRandom(5)
  throwsEngine(() => start({ matchId: 'm', playerIds: ['a', 'b', 'c'], random: counter.source }), 'invalid-input', 'three players')
  throwsEngine(() => start({ matchId: 'm', playerIds: ['a', 'b'], targetScore: 0, random: counter.source }), 'invalid-input', 'bad target')
  eq(counter.calls(), 0, 'a refused start never shuffles')
  // Конфигурацията е фиксирана: целият мач я носи непроменена.
  const session = new Session(2, 8, { target: 37 })
  const firstConfig = canon(session.state.config)
  session.playMatch()
  eq(canon(session.state.config), firstConfig, 'the configuration is unchanged by the whole match')
  eq(session.state.config.targetScore, 37)
  // Имена като „__proto__“ са обикновени имена.
  const odd = new Session(2, 9)
  odd.state = startReadyMatch({ matchId: 'odd', playerIds: ['__proto__', 'constructor'], random: odd.random })
  odd.playMatch()
  eq(Object.keys(odd.state.scores).sort(), ['__proto__', 'constructor'])
  ok(Object.prototype.hasOwnProperty.call(odd.state.scores, '__proto__'), 'an own score named __proto__')
  ok(({} as Obj).polluted === undefined && Object.getPrototypeOf({}) === Object.prototype, 'no prototype pollution')
})

// ── [3] Първи рунд ──────────────────────────────────────────────────────────

check('[3] първи рунд: най-голяма двойна, иначе най-голям сбор, иначе по-голяма единична стойност; купчината не участва; задължителна плочка (независим оракул)', () => {
  const seen = { doubleInBoneyardHigher: 0, noDoubleInHands: 0, sumTieBrokenByHigh: 0, doubleStarts: 0, sumStarts: 0 }
  for (const n of [2, 4] as const) {
    for (let seed = 1; seed <= (n === 2 ? 6000 : 1500); seed += 1) {
      const state = startReadyMatch({ matchId: 'o', playerIds: idsFor(n), random: seeded(seed * 3 + n) })
      const opening = oracleOpening(state.round.hands)
      eq(state.round.starterId, opening.playerId, `n=${n} seed=${seed}: starter`)
      eq(state.round.mandatoryTile, opening.tile, `n=${n} seed=${seed}: mandatory tile`)
      eq(state.round.currentPlayerId, opening.playerId)
      const [low, high] = PAIRS[opening.tile]!
      if (low === high) seen.doubleStarts += 1
      else {
        seen.sumStarts += 1
        seen.noDoubleInHands += 1
        const sameSum = Object.values(state.round.hands).flat().filter((tile) => pipsOf(tile) === low + high && tile !== opening.tile)
        if (sameSum.length > 0) seen.sumTieBrokenByHigh += 1
      }
      // Купчината не участва: по-голяма двойна в купчината не променя нищо.
      if (state.round.boneyard.some((slot) => PAIRS[slot.tile]![0] === PAIRS[slot.tile]![1] && (low !== high || PAIRS[slot.tile]![0] > low))) seen.doubleInBoneyardHigher += 1
      // Началната плочка е задължителна: всяка друга се отказва, само тя се приема.
      const starter = state.round.starterId
      const other = state.round.hands[starter]!.find((tile) => tile !== opening.tile)!
      const identity = { playerId: starter, roundNo: 1, turnSeq: 1, step: 0 }
      eq(rejected(applyAsRuntime(state, { type: 'place', ...identity, tile: other })).reason, 'mandatory-tile-required')
      if (seed % 50 === 0) accepted(applyAsRuntime(state, { type: 'place', ...identity, tile: opening.tile }))
    }
  }
  ok(seen.doubleInBoneyardHigher > 500, `a higher double in the boneyard was exercised (${seen.doubleInBoneyardHigher})`)
  ok(seen.noDoubleInHands > 3, `a deal without doubles was exercised (${seen.noDoubleInHands})`)
  ok(seen.sumTieBrokenByHigh > 0, `equal sums were broken by the larger single value (${seen.sumTieBrokenByHigh})`)
  console.log(`        откриване: двойна ${seen.doubleStarts}, сбор ${seen.sumStarts}; по-голяма двойна в купчината ${seen.doubleInBoneyardHigher}; без двойна в ръцете ${seen.noDoubleInHands}; равен сбор → по-голяма стойност ${seen.sumTieBrokenByHigh}`)
})

// ── [4] Фази и преходи ──────────────────────────────────────────────────────

check('[4] фази и преходи: round-active → round-pause → round-active → … → finished; събития по ред; данни за паузата', () => {
  for (const n of [2, 4] as const) {
    const session = new Session(n, 100 + n, { target: n === 2 ? 20 : 40 })
    let pauses = 0
    let lastEnd = 0
    while (session.state.phase !== 'finished') {
      eq(session.state.phase, 'round-active')
      eq(session.state.round.status, 'playing')
      const before = session.state
      const events = session.playRound()
      const types = events.map((event) => event.type)
      ok(types.filter((type) => type === 'round-scored').length === 1, 'exactly one scoring event per round')
      ok(types.filter((type) => type === 'round-ended').length === 1, 'exactly one round-ended event per round')
      ok(types.indexOf('round-ended') < types.indexOf('round-scored'), 'the round ends before it is scored')
      eq(session.state.round.status, 'finished')
      eq(session.state.roundNo, before.roundNo, 'the round number stays during the pause')
      eq(session.state.lastRound!.roundNo, before.roundNo)
      lastEnd = events.length - 1
      if (session.state.phase === 'round-pause') {
        pauses += 1
        eq(types[lastEnd], 'round-pause-started')
        eq(events[lastEnd], { type: 'round-pause-started', roundNo: before.roundNo, durationMs: 5000, nextStarterId: session.state.lastRound!.nextStarter.playerId })
        ok(!types.includes('match-finished'), 'no match end while the target is not reached')
        eq(session.state.result, null)
        eq(createDominoStartNextRoundCommand(session.state), { type: 'start-next-round', matchId: session.state.matchId, roundNo: before.roundNo, turnSeq: session.state.round.turnSeq })
        const startEvents = session.startNext()
        eq(session.state.phase, 'round-active')
        eq(session.state.roundNo, before.roundNo + 1)
        eq(startEvents, [{ type: 'round-started', roundNo: before.roundNo + 1, starterId: session.state.round.starterId, turnSeq: session.state.round.turnSeq }])
      } else {
        eq(session.state.phase, 'finished')
        eq(types[lastEnd], 'match-finished')
        eq(createDominoStartNextRoundCommand(session.state), null, 'a finished match has no next round')
      }
    }
    ok(pauses >= 1, `n=${n}: at least one pause was exercised`)
    ok(session.state.result !== null && session.state.result.reason === 'target', 'the match has a result')
    eq(createDominoStartNextRoundCommand(startReadyMatch({ matchId: 'x', playerIds: idsFor(n), random: seeded(1) })), null, 'an active round has no next-round command')
  }
})

// ── [5] Цел: точно, над, под ────────────────────────────────────────────────

check('[5] цел: точно на целта, над целта (62 при цел 50), под целта; точките не се ограничават; точки само на победителя', () => {
  for (const [n, target, maxPoints] of [[2, 50, 45], [4, 100, 90]] as const) {
    const ids = idsFor(n)
    const seed = findSeed(n, (outcome) => outcome.kind === 'winner' && outcome.points >= 4 && outcome.points <= maxPoints)
    const outcome = roundOneOutcome(n, seed)
    if (outcome.kind !== 'winner') throw new Error('unreachable')
    const { winnerId, points } = outcome
    const losers = ids.filter((id) => id !== winnerId)
    const loserScores = Object.fromEntries(losers.map((id) => [id, target - 1]))
    // Точно на целта.
    const exact = new Session(n, seed, { target, scores: { ...loserScores, [winnerId]: target - points } })
    const exactEvents = exact.playRound()
    eq(exact.state.scores[winnerId], target, 'exactly the target')
    eq(exact.state.phase, 'finished')
    eq(exact.state.result, { winnerId, reason: 'target', winnerControlledByBot: false })
    eq(exactEvents[exactEvents.length - 1]!.type, 'match-finished')
    for (const id of losers) eq(exact.state.scores[id], target - 1, 'only the winner receives points')
    eq(createDominoStartNextRoundCommand(exact.state), null, 'no next round after the end')
    // Над целта: резултатът не се ограничава.
    const over = new Session(n, seed, { target, scores: { ...loserScores, [winnerId]: target - 1 } })
    over.playRound()
    eq(over.state.scores[winnerId], target - 1 + points, 'the score is not clamped to the target')
    ok(over.state.scores[winnerId]! > target, 'above the target')
    eq(over.state.phase, 'finished')
    eq(over.state.result, { winnerId, reason: 'target', winnerControlledByBot: false })
    // Под целта.
    const under = new Session(n, seed, { target, scores: { ...loserScores, [winnerId]: target - points - 1 } })
    under.playRound()
    eq(under.state.scores[winnerId], target - 1)
    eq(under.state.phase, 'round-pause', 'one point short of the target: the match continues')
    eq(under.state.result, null)
    // Играч, който има най-много точки, но не е спечелил рунда, не печели мача: целта се проверява само за победителя на рунда.
    const sneaky = new Session(n, seed, { target, scores: { ...loserScores, [winnerId]: 0 } })
    sneaky.playRound()
    eq(sneaky.state.phase, points >= target ? 'finished' : 'round-pause')
    for (const id of losers) eq(sneaky.state.scores[id], target - 1, 'a player below the target who did not win the round gains nothing')
  }
  // Примерът от заданието: цел 50, 38 + 24 = 62.
  const seed24 = findSeed(2, (outcome) => outcome.kind === 'winner' && outcome.points === 24)
  const out24 = roundOneOutcome(2, seed24)
  if (out24.kind !== 'winner') throw new Error('unreachable')
  const example = new Session(2, seed24, { target: 50, scores: { [out24.winnerId]: 38, [idsFor(2).find((id) => id !== out24.winnerId)!]: 0 } })
  example.playRound()
  eq(example.state.scores[out24.winnerId], 62, '38 + 24 = 62 with target 50')
  eq(example.state.phase, 'finished')
  eq(example.state.result, { winnerId: out24.winnerId, reason: 'target', winnerControlledByBot: false })
  eq(example.state.lastRound!.result, { kind: 'winner', winnerId: out24.winnerId, awardedPoints: 24 })
  // Победа без точки (противникът държи само 0:0) не променя резултата и не приключва мача.
  const zeroSeed = findSeed(2, (outcome) => outcome.kind === 'winner' && outcome.points === 0, 60000)
  const zero = roundOneOutcome(2, zeroSeed)
  if (zero.kind !== 'winner') throw new Error('unreachable')
  const zeroSession = new Session(2, zeroSeed, { target: 50, scores: { [zero.winnerId]: 49, [idsFor(2).find((id) => id !== zero.winnerId)!]: 3 } })
  zeroSession.playRound()
  eq(zeroSession.state.scores[zero.winnerId], 49, 'zero points awarded: the score is unchanged')
  eq(zeroSession.state.phase, 'round-pause', 'zero points never end the match')
  eq(zeroSession.state.lastRound!.nextStarter, { playerId: zero.winnerId, reason: 'winner' })
})

// ── [6] Равенства ───────────────────────────────────────────────────────────

check('[6] поредица от равенства: без точки, същият започващ, без изкуствено приключване; мачът продължава до нормален край', () => {
  for (const [n, ties] of [[2, 3], [4, 4]] as const) {
    let session: Session | null = null
    for (let seed = 1; seed < 60 && session === null; seed += 1) {
      const candidate = new Session(n, seed)
      candidate.playRound()
      if (candidate.state.phase === 'round-pause') session = candidate
    }
    if (session === null) throw new Error('no match with a pause after round 1')
    let current = session.state
    const starters: string[] = []
    let attempts = 0
    for (let tie = 0; tie < ties; tie += 1) {
      let found: { ended: DominoMatchState; started: DominoMatchState } | null = null
      for (let k = 1; k <= 6000 && found === null; k += 1) {
        attempts += 1
        const trial = startNextAndPlay(current, seeded(500000 + tie * 100000 + k), makeRng(k))
        if (trial.ended.lastRound!.result.kind === 'tie') found = trial
      }
      if (found === null) throw new Error(`no tie round found for n=${n}`)
      const before = current
      // Равенство: никой не получава точки, точките остават същите, мачът не приключва.
      eq(found.ended.scores, before.scores, 'a tie awards nothing')
      eq(found.ended.phase, 'round-pause')
      eq(found.ended.result, null)
      const summary = found.ended.lastRound!
      eq(summary.result.awardedPoints, 0)
      if (summary.result.kind !== 'tie') throw new Error('unreachable')
      ok(summary.result.tiedPlayerIds.length >= 2, 'at least two players tied')
      // Следващият започващ е същият, който е започнал рунда с равенство; в следващия рунд няма задължителна плочка.
      eq(summary.nextStarter, { playerId: found.ended.round.starterId, reason: 'repeat-starter' })
      starters.push(found.ended.round.starterId)
      eq(found.started.round.starterId, before.lastRound!.nextStarter.playerId, 'the round was started by the planned player')
      eq(found.ended.roundNo, before.roundNo + 1)
      current = found.ended
    }
    // След първото равенство започва същият играч и при всяко следващо.
    for (let index = 1; index < starters.length; index += 1) eq(starters[index], starters[index - 1], 'the same player starts again after every tie')
    ok(starters.length === ties, `${ties} ties in a row were built (${attempts} trial rounds)`)
    // Мачът продължава нормално и приключва с един победител; няма изкуствен край.
    let rounds = 0
    while (current.phase !== 'finished') {
      rounds += 1
      ok(rounds < 200, 'the runner guard: the match finished')
      const next = startNextAndPlay(current, seeded(900000 + rounds), makeRng(rounds))
      current = next.ended
    }
    eq(current.result!.reason, 'target')
    ok(current.scores[current.result!.winnerId]! >= current.config.targetScore, 'the winner reached the target')
    // Равенство при 2 и 4 играчи е възможно и в мач, където някой е близо до целта: нищо не се променя.
    const near = withScores(session.state, Object.fromEntries(idsFor(n).map((id) => [id, session.state.config.targetScore - 1])))
    eq(findDominoMatchViolations(near), [])
  }
})

// ── [7] Следващ рунд ────────────────────────────────────────────────────────

check('[7] следващ рунд: ново раздаване на пълния комплект, натрупани точки, правилен започващ, свободен избор на плочка', () => {
  for (const n of [2, 4] as const) {
    let free = 0
    for (let seed = 1; seed <= 60; seed += 1) {
      const session = new Session(n, seed, { target: UNLIMITED })
      session.playRound()
      const pause = session.state
      const summary = pause.lastRound!
      const probe = 70000 + seed
      const result = accepted(applyAsRuntime(pause, createDominoStartNextRoundCommand(pause), { random: seeded(probe) }))
      const state = result.state
      // Ново разбъркване на пълния комплект: същото като раздаването със същия източник (нищо друго не е използвало източника).
      const expected = dealDomino(pause.playerOrder, seeded(probe))
      eq(state.round.hands, expected.hands, 'the hands are a fresh deal of the full set')
      eq(state.round.boneyard, expected.boneyard, 'the boneyard is a fresh deal as well')
      eq(allDealtTiles(state.round), [...FULL_SET], 'all 28 tiles, once each')
      for (const id of pause.playerOrder) eq(state.round.hands[id]!.length, 7)
      eq(state.round.boneyard.length, n === 2 ? 14 : 0)
      eq(state.scores, pause.scores, 'the accumulated scores are kept')
      eq(state.roundNo, 2)
      eq(state.round.roundNo, 2)
      eq(state.round.starterId, summary.result.kind === 'winner' ? summary.result.winnerId : session.state.round.starterId, 'the winner starts; after a tie the same starter repeats')
      eq(state.round.mandatoryTile, null, 'only the first round has a mandatory tile')
      eq(state.round.currentPlayerId, state.round.starterId)
      eq(state.round.chain.ends, null)
      eq(state.round.turnSeq, pause.round.turnSeq + 1, 'turnSeq continues')
      eq(state.lastRound, pause.lastRound)
      eq(state.phase, 'round-active')
      // Свободен избор: всяка от седемте плочки на започващия се приема като първа.
      const starterHand = state.round.hands[state.round.starterId]!
      const view = createDominoMatchView(state, state.round.starterId)
      eq(view.round.own!.actions.moves.map((move) => move.tile), starterHand, 'every tile of the starter is offered')
      eq(view.round.own!.actions.moves.every((move) => move.end === 'root'), true)
      const identity = { playerId: state.round.starterId, roundNo: 2, turnSeq: state.round.turnSeq, step: 0 }
      for (const tile of starterHand) {
        const placed = accepted(applyAsRuntime(state, { type: 'place', ...identity, tile }), `free opening ${tile}`)
        eq(placed.state.round.chain.tiles[0]!.tile, tile)
        free += 1
      }
      // Само първият рунд на мача има задължителна плочка.
      const first = startReadyMatch({ matchId: 'x', playerIds: idsFor(n), random: seeded(seed) })
      eq(createDominoMatchView(first, first.round.starterId).round.own!.actions.moves.length, 1, 'round 1: a single mandatory tile is offered')
    }
    ok(free === 60 * 7, `${free} free first tiles were accepted`)
  }
})

// ── [8] Пауза: забранени действия, системна команда ─────────────────────────

/** Състояние в пауза след първия рунд (при голяма цел) и сесията, която го е породила. */
function pauseOf(n: 2 | 4, seed: number, target = UNLIMITED): Session {
  const session = new Session(n, seed, { target })
  session.playRound()
  eq(session.state.phase, 'round-pause')
  return session
}

check('[8] пауза: игровите действия са забранени; повторена, закъсняла, бъдеща и неправилна системна команда; без разбъркване при отказ', () => {
  for (const n of [2, 4] as const) {
    const session = pauseOf(n, 21 + n)
    const pause = deepFreeze(json(session.state))
    const round = pause.round
    const lastCommand = session.commands[session.commands.length - 1]!
    const counter = countingRandom(3)
    const env = { random: counter.source }
    const before = canon(pause)
    // Играчите се опитват да играят с „валидна на вид“ идентичност на приключилия рунд.
    for (const playerId of pause.playerOrder) {
      const tile = round.hands[playerId]![0] ?? 0
      const identity = { playerId, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
      eq(rejected(applyAsRuntime(pause, { type: 'place', ...identity, tile }, env)).reason, 'round-pause', 'place during the pause')
      eq(rejected(applyAsRuntime(pause, { type: 'place', ...identity, tile, end: 'left' }, env)).reason, 'round-pause')
      eq(rejected(applyAsRuntime(pause, { type: 'draw', ...identity, slotId: round.boneyard[0]?.slotId ?? '0123456789abcdef' }, env)).reason, 'round-pause', 'draw during the pause')
      eq(rejected(applyAsRuntime(pause, { type: 'place', playerId, roundNo: round.roundNo + 1, turnSeq: round.turnSeq + 1, step: 0, tile }, env)).reason, 'round-pause', 'even a command for the next round')
    }
    eq(rejected(applyAsRuntime(pause, lastCommand, env)).reason, 'round-pause', 'a repeat of the last accepted command')
    eq(rejected(applyAsRuntime(pause, { type: 'place', playerId: 'ghost', roundNo: round.roundNo, turnSeq: round.turnSeq, step: 0, tile: 0 }, env)).reason, 'round-pause', 'an unknown player is still just refused')
    // Неправилно оформените остават неправилно оформени.
    for (const bad of [null, undefined, 5, 'x', [], {}, { type: 'dance' }, { type: 'place' }, { type: 'draw', playerId: 'ann' }, { type: 'start-next-round', extra: 1 }]) {
      eq(rejected(applyAsRuntime(pause, bad, env)).reason, 'malformed-command', `malformed ${JSON.stringify(bad)}`)
    }
    // Системна команда: закъсняла, бъдеща, неправилна.
    const good = createDominoStartNextRoundCommand(pause)!
    eq(rejected(applyAsRuntime(pause, { ...good, roundNo: good.roundNo - 1 || 1, turnSeq: good.turnSeq - 1 }, env)).reason, 'stale-command', 'an older round / turn')
    eq(rejected(applyAsRuntime(pause, { ...good, turnSeq: good.turnSeq - 1 }, env)).reason, 'stale-command')
    eq(rejected(applyAsRuntime(pause, { ...good, turnSeq: good.turnSeq + 1 }, env)).reason, 'future-command')
    eq(rejected(applyAsRuntime(pause, { ...good, roundNo: good.roundNo + 1 }, env)).reason, 'future-command')
    const hostileSystem: unknown[] = [
      { type: 'start-next-round' }, { ...good, roundNo: 0 }, { ...good, roundNo: -1 }, { ...good, roundNo: 1.5 }, { ...good, roundNo: '1' }, { ...good, roundNo: NaN },
      { ...good, turnSeq: Infinity }, { ...good, turnSeq: 2 ** 60 }, { ...good, turnSeq: null }, { ...good, extra: true }, { type: 'start-next-round', roundNo: good.roundNo },
      Object.create({ ...good }), [good], new (class Fake { type = 'start-next-round'; roundNo = good.roundNo; turnSeq = good.turnSeq })(),
      new Proxy({}, { get() { throw new Error('boom') }, ownKeys() { throw new Error('boom') } }),
      (() => { const revocable = Proxy.revocable({}, {}); revocable.revoke(); return revocable.proxy })(),
      Object.defineProperty({ type: 'start-next-round', roundNo: good.roundNo }, 'turnSeq', { enumerable: true, get() { throw new Error('boom') } }),
    ]
    for (const bad of hostileSystem) eq(rejected(applyAsRuntime(pause, bad, env)).reason, 'malformed-command', 'hostile system command')
    eq(canon(pause), before, 'nothing changed')
    eq(counter.calls(), 0, 'no refused command consumed randomness: every check runs before the shuffle')
    // Приета веднъж; повторената и закъснялата не стартират втори рунд.
    const start = accepted(applyAsRuntime(pause, good, { random: seeded(7) }))
    const afterStart = start.state
    const againCounter = countingRandom(9)
    eq(rejected(applyAsRuntime(afterStart, good, { random: againCounter.source })).reason, 'stale-command', 'the repeated command after the round started')
    eq(rejected(applyAsRuntime(afterStart, { ...good, roundNo: afterStart.roundNo }, { random: againCounter.source })).reason, 'round-in-progress', 'a command for the running round')
    eq(rejected(applyAsRuntime(afterStart, { ...good, roundNo: afterStart.roundNo + 3, turnSeq: 9999 }, { random: againCounter.source })).reason, 'round-in-progress')
    eq(againCounter.calls(), 0, 'a refused repeat never shuffles')
    // Играта в новия рунд продължава с неговата идентичност, а не със старата.
    const nextCommand = nextGameCommand(afterStart, makeRng(1))
    accepted(applyAsRuntime(afterStart, nextCommand, env))
    // Втори рунд, приключен, и системна команда от първата пауза: закъсняла.
    const second = new Session(n, 21 + n, { target: UNLIMITED })
    second.playRound(); second.startNext(); second.playRound()
    eq(rejected(applyAsRuntime(second.state, good, { random: againCounter.source })).reason, 'stale-command', 'a command of the first pause during the second pause')
    eq(againCounter.calls(), 0)
  }
})

// ── [9] Точкуване точно веднъж ──────────────────────────────────────────────

check('[9] точкуване точно веднъж: повторена команда, повторно обработване, JSON възстановяване; сборът на точките съвпада с оракула', () => {
  for (const [n, target] of [[2, 50], [4, 100]] as const) {
    for (let seed = 1; seed <= 40; seed += 1) {
      const session = new Session(n, seed, { target })
      const oracle = Object.fromEntries(idsFor(n).map((id) => [id, 0]))
      let rounds = 0
      while (session.state.phase !== 'finished') {
        if (session.state.phase === 'round-pause') { session.startNext(); continue }
        let before = session.state
        while (session.state.phase === 'round-active') {
          before = session.state
          session.step()
        }
        rounds += 1
        const outcome = oracleRound(session.state.round)
        if (outcome.kind === 'winner') oracle[outcome.winnerId] = oracle[outcome.winnerId]! + outcome.points
        eq(session.state.scores, oracle, `n=${n} seed=${seed} round ${rounds}: scores equal the oracle (added exactly once)`)
        const last = session.commands[session.commands.length - 1]!
        const after = session.state
        const afterCanon = canon(after)
        // Повторената последна команда не променя нищо — нито резултата, нито фазата.
        for (let again = 0; again < 3; again += 1) {
          const repeat = rejected(applyAsRuntime(after, last, { random: seeded(again + 1) }))
          eq(repeat.reason, after.phase === 'finished' ? 'match-finished' : 'round-pause')
        }
        eq(canon(after), afterCanon)
        // JSON възстановяване: същото състояние, същите точки; нищо не се начислява при зареждане, изглед или проверка.
        const restored = json(after)
        eq(canon(restored), afterCanon)
        eq(findDominoMatchViolations(restored), [])
        createDominoMatchView(restored, null)
        createDominoStartNextRoundCommand(restored)
        eq(restored.scores, oracle, 'restoring and viewing never score again')
        // Същата команда върху същото състояние преди края е чист преход: повторното прилагане дава едно и също (не удвоява).
        const twiceA = accepted(applyAsRuntime(before, last, { random: seeded(1) }))
        const twiceB = accepted(applyAsRuntime(before, last, { random: seeded(1) }))
        eq(canon(twiceA.state), canon(twiceB.state), 'a pure transition: the same input gives the same result')
        eq(twiceA.state.scores, oracle, 'applying the transition again from the same input never adds twice')
        eq(canon(twiceA.state), afterCanon)
      }
      eq(rounds, session.state.roundNo)
      eq(session.state.scores[session.state.result!.winnerId]! >= target, true)
    }
  }
})

// ── [10] Глобален turnSeq ───────────────────────────────────────────────────

check('[10] глобален turnSeq: строго расте през мача, следващият рунд започва от последния + 1, идентичностите не се повтарят', () => {
  for (const [n, target, seeds] of [[2, 60, 25], [4, 120, 25]] as const) {
    for (let seed = 1; seed <= seeds; seed += 1) {
      const session = new Session(n, seed, { target, keepStates: true })
      session.playMatch()
      const identities = new Set<string>()
      let previousTurnSeq = 0
      const rangeByRound = new Map<number, { min: number; max: number }>()
      let previous: DominoMatchState | null = null
      for (let index = 0; index < session.commands.length; index += 1) {
        const state = session.states[index + 1]!
        const command = session.commands[index]!
        ok(state.turnSeq >= previousTurnSeq, 'the global counter never goes back')
        previousTurnSeq = state.turnSeq
        eq(state.turnSeq, state.round.turnSeq)
        if (command.type === 'start-next-round') {
          eq(state.round.turnSeq, previous!.round.turnSeq + 1, 'the next round starts at the last turnSeq + 1')
          eq(state.round.roundNo, previous!.round.roundNo + 1, 'roundNo grows by one')
        } else {
          const key = `${command.roundNo}:${command.turnSeq}:${command.step}`
          ok(!identities.has(key), `identity ${key} was never used before`)
          identities.add(key)
          const range = rangeByRound.get(command.roundNo as number) ?? { min: Infinity, max: 0 }
          range.min = Math.min(range.min, command.turnSeq as number)
          range.max = Math.max(range.max, command.turnSeq as number)
          rangeByRound.set(command.roundNo as number, range)
        }
        previous = state
      }
      // Диапазоните на рундовете са строго подредени и не се застъпват.
      const rounds = [...rangeByRound.entries()].sort((a, b) => a[0] - b[0])
      eq(rounds.map(([no]) => no), rounds.map((_unused, i) => i + 1), 'rounds are numbered 1, 2, 3, …')
      for (let i = 1; i < rounds.length; i += 1) ok(rounds[i]![1].min > rounds[i - 1]![1].max, 'turnSeq values of different rounds never overlap')
      eq(rounds[0]![1].min, 1, 'the first round starts at 1')
    }
  }
  // Границите на безопасните числа: следващият рунд се побира точно до границата и не повече.
  const limit = DOMINO_MAX_TURN_SEQ - DOMINO_ROUND_TURN_HEADROOM
  for (const [finalTurnSeq, fits] of [[limit - 1, true], [limit, false]] as const) {
    const crafted = craftPause(2, 3, finalTurnSeq)
    eq(findDominoMatchViolations(crafted), [], 'a valid pause state at the numeric limit')
    deepFreeze(crafted)
    const command = createDominoStartNextRoundCommand(crafted)!
    if (fits) {
      const next = accepted(applyAsRuntime(crafted, command, { random: seeded(5) }))
      eq(next.state.round.turnSeq, limit, 'the next round starts exactly at the last allowed value')
      // Рундът на самата граница се играе докрай без изключение.
      let state = next.state
      const rng = makeRng(2)
      while (state.phase === 'round-active') state = accepted(applyAsRuntime(state, nextGameCommand(state, rng), { random: seeded(6) })).state
      ok(state.turnSeq <= DOMINO_MAX_TURN_SEQ, 'the counter stays inside the safe range')
      eq(findDominoMatchViolations(state), [])
    } else {
      throwsEngine(() => applyAsRuntime(crafted, command, { random: seeded(5) }), 'invariant-violation', 'no room for another round')
    }
  }
  // Най-горната допустима стойност на брояча е валидно състояние, но след нея няма място за нов рунд; над нея състоянието е повредено.
  const atMax = shiftTurnSeq(craftPause(2, 3, 500), DOMINO_MAX_TURN_SEQ)
  eq(findDominoMatchViolations(atMax), [], 'the largest allowed counter is a valid state')
  throwsEngine(() => applyAsRuntime(atMax, createDominoStartNextRoundCommand(atMax), { random: seeded(1) }), 'invariant-violation', 'no room left at the maximum')
  ok(findDominoMatchViolations(shiftTurnSeq(craftPause(2, 3, 500), DOMINO_MAX_TURN_SEQ + 1)).length > 0, 'a counter beyond the safe range is invalid')
  ok(findDominoMatchViolations(shiftTurnSeq(craftPause(2, 3, 500), 2 ** 60)).length > 0, 'an unsafe counter is invalid')
  throwsEngine(() => createDominoStartNextRoundCommand(shiftTurnSeq(craftPause(2, 3, 500), DOMINO_MAX_TURN_SEQ + 1)), 'invariant-violation', 'a corrupt counter is refused by every function')
})

/** Същото състояние на пауза с изместен брояч: последният turnSeq на рунда, на мача и на последната приета команда стават `finalTurnSeq`. */
function shiftTurnSeq(state: DominoMatchState, finalTurnSeq: number): DominoMatchState {
  const copy = json(state)
  const delta = finalTurnSeq - copy.round.turnSeq
  copy.round.turnSeq = finalTurnSeq
  copy.turnSeq = finalTurnSeq
  copy.round.lastAccepted!.turnSeq += delta
  return copy
}

/** Пауза след първия рунд, чийто последен turnSeq е точно `finalTurnSeq` (същото раздаване и същите ходове, само с изместен брояч). */
function craftPause(n: 2 | 4, seed: number, finalTurnSeq: number): DominoMatchState {
  const ids = idsFor(n)
  const play = (firstTurnSeq: number): DominoRoundState => {
    let round = startDominoRound({ roundNo: 1, playerIds: ids, starter: { kind: 'opening' }, random: seeded(seed), firstTurnSeq })
    const rng = makeRng(seed * 31)
    while (round.status === 'playing') {
      const options = computeDominoTurnOptions(round)
      const base = { playerId: round.currentPlayerId!, roundNo: 1, turnSeq: round.turnSeq, step: round.step }
      const command = options.kind === 'root' ? { type: 'place', ...base, tile: options.tiles[0]! }
        : options.kind === 'place' ? { type: 'place', ...base, tile: options.moves[0]!.tile, end: options.moves[0]!.end }
          : { type: 'draw', ...base, slotId: (options as { slotIds: string[] }).slotIds[Math.floor(rng() * (options as { slotIds: string[] }).slotIds.length)]! }
      const result = applyDominoRoundCommand(round, command)
      if (result.status !== 'accepted') throw new Error('craftPause: the round engine refused a move')
      round = result.state
    }
    return round
  }
  const measured = play(1)
  const finished = play(finalTurnSeq - (measured.turnSeq - 1))
  eq(finished.turnSeq, finalTurnSeq, 'the crafted round ends on the requested turnSeq')
  const summary = scoreDominoRound(finished)
  const base = startReadyMatch({ matchId: 'craft', playerIds: ids, targetScore: UNLIMITED, random: seeded(seed) })
  const scores = Object.fromEntries(ids.map((id) => [id, summary.result.kind === 'winner' && summary.result.winnerId === id ? summary.result.awardedPoints : 0]))
  const lastRoundAward = summary.result.kind === 'winner'
    ? { playerId: summary.result.winnerId, points: summary.result.awardedPoints, reason: 'winner' }
    : { playerId: null, points: 0, reason: 'tie' }
  // Етап 3Б: паузата започва в момента на последния приет преход и трае roundPauseMs.
  const timing = { kind: 'pause', roundNo: 1, startedAt: base.updatedAt, endsAt: base.updatedAt + base.config.roundPauseMs }
  return { ...json(base), scores, phase: 'round-pause', turnSeq: finished.turnSeq, round: json(finished), lastRound: json(summary), lastRoundAward, timing } as DominoMatchState
}

// ── [11] Команди от предходни рундове ───────────────────────────────────────

check('[11] команди от предходни рундове никога не са валидни в новия: нито с оригинална, нито с подправена идентичност', () => {
  for (const [n, target] of [[2, 70], [4, 130]] as const) {
    let used = 0
    for (let seed = 1; used < 3 && seed < 200; seed += 1) {
      const session = new Session(n, seed, { target, keepStates: true })
      session.playMatch()
      if (session.state.roundNo < 3) continue
      used += 1
      const history = session.commands
        .filter((command) => command.type !== 'start-next-round')
        .map((command) => ({ command, roundNo: command.roundNo as number }))
        .filter((_entry, index) => index % 3 === 0)
      const counter = countingRandom(1)
      const env = { random: counter.source }
      let activeSeen = 0
      for (let index = 0; index < session.states.length; index += 1) {
        const state = session.states[index]!
        if (state.phase === 'round-active') { activeSeen += 1; if (activeSeen % 9 !== 0) continue }
        const before = canon(state)
        for (const { command, roundNo } of history) {
          if (roundNo >= state.roundNo) continue
          const original = rejected(applyAsRuntime(state, command, env), 'old command')
          const expectedReason = state.phase === 'round-active' ? 'wrong-round' : state.phase === 'round-pause' ? 'round-pause' : 'match-finished'
          eq(original.reason, expectedReason, `an old command (${String(command.type)} of round ${roundNo}) on round ${state.roundNo} (${state.phase})`)
          // Подправена: роден номер на рунда с остаряла идентичност на хода.
          const forged = rejected(applyAsRuntime(state, { ...command, roundNo: state.roundNo }, env), 'forged old command')
          eq(forged.reason, state.phase === 'round-active' ? 'stale-command' : state.phase === 'round-pause' ? 'round-pause' : 'match-finished', 'a forged round number with an old turn identity')
        }
        eq(canon(state), before)
      }
      eq(counter.calls(), 0, 'no randomness consumed by refusals')
    }
  }
})

// ── [12] JSON, замразени входове, детерминираност ───────────────────────────

check('[12] JSON без загуба, непроменени (замразени) входове, детерминираност; възстановеният мач се държи еднакво', () => {
  for (const n of [2, 4] as const) {
    for (let seed = 1; seed <= 12; seed += 1) {
      const frozen = new Session(n, seed, { target: n === 2 ? 40 : 90 })
      const plain = new Session(n, seed, { target: n === 2 ? 40 : 90 })
      const restoredFlow = new Session(n, seed, { target: n === 2 ? 40 : 90 })
      let steps = 0
      while (frozen.state.phase !== 'finished') {
        steps += 1
        const isPause = frozen.state.phase === 'round-pause'
        const command = isPause ? createDominoStartNextRoundCommand(frozen.state)! : nextGameCommand(frozen.state, frozen.rng)
        // Замразени вход (състояние и команда) — приема се без грешка и без промяна.
        deepFreeze(frozen.state)
        deepFreeze(command)
        const frozenResult = accepted(applyAsRuntime(frozen.state, command, { random: frozen.random }), 'frozen')
        // Същото върху обикновено копие със същия източник — същият резултат (детерминираност).
        const plainCommand = isPause ? createDominoStartNextRoundCommand(plain.state)! : nextGameCommandFixed(plain.state, command)
        const plainResult = accepted(applyAsRuntime(plain.state, plainCommand, { random: plain.random }), 'plain')
        eq(canon(frozenResult.state), canon(plainResult.state), 'frozen and plain inputs give the same state')
        eq(frozenResult.events, plainResult.events, 'and the same events')
        // Възстановяване от JSON преди прехода — същият резултат.
        const restored = json(restoredFlow.state)
        eq(canon(restored), canon(restoredFlow.state))
        const restoredResult = accepted(applyAsRuntime(restored, plainCommand, { random: restoredFlow.random }), 'restored')
        eq(canon(restoredResult.state), canon(plainResult.state), 'a restored state behaves the same')
        eq(json(frozenResult.state), JSON.parse(JSON.stringify(frozenResult.state)), 'the state survives JSON without loss')
        eq(findDominoMatchViolations(json(frozenResult.state)), [])
        // Резултатът не споделя обекти с входа.
        ok(frozenResult.state.round !== frozen.state.round && frozenResult.state.scores !== frozen.state.scores && frozenResult.state.config !== frozen.state.config && frozenResult.state.playerOrder !== frozen.state.playerOrder, 'no shared top-level objects')
        if (frozen.state.lastRound !== null && frozenResult.state.lastRound !== null && !isPause) ok(frozenResult.state.lastRound !== frozen.state.lastRound, 'no shared summary')
        frozen.state = frozenResult.state
        plain.state = plainResult.state
        restoredFlow.state = restoredResult.state
        // Източникът на случайност трябва да остане синхронен: само системните команди го ползват.
        if (steps > 4000) throw new Error('runner guard')
      }
      eq(canon(frozen.state), canon(plain.state))
      eq(canon(frozen.state), canon(restoredFlow.state))
    }
  }
  // Дълбокото копие е равно на оригинала и не споделя нито един обект с него.
  const original = new Session(4, 6, { target: UNLIMITED })
  original.playRound()
  const copy = cloneDominoMatchState(original.state)
  eq(canon(copy), canon(original.state))
  const sharedObjects: Array<[unknown, unknown]> = [[copy, original.state], [copy.round, original.state.round], [copy.round.hands, original.state.round.hands], [copy.round.hands.ann, original.state.round.hands.ann], [copy.round.chain, original.state.round.chain], [copy.round.chain.tiles, original.state.round.chain.tiles], [copy.scores, original.state.scores], [copy.config, original.state.config], [copy.lastRound, original.state.lastRound], [copy.lastRound!.players, original.state.lastRound!.players], [copy.playerOrder, original.state.playerOrder]]
  for (const [a, b] of sharedObjects) ok(a !== b, 'a deep copy shares no objects')
  // Среда: невалидна среда или източник на случайност е грешка на сървъра, не отказ на команда.
  const pausedForEnv = original.state
  const envCommand = createDominoStartNextRoundCommand(pausedForEnv)
  for (const env of [null, 5, 'x'] as unknown[]) throwsEngine(() => applyAsRuntime(pausedForEnv, envCommand, env as never), 'invalid-input', 'env')
  for (const random of [null, 5, {}, { nextInt: 1 }] as unknown[]) throwsEngine(() => applyAsRuntime(pausedForEnv, envCommand, { random } as never), 'invalid-input', 'random source')
  eq(rejected(applyAsRuntime(pausedForEnv, { type: 'dance' }, {})).reason, 'malformed-command', 'a refused command needs no random source')
  // Събитията на рунда остават сървърни след преминаването през мача: суровата им сериализация се проваля шумно.
  const session = new Session(2, 4, { target: UNLIMITED })
  const events = session.step()
  ok(events.length > 0, 'a move produced events')
  for (const event of events) {
    if (event.type === 'round-scored' || event.type === 'round-pause-started' || event.type === 'match-finished' || event.type === 'round-started') continue
    throwsEngine(() => JSON.stringify(event), 'invalid-input', `raw round event ${event.type} is server-only`)
  }
  const pauseEvents = session.playRound()
  for (const event of pauseEvents) {
    if (event.type === 'round-scored' || event.type === 'round-pause-started') ok(JSON.stringify(event).length > 0, 'a match event is public data')
  }
})

/** Командата на другата сесия (същото състояние, друг RNG): преизчислява се от състоянието, не от RNG, за да е еднаква. */
function nextGameCommandFixed(state: DominoMatchState, template: Obj): Obj {
  return { ...template, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: state.round.step }
}

// ── [13] След приключил мач ─────────────────────────────────────────────────

check('[13] след приключил мач никоя команда няма ефект; крайният резултат не се променя', () => {
  for (const [n, target] of [[2, 30], [4, 60]] as const) {
    for (let seed = 1; seed <= 20; seed += 1) {
      const session = new Session(n, seed, { target })
      session.playMatch()
      const finalState = deepFreeze(json(session.state))
      const before = canon(finalState)
      const counter = countingRandom(1)
      const env = { random: counter.source }
      const lastGame = session.commands.filter((command) => command.type !== 'start-next-round').pop()!
      eq(rejected(applyAsRuntime(finalState, lastGame, env)).reason, 'match-finished', 'the last move again')
      for (const playerId of finalState.playerOrder) {
        const identity = { playerId, roundNo: finalState.roundNo, turnSeq: finalState.turnSeq, step: 0 }
        eq(rejected(applyAsRuntime(finalState, { type: 'place', ...identity, tile: 0 }, env)).reason, 'match-finished')
        eq(rejected(applyAsRuntime(finalState, { type: 'draw', ...identity, slotId: '0123456789abcdef' }, env)).reason, 'match-finished')
        eq(rejected(applyAsRuntime(finalState, { type: 'place', ...identity, roundNo: finalState.roundNo + 1, tile: 0 }, env)).reason, 'match-finished')
      }
      const start = { type: 'start-next-round', roundNo: finalState.roundNo, turnSeq: finalState.turnSeq }
      eq(rejected(applyAsRuntime(finalState, start, env)).reason, 'match-finished', 'the next round is never started')
      eq(rejected(applyAsRuntime(finalState, { ...start, roundNo: finalState.roundNo + 1 }, env)).reason, 'match-finished')
      eq(rejected(applyAsRuntime(finalState, { ...start, roundNo: finalState.roundNo - 1 || 1 }, env)).reason, 'match-finished')
      eq(rejected(applyAsRuntime(finalState, { type: 'dance' }, env)).reason, 'malformed-command', 'malformed stays malformed')
      eq(rejected(applyAsRuntime(finalState, null, env)).reason, 'malformed-command')
      eq(rejected(applyAsRuntime(finalState, { type: 'start-next-round' }, env)).reason, 'malformed-command')
      eq(counter.calls(), 0)
      eq(canon(finalState), before, 'the final result is unchanged')
      eq(finalState.phase, 'finished')
      eq(createDominoStartNextRoundCommand(finalState), null)
      ok(finalState.scores[finalState.result!.winnerId]! >= target, 'the winner reached the target')
      eq(finalState.round.status, 'finished')
    }
  }
})

// ── [14] Защитени изгледи и проекция на събитията ───────────────────────────

const ROUND_VIEW_KEYS = ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer']
const MATCH_VIEW_KEYS = ['initialPlayerCount', 'lastRound', 'lastRoundAward', 'matchId', 'pause', 'phase', 'players', 'result', 'round', 'roundNo', 'scores', 'targetScore', 'timing', 'turnSeconds']
const viewersOf = (state: DominoMatchState): Array<string | null> => [...state.playerOrder, null, 'stranger']

/**
 * Състояние със същата публична картина и същите ръце на играчите в `keep`, но други скрити плочки. При активен рунд — чуждите ръце и
 * купчината; при приключил — само купчината (ръцете са разкрити в обобщението). Null, ако промяната не е възможна или близнакът е невалиден.
 */
function hiddenTwin(state: DominoMatchState, keep: ReadonlyArray<string | null>, rng: () => number): DominoMatchState | null {
  const twin = json(state)
  const owners = state.phase === 'round-active' ? state.playerOrder.filter((id) => !keep.includes(id)) : []
  const pool: number[] = []
  for (const id of owners) pool.push(...state.round.hands[id]!)
  for (const slot of state.round.boneyard) pool.push(slot.tile)
  shuffleInPlace(pool, rng)
  let cursor = 0
  for (const id of owners) twin.round.hands[id] = twin.round.hands[id]!.map(() => pool[cursor++]!)
  for (const slot of twin.round.boneyard) slot.tile = pool[cursor++]!
  if (canon(twin) === canon(state)) return null
  return findDominoMatchViolations(twin).length === 0 ? twin : null
}

check('[14] изглед: правилни полета във всяка фаза за всеки зрител; обобщение само за приключил рунд; близнаци; без изтичане на новите ръце', () => {
  const rng = makeRng(14)
  let twins = 0
  const phasesSeen = new Set<string>()
  for (const [n, target] of [[2, 45], [4, 90]] as const) {
    for (let seed = 1; seed <= 12; seed += 1) {
      const session = new Session(n, seed, { target, keepStates: true })
      session.playMatch()
      for (const [index, state] of session.states.entries()) {
        phasesSeen.add(`${state.phase}${state.roundNo >= 2 ? '+' : ''}`)
        const sampled = index % 7 === 0 || state.phase !== 'round-active'
        if (!sampled) continue
        const before = canon(state)
        for (const viewer of viewersOf(state)) {
          const view = createDominoMatchView(state, viewer)
          eq(Object.keys(view).sort(), MATCH_VIEW_KEYS)
          eq(Object.keys(view.round).sort(), ROUND_VIEW_KEYS, 'the round view has only the whitelisted fields')
          eq(view.matchId, state.matchId)
          eq(view.phase, state.phase)
          eq(view.roundNo, state.roundNo)
          eq(view.targetScore, state.config.targetScore)
          eq(view.initialPlayerCount, n)
          eq(view.scores, state.playerOrder.map((playerId) => ({ playerId, score: state.scores[playerId]! })))
          eq(json(view), view, 'the view is plain JSON')
          const isPlayer = viewer !== null && state.playerOrder.includes(viewer)
          eq(view.round.viewer, { playerId: isPlayer ? viewer : null, role: isPlayer ? 'player' : 'spectator' })
          if (isPlayer) eq(view.round.own!.hand, state.round.hands[viewer!], 'a player sees his own tiles')
          else eq(view.round.own, null, 'a spectator has no hand')
          // Само рунд, който е приключил, разкрива оставащите ръце — и то през обобщението.
          if (state.phase === 'round-active') {
            eq(view.lastRound, null, 'no summary while a round is being played, not even the previous one')
            eq(view.pause, null)
            eq(view.result, null)
          } else {
            eq(view.lastRound, state.lastRound)
            ok(view.lastRound !== state.lastRound && view.lastRound!.players[0]!.tiles !== state.lastRound!.players[0]!.tiles, 'no shared summary objects')
            if (state.phase === 'round-pause') {
              eq(view.pause, { roundNo: state.round.roundNo, durationMs: 5000, nextStarterId: state.lastRound!.nextStarter.playerId })
              eq(view.result, null)
            } else {
              eq(view.pause, null)
              eq(view.result, state.result)
            }
          }
          // Нито стойност на скрита плочка, нито идентификатор на скрита позиция, освен собствените действия.
          const text = JSON.stringify(view)
          const slotIds = new Set(text.match(/[0-9a-f]{16}/g) ?? [])
          const ownSlots = new Set(view.round.own?.actions.draw?.slotIds ?? [])
          ok([...slotIds].every((slot) => ownSlots.has(slot)), 'only the mover\'s own draw positions are visible')
          if (!isPlayer || state.round.currentPlayerId !== viewer) ok(slotIds.size === 0, 'no positions for anyone but the player on turn')
          for (const forbidden of ['starterId', 'mandatoryTile', 'lastAccepted', 'boneyard"']) ok(view.round && !Object.keys(view.round).includes(forbidden), `no ${forbidden}`)
          // Близнаци.
          const twin = hiddenTwin(state, [viewer], rng)
          if (twin !== null) {
            twins += 1
            eq(canon(createDominoMatchView(twin, viewer)), canon(view), `the view of ${String(viewer)} depends on hidden tiles (${state.phase})`)
          }
        }
        eq(canon(state), before, 'creating views changes nothing')
      }
    }
  }
  ok(twins > 400, `${twins} hidden twins were compared`)
  for (const key of ['round-active', 'round-active+', 'round-pause', 'round-pause+', 'finished+']) ok(phasesSeen.has(key), `the phase ${key} was viewed`)
  // След ново раздаване новите ръце са защитени: изгледът на нов рунд не носи нищо от старото обобщение.
  const session = new Session(4, 3, { target: UNLIMITED })
  session.playRound()
  const pause = session.state
  const pauseView = createDominoMatchView(pause, null)
  ok(pauseView.lastRound !== null && pauseView.lastRound.players.length === 4, 'the pause reveals the remaining hands of the finished round')
  session.startNext()
  const fresh = createDominoMatchView(session.state, 'ann')
  eq(fresh.lastRound, null)
  const freshText = JSON.stringify(createDominoMatchView(session.state, null))
  for (const key of ['endReason', 'nextStarter', 'awardedPoints', 'tiedPlayerIds', 'pips', 'repeat-starter']) ok(!freshText.includes(key), `a new round view does not carry the old summary (${key})`)
  const slotText = freshText.match(/[0-9a-f]{16}/g)
  ok(slotText === null, 'no positions for a spectator')
  eq(fresh.round.own!.hand, session.state.round.hands.ann, 'only the new own hand')
})

check('[14б] проекция на събитията: сървърните събития не са публичен протокол; чуждото теглене не носи плочка; събитията на мача са публични', () => {
  let drawn = 0
  let scored = 0
  for (const [n, target] of [[2, 40], [4, 80]] as const) {
    for (let seed = 1; seed <= 10; seed += 1) {
      const session = new Session(n, seed, { target })
      session.playMatch()
      for (const events of session.eventLog) {
        for (const viewer of [...idsFor(n), null, 'stranger']) {
          const projected = projectDominoMatchEvents(events, viewer, session.state)
          eq(projected.length, events.length)
          eq(json(projected), projected, 'projected events are plain JSON')
          for (const [index, view] of projected.entries()) {
            const raw = events[index]!
            eq(view.type, raw.type)
            if (raw.type === 'tile-drawn') {
              drawn += 1
              const own = viewer === raw.playerId
              eq('tile' in view, own, 'only the drawing player sees the tile')
              eq('slotId' in view, own, 'and the position id')
              if (!own) eq(Object.keys(view).sort(), ['boneyardCount', 'handCount', 'playerId', 'slotIndex', 'type'])
            }
            if (raw.type === 'round-scored' && view.type === 'round-scored') {
              scored += 1
              eq(view.summary, raw.summary)
              ok(view.summary !== raw.summary && view.scores !== raw.scores, 'no shared objects with the raw event')
              eq(Object.keys(view).sort(), ['award', 'scores', 'summary', 'type'])
            }
            if (raw.type === 'match-finished') eq(Object.keys(view).sort(), ['reason', 'scores', 'type', 'winnerControlledByBot', 'winnerId'])
          }
        }
        // Суровите събития на рунда не се изпращат: сериализацията им се проваля, а събитията на мача са публични.
        for (const event of events) {
          if (event.type === 'round-scored' || event.type === 'round-pause-started' || event.type === 'match-finished' || event.type === 'round-started') ok(JSON.stringify(event).length > 2, 'public match event')
          else throwsEngine(() => JSON.stringify(event), 'invalid-input', 'raw round event')
        }
      }
    }
  }
  ok(drawn > 100 && scored > 40, `${drawn} draws and ${scored} scored rounds were projected`)
  throwsEngine(() => projectDominoMatchEvents([{ type: 'nope' } as unknown as DominoMatchEvent], null, startReadyMatch({ matchId: 'x', playerIds: ['ann', 'bob'], random: seeded(1) })), 'invalid-input', 'unknown event type')
})

// ── [15] Повредени състояния ────────────────────────────────────────────────

type Kind = 'round1-start' | 'round1-mid' | 'round2-start' | 'pause' | 'pause-tie-or-later' | 'finished'

function sampleStates(): Array<{ kind: Kind; state: DominoMatchState }> {
  const result: Array<{ kind: Kind; state: DominoMatchState }> = []
  const first = new Session(4, 7, { target: 100, keepStates: true })
  result.push({ kind: 'round1-start', state: first.state })
  for (let i = 0; i < 9; i += 1) first.step()
  result.push({ kind: 'round1-mid', state: first.state })
  while (first.state.phase === 'round-active') first.step()
  if (first.state.phase !== 'round-pause') throw new Error('sample: expected a pause')
  result.push({ kind: 'pause', state: first.state })
  first.startNext()
  result.push({ kind: 'round2-start', state: first.state })
  first.playRound()
  result.push({ kind: 'pause-tie-or-later', state: first.state })
  const two = new Session(2, 5, { target: 50 })
  two.playMatch()
  result.push({ kind: 'finished', state: two.state })
  return result
}

/** Всички единични промени на листа и структурата на JSON състояние. */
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
    if (path.length === 0) continue
    const label = path.join('.')
    const parentPath = path.slice(0, -1)
    const key = path[path.length - 1]!
    const original = get(state, path)
    const variants: unknown[] = []
    if (typeof original === 'number') variants.push(original + 1, original - 1, 0, -1, 2 ** 53, original + 0.5, '5', null)
    else if (typeof original === 'string') {
      variants.push('', `${original}x`, 'ghost', 5, null)
      // Валидни, но други стойности: друг участник и друг идентификатор на позиция в купчината.
      for (const id of PLAYER_IDS) if (id !== original) variants.push(id)
      if (/^[0-9a-f]{16}$/.test(original)) variants.push('0123456789abcdef', 'fedcba9876543210')
    }
    else if (original === null) variants.push(0, 'x', {}, [])
    else if (Array.isArray(original)) variants.push(null, 'x', {}, original.slice(0, -1), [...original, original[0] ?? 0])
    else if (typeof original === 'object') variants.push(null, 'x', [], {}, { ...(original as Obj), __extra: 1 })
    for (const variant of variants) {
      if (JSON.stringify(variant) === JSON.stringify(original)) continue
      const mutated = json(state)
      const parent = get(mutated, parentPath) as Obj
      parent[key as string] = variant
      yield { path: `${label} -> ${JSON.stringify(variant)?.slice(0, 40)}`, mutated }
    }
    // Изтриване на поле (не на елемент на масив: там има отделен вариант).
    if (!Array.isArray(get(state, parentPath))) {
      const mutated = json(state)
      delete (get(mutated, parentPath) as Obj)[key as string]
      yield { path: `${label} -> <deleted>`, mutated }
    }
  }
}

/** Единичните промени, които са неизбежни — фактите, които не могат да се възстановят от компактния snapshot. */
const UNAVOIDABLE: Array<{ name: string; pattern: RegExp }> = [
  { name: 'matchId (всеки валиден идентификатор)', pattern: /^matchId -> "/ },
  { name: 'config.roundPauseMs (всяка валидна пауза)', pattern: /^config\.roundPauseMs -> / },
  { name: 'config.dealMs (всяко валидно раздаване, когато раздаването е минало)', pattern: /^config\.dealMs -> / },
  { name: 'updatedAt (само долна граница: не по-рано от началото на срока)', pattern: /^updatedAt -> / },
  { name: 'config.targetScore (всяка цел, която е съгласувана с точките)', pattern: /^config\.targetScore -> / },
  { name: 'scores.* (точките на играч, чиито точки не са определени от последния рунд)', pattern: /^scores\.[^.]+ -> / },
  { name: 'round.boneyard.*.slotId (непрозрачен идентификатор)', pattern: /^round\.boneyard\.\d+\.slotId -> / },
  { name: 'round.lastAccepted.step (само горна граница)', pattern: /^round\.lastAccepted\.step -> / },
  { name: 'round.starterId (рунд 1 след първата плочка)', pattern: /^round\.starterId -> / },
  { name: 'lastRound.starterId / lastRound.players.*.tiles (обобщение на минал рунд, докато тече нов)', pattern: /^lastRound\.(starterId|players\.\d+\.tiles\.\d+) -> / },
]

check('[15] повредени състояния: целеви повреди с точния код; матрица от единични промени; всички функции отказват повредено състояние', () => {
  const states = sampleStates()
  for (const { kind, state } of states) eq(findDominoMatchViolations(state), [], `${kind}: the real state is valid`)
  const [round1Start, round1Mid, pause, round2Start, laterPause, finished] = states.map((entry) => entry.state) as [DominoMatchState, DominoMatchState, DominoMatchState, DominoMatchState, DominoMatchState, DominoMatchState]
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => {
    const copy = json(state) as Loose
    edit(copy)
    return copy
  }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }

  // Структура.
  for (const bad of [null, undefined, 5, 'x', [], true]) eq(codes(bad), ['match-structure'], 'not an object')
  expectCode(mutate(pause, (s) => { delete s.result }), 'match-structure', 'missing field')
  expectCode(mutate(pause, (s) => { s.extra = 1 }), 'match-structure', 'unexpected field')
  expectCode(mutate(pause, (s) => { s.formatVersion = 2 }), 'match-structure', 'format version')
  expectCode(mutate(pause, (s) => { s.matchId = '' }), 'match-structure', 'empty match id')
  // Участници и конфигурация.
  expectCode(mutate(pause, (s) => { s.playerOrder = ['ann', 'bob', 'cid'] }), 'match-players', 'three players')
  expectCode(mutate(pause, (s) => { s.playerOrder = ['ann', 'ann', 'cid', 'dan'] }), 'match-players', 'duplicate player')
  expectCode(mutate(pause, (s) => { s.initialPlayerCount = 2 }), 'match-players', 'initial player count')
  expectCode(mutate(pause, (s) => { s.playerOrder = ['bob', 'ann', 'cid', 'dan'] }), 'match-round', 'a different order than the round')
  expectCode(mutate(pause, (s) => { s.config.targetScore = 0 }), 'match-config', 'target 0')
  expectCode(mutate(pause, (s) => { s.config.targetScore = 1.5 }), 'match-config', 'target 1.5')
  expectCode(mutate(pause, (s) => { s.config.roundPauseMs = -5 }), 'match-config', 'negative pause')
  expectCode(mutate(pause, (s) => { delete s.config.roundPauseMs }), 'match-config', 'missing pause')
  // Точки.
  expectCode(mutate(pause, (s) => { s.scores.ann = -1 }), 'match-scores', 'negative score')
  expectCode(mutate(pause, (s) => { s.scores.ann = 1.5 }), 'match-scores', 'fractional score')
  expectCode(mutate(pause, (s) => { delete s.scores.ann }), 'match-scores', 'missing score')
  expectCode(mutate(pause, (s) => { s.scores.zed = 0 }), 'match-scores', 'extra score')
  expectCode(mutate(pause, (s) => { s.scores.bob = s.config.targetScore }), 'match-scores', 'target reached before the end')
  expectCode(mutate(pause, (s) => { s.scores.ann = 2 ** 53 }), 'match-scores', 'unsafe score')
  const winnerOfPause = (pause.lastRound!.result as { winnerId?: string }).winnerId
  if (winnerOfPause !== undefined) expectCode(mutate(pause, (s) => { s.scores[winnerOfPause] = 0 }), 'match-scores', 'the points of the last round are not included')
  // Фаза, рунд, номера.
  expectCode(mutate(pause, (s) => { s.phase = 'round-active' }), 'match-phase', 'phase active but the round is finished')
  expectCode(mutate(round2Start, (s) => { s.phase = 'round-pause' }), 'match-phase', 'phase pause but the round is playing')
  expectCode(mutate(pause, (s) => { s.phase = 'sleeping' }), 'match-phase', 'unknown phase')
  expectCode(mutate(pause, (s) => { s.roundNo = 9 }), 'match-round', 'round number')
  expectCode(mutate(pause, (s) => { s.turnSeq = s.turnSeq + 1 }), 'match-round', 'turn counter')
  expectCode(mutate(round2Start, (s) => { s.round.mandatoryTile = s.round.hands[s.round.starterId][0] }), 'match-round', 'a mandatory tile in round 2')
  expectCode(mutate(round1Start, (s) => {
    const starter = s.round.starterId as string
    const other = (s.playerOrder as string[]).find((id) => id !== starter)!
    const hands = s.round.hands as Record<string, number[]>
    const at = hands[starter]!.indexOf(s.round.mandatoryTile as number)
    const taken = hands[other]![0]!
    hands[other]![0] = hands[starter]![at]!
    hands[starter]![at] = taken
  }), 'match-round', 'the opening tile moved to another player: the opening no longer matches')
  expectCode(mutate(round1Start, (s) => { s.round.starterId = (s.playerOrder as string[]).find((id) => id !== s.round.starterId) }), 'match-round', 'a wrong first starter')
  expectCode(mutate(round2Start, (s) => { s.round.starterId = (s.playerOrder as string[]).find((id) => id !== s.round.starterId) }), 'match-round', 'a starter other than the planned one')
  // Обобщение.
  expectCode(mutate(round1Start, (s) => { s.lastRound = json(pause.lastRound) }), 'match-summary', 'a summary before the first round ended')
  expectCode(mutate(pause, (s) => { s.lastRound = null }), 'match-summary', 'a pause without a summary')
  expectCode(mutate(round2Start, (s) => { s.lastRound = null }), 'match-summary', 'round 2 without the previous summary')
  expectCode(mutate(round2Start, (s) => { s.lastRound.roundNo = 7 }), 'match-summary', 'the summary of another round')
  expectCode(mutate(pause, (s) => { s.lastRound.roundNo = s.lastRound.roundNo + 1 }), 'match-summary', 'the pause summary is not that of the round')
  expectCode(mutate(laterPause, (s) => { s.lastRound = json(pause.lastRound) }), 'match-summary', 'a summary of a different round')
  if (pause.lastRound!.result.kind === 'winner') expectCode(mutate(pause, (s) => { s.lastRound.result.awardedPoints += 1 }), 'match-summary', 'wrong awarded points')
  // Резултат и край.
  expectCode(mutate(pause, (s) => { s.result = { winnerId: 'ann', reason: 'target', winnerControlledByBot: false } }), 'match-result', 'a result before the end')
  expectCode(mutate(finished, (s) => { s.result = null }), 'match-result', 'a finished match without a winner')
  expectCode(mutate(finished, (s) => { s.result = { winnerId: 'ghost', reason: 'target', winnerControlledByBot: false } }), 'match-result', 'an unknown winner')
  expectCode(mutate(finished, (s) => { s.result.reason = 'last-remaining' }), 'match-result', 'an unsupported reason')
  expectCode(mutate(finished, (s) => { const other = s.playerOrder.find((id: string) => id !== s.result.winnerId)!; s.result = { winnerId: other, reason: 'target', winnerControlledByBot: false } }), 'match-result', 'the wrong winner')
  expectCode(mutate(finished, (s) => { const w = s.result.winnerId as string; s.scores[w] = s.config.targetScore - 1 }), 'match-result', 'the winner has not reached the target')
  expectCode(mutate(finished, (s) => { const w = s.result.winnerId as string; const other = s.playerOrder.find((id: string) => id !== w)!; s.scores[other] = s.config.targetScore }), 'match-result', 'two players reached the target')
  expectCode(mutate(finished, (s) => { const w = s.result.winnerId as string; s.scores[w] = s.scores[w] + 500 }), 'match-result', 'a score that implies the target was reached earlier')
  expectCode(mutate(finished, (s) => { s.phase = 'round-pause' }), 'match-result', 'a result on an unfinished match')
  // Вложеният рунд.
  expectCode(mutate(round1Mid, (s) => { s.round.turnSeq = 99 }), 'match-round', 'a broken round')
  expectCode(mutate(round1Mid, (s) => { s.round.hands.ann.pop() }), 'match-round', 'a missing tile')

  // Всички функции отказват повредено състояние (не го „поправят“ тихо).
  const corrupt = mutate(pause, (s) => { s.phase = 'round-active' }) as DominoMatchState
  const goodCommand = { type: 'start-next-round', roundNo: pause.round.roundNo, turnSeq: pause.round.turnSeq }
  throwsEngine(() => applyAsRuntime(corrupt, goodCommand, { random: seeded(1) }), 'invariant-violation', 'apply on a corrupt state')
  throwsEngine(() => applyAsRuntime(corrupt, null), 'invariant-violation', 'even a malformed command on a corrupt state')
  throwsEngine(() => createDominoMatchView(corrupt, 'ann'), 'invariant-violation', 'view of a corrupt state')
  throwsEngine(() => createDominoStartNextRoundCommand(corrupt), 'invariant-violation', 'next-round command of a corrupt state')
  throwsEngine(() => assertDominoMatchState(corrupt), 'invariant-violation', 'assert')
  throwsEngine(() => assertDominoMatchState(null), 'invariant-violation', 'assert null')
  eq(findDominoMatchViolations(new Proxy({}, { get() { throw new Error('boom') }, ownKeys() { throw new Error('boom') } })).length > 0, true, 'an unreadable value is a violation, not an exception')

  // Матрица: всяка единична промяна на всяко поле на реално състояние се хваща, освен изброените неизбежни класове.
  const survivors = new Map<string, number>()
  const unknown: string[] = []
  let total = 0
  let caught = 0
  for (const { kind, state } of states) {
    for (const { path, mutated } of mutations(json(state) as unknown as Obj)) {
      total += 1
      if (findDominoMatchViolations(mutated).length > 0) { caught += 1; continue }
      const known = UNAVOIDABLE.find((entry) => entry.pattern.test(path))
      if (known === undefined) { unknown.push(`${kind}: ${path}`); continue }
      if (known.name.startsWith('round.starterId')) ok(kind === 'round1-mid', `${kind}: only round 1 after the first tile cannot derive the starter`)
      if (known.name.startsWith('lastRound.')) ok(kind === 'round2-start', `${kind}: only a running round keeps a summary that nothing derives`)
      survivors.set(known.name, (survivors.get(known.name) ?? 0) + 1)
    }
  }
  if (unknown.length > 0) throw new Error(`${unknown.length} mutations passed the validator without being a known class: ${[...new Set(unknown.map((entry) => entry.replace(/.d+/g, '.#').replace(/ -> .*$/, '')))].slice(0, 40).join(' | ')}`)
  ok(caught > 5000 && caught / total > 0.9, `${caught} of ${total} single mutations were caught`)
  console.log(`        мутации: ${total}, хванати ${caught}; преминали само от неизбежните класове: ${[...survivors.entries()].map(([name, count]) => `${name} ${count}`).join(' · ')}`)
})

// ── [16] Компактност ────────────────────────────────────────────────────────

function jsonShape(value: unknown): { nodes: number; maxArray: number; paths: string[] } {
  let nodes = 0
  let maxArray = 0
  const paths = new Set<string>()
  const walk = (inner: unknown, path: string): void => {
    nodes += 1
    paths.add(path)
    if (Array.isArray(inner)) { maxArray = Math.max(maxArray, inner.length); inner.forEach((item) => walk(item, `${path}[]`)) } else if (inner !== null && typeof inner === 'object') {
      for (const key of Object.keys(inner)) walk((inner as Obj)[key], `${path}.${key}`)
    }
  }
  walk(value, 'state')
  return { nodes, maxArray, paths: [...paths] }
}

check('[16] компактност: състоянието не расте с броя изиграни рундове (няма история на рундове и команди)', () => {
  for (const n of [2, 4] as const) {
    const session = new Session(n, 77 + n, { target: n === 2 ? 4000 : 9000 })
    const sizes: number[] = []
    const nodes: number[] = []
    const allPaths = new Set<string>()
    let maxArray = 0
    let roundsPlayed = 0
    while (roundsPlayed < 160 && session.state.phase !== 'finished') {
      if (session.state.phase === 'round-active') session.playRound()
      else { roundsPlayed += 1; session.startNext() }
      const shape = jsonShape(session.state)
      sizes.push(bytesOf(session.state))
      nodes.push(shape.nodes)
      maxArray = Math.max(maxArray, shape.maxArray)
      for (const path of shape.paths) allPaths.add(path)
    }
    ok(roundsPlayed >= 150, `n=${n}: ${roundsPlayed} rounds were played`)
    ok(allPaths.size < 160, `a bounded set of fields over all rounds (${allPaths.size})`)
    ok([...allPaths].every((path) => !/\.\d+(\.|$|\[)/.test(path)), 'no field is named after a round or a command number')
    ok(maxArray <= 28, `the longest list stays within the tile set (${maxArray})`)
    const head = nodes.slice(0, 20)
    const tail = nodes.slice(-20)
    ok(Math.max(...tail) <= Math.max(...head) * 1.5, `the number of data nodes does not grow (first ${Math.max(...head)}, last ${Math.max(...tail)})`)
    const headBytes = stats(sizes.slice(0, 40)).mean
    const tailBytes = stats(sizes.slice(-40)).mean
    ok(tailBytes < headBytes * 1.25, `the size does not grow with rounds (${headBytes.toFixed(0)} → ${tailBytes.toFixed(0)} bytes)`)
    ok(Math.max(...sizes) < 4096, `the state stays small: ${Math.max(...sizes)} bytes`)
    eq(findDominoMatchViolations(session.state), [])
    ok(session.state.roundNo > 150, 'no artificial limit on rounds')
    console.log(`        n=${n}: ${session.state.roundNo} рунда, най-голямо състояние ${Math.max(...sizes)} байта, средно в началото ${headBytes.toFixed(0)}, в края ${tailBytes.toFixed(0)}, най-дълъг списък ${maxArray}`)
  }
})

// ── [17] Симулации на цели мачове ───────────────────────────────────────────

type SimResult = { rounds: number; ties: number; blocked: number; lastTile: number; commands: number; maxBytes: number; overshoot: number; winnerScore: number }

function simulateMatch(n: 2 | 4, seed: number): SimResult {
  const ids = idsFor(n)
  const random = seeded(seed)
  const rng = makeRng(seed * 104729 + n)
  let state = startReadyMatch({ matchId: `sim-${n}-${seed}`, playerIds: ids, random })
  const target = n === 2 ? 50 : 100
  eq(state.config.targetScore, target)
  const oracle: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]))
  const result: SimResult = { rounds: 0, ties: 0, blocked: 0, lastTile: 0, commands: 0, maxBytes: bytesOf(state), overshoot: 0, winnerScore: 0 }
  const opening = oracleOpening(state.round.hands)
  eq([state.round.starterId, state.round.mandatoryTile], [opening.playerId, opening.tile], 'oracle opening')
  let expectedStarter = opening.playerId
  let roundNo = 1
  let lastFinalTurnSeq = 0
  let finished = false
  for (let guard = 0; guard < 200000 && !finished; guard += 1) {
    if (state.phase === 'round-active') {
      const command = nextGameCommand(state, rng)
      const outcome = applyAsRuntime(state, command, { random })
      if (outcome.status !== 'accepted') throw new Error(`n=${n} seed=${seed}: rejected ${outcome.reason}`)
      result.commands += 1
      if (outcome.state.turnSeq < state.turnSeq) throw new Error('turnSeq went back')
      if (outcome.state.round.status === 'playing') {
        if (canon(outcome.state.scores) !== canon(oracle)) throw new Error('scores changed during a round')
        state = outcome.state
        continue
      }
      // Рундът приключи: сравнение с независимия оракул.
      const round = outcome.state.round
      const expected = oracleRound(round)
      if (expected.kind === 'winner') oracle[expected.winnerId] = oracle[expected.winnerId]! + expected.points
      if (canon(outcome.state.scores) !== canon(oracle)) throw new Error(`n=${n} seed=${seed} round ${roundNo}: scores ${canon(outcome.state.scores)} differ from the oracle ${canon(oracle)}`)
      const reached = expected.kind === 'winner' && oracle[expected.winnerId]! >= target
      if (outcome.state.phase !== (reached ? 'finished' : 'round-pause')) throw new Error(`n=${n} seed=${seed} round ${roundNo}: phase ${outcome.state.phase}`)
      const summary = outcome.state.lastRound!
      if (summary.result.kind !== expected.kind || summary.result.awardedPoints !== expected.points) throw new Error(`n=${n} seed=${seed} round ${roundNo}: summary differs from the oracle`)
      expectedStarter = expected.kind === 'winner' ? expected.winnerId : round.starterId
      if (summary.nextStarter.playerId !== expectedStarter) throw new Error('next starter differs from the oracle')
      const types = outcome.events.map((event) => event.type)
      if (types.filter((type) => type === 'round-scored').length !== 1 || types[types.length - 1] !== (reached ? 'match-finished' : 'round-pause-started')) throw new Error(`events ${types.join(',')}`)
      lastFinalTurnSeq = round.turnSeq
      result.rounds += 1
      if (expected.kind === 'tie') result.ties += 1
      if (round.end!.reason === 'blocked') result.blocked += 1
      else result.lastTile += 1
      state = outcome.state
      result.maxBytes = Math.max(result.maxBytes, bytesOf(state))
      if (reached) {
        finished = true
        if (state.result === null || state.result.winnerId !== (expected as { winnerId: string }).winnerId || state.result.reason !== 'target') throw new Error('wrong match result')
        const others = ids.filter((id) => id !== state.result!.winnerId)
        if (others.some((id) => oracle[id]! >= target)) throw new Error('more than one player reached the target')
        result.winnerScore = oracle[state.result.winnerId]!
        result.overshoot = result.winnerScore - target
      }
      continue
    }
    if (state.phase === 'round-pause') {
      const command = createDominoStartNextRoundCommand(state)!
      const outcome = accepted(applyAsRuntime(state, command, { random }))
      const next = outcome.state
      roundNo += 1
      if (next.roundNo !== roundNo || next.round.roundNo !== roundNo) throw new Error('round number')
      if (next.round.turnSeq !== lastFinalTurnSeq + 1) throw new Error('the next round must start at the last turnSeq + 1')
      if (next.round.starterId !== expectedStarter || next.round.mandatoryTile !== null || next.round.currentPlayerId !== expectedStarter) throw new Error('wrong starter of the next round')
      if (canon(next.scores) !== canon(oracle)) throw new Error('scores changed at the start of a round')
      if (canon(allDealtTiles(next.round)) !== canon(FULL_SET)) throw new Error('the next round is not a full deal')
      if (!ids.every((id) => next.round.hands[id]!.length === 7) || next.round.boneyard.length !== (n === 2 ? 14 : 0)) throw new Error('hand sizes')
      if (next.round.chain.ends !== null) throw new Error('a new chain must be empty')
      if (outcome.events.length !== 1 || outcome.events[0]!.type !== 'round-started') throw new Error('round-started event')
      state = next
      continue
    }
    throw new Error('unexpected phase')
  }
  if (!finished) throw new Error(`n=${n} seed=${seed}: the match did not finish (runner guard)`)
  // След края нищо няма ефект.
  const finalCanon = canon(state)
  const any = state.playerOrder[0]!
  if (applyAsRuntime(state, { type: 'place', playerId: any, roundNo: state.roundNo, turnSeq: state.turnSeq, step: 0, tile: 0 }).status !== 'rejected') throw new Error('a command was accepted after the end')
  if (applyAsRuntime(state, { type: 'start-next-round', roundNo: state.roundNo, turnSeq: state.turnSeq }).status !== 'rejected') throw new Error('a round started after the end')
  if (canon(state) !== finalCanon) throw new Error('the final state changed')
  if (findDominoMatchViolations(json(state)).length > 0) throw new Error('the final state is invalid')
  return result
}

check('[17] 2000 пълни мача (1000 с двама, 1000 с четирима) срещу независим оракул: точки, победител, следващ започващ, пълно раздаване, turnSeq', () => {
  const summary = (label: string, results: SimResult[]): void => {
    const rounds = stats(results.map((r) => r.rounds))
    const commands = results.reduce((sum, r) => sum + r.commands, 0)
    const ties = results.reduce((sum, r) => sum + r.ties, 0)
    const totalRounds = results.reduce((sum, r) => sum + r.rounds, 0)
    const over = results.filter((r) => r.overshoot > 0).length
    console.log(`        ${label}: мачове ${results.length} (приключили ${results.length}), рундове средно ${rounds.mean.toFixed(2)}, медиана ${rounds.median}, p95 ${rounds.p95}, най-много ${rounds.max}, най-малко ${rounds.min}`)
    console.log(`          равенства ${ties} от ${totalRounds} рунда (${((100 * ties) / totalRounds).toFixed(2)} %), блокирани ${results.reduce((s, r) => s + r.blocked, 0)}, с последна плочка ${results.reduce((s, r) => s + r.lastTile, 0)}, команди ${commands}`)
    console.log(`          победа над целта ${over} мача (най-много +${Math.max(...results.map((r) => r.overshoot))}), точно на целта ${results.filter((r) => r.overshoot === 0).length}, най-голямо състояние ${Math.max(...results.map((r) => r.maxBytes))} байта`)
  }
  const all: SimResult[] = []
  for (const n of [2, 4] as const) {
    const results: SimResult[] = []
    for (let seed = 1; seed <= 1000; seed += 1) results.push(simulateMatch(n, seed))
    eq(results.length, 1000)
    ok(results.every((r) => r.rounds >= 1), 'every match finished with at least one round')
    ok(results.some((r) => r.ties > 0), `n=${n}: ties were exercised`)
    ok(results.some((r) => r.overshoot > 0), 'wins above the target were exercised')
    ok(results.some((r) => r.blocked > 0) && results.some((r) => r.lastTile > 0), 'both round endings were exercised')
    ok(results.some((r) => r.rounds >= 4), 'multi-round matches were exercised')
    summary(`${n} играчи`, results)
    all.push(...results)
  }
  eq(all.length, 2000)
  console.log(`        общо: ${all.length} мача, ${all.reduce((s, r) => s + r.rounds, 0)} рунда, ${all.reduce((s, r) => s + r.commands, 0)} игрови команди, най-голямо състояние ${Math.max(...all.map((r) => r.maxBytes))} байта`)
  console.log('        (симулациите не доказват реалната продължителност на мачовете в минути)')
})

// ── [18] Изолация и документация ────────────────────────────────────────────

check('[18] модулите са само вътрешна чиста логика (без часовник, таймери, мрежа, база, други игри); документацията описва Етап 2Б', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const files = ['dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts']
  const present = readdirSync(engineDir)
  for (const file of files) ok(present.includes(file), `${file} exists`)
  for (const file of files) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.length > 0 && imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js') && present.includes(`${specifier.slice(2, -3)}.ts`)), `${file}: only local imports (${imports.join(', ')})`)
    const code = source.replace(/\/\/.*$/gm, '')
    ok(!/\b(Date|WebSocket|sqlite|Svara|Belot|Ludo|belot|svara|ludo|setTimeout|setInterval|require|process|console|Math\.random|performance|crypto)\b/.test(code), `${file}: no clock, timers, socket, database, other game or own randomness`)
    ok(!/\bimport\s*\(/.test(source), `${file}: no dynamic import`)
    ok(!/\b(fetch|XMLHttpRequest|Worker)\b/.test(code), `${file}: no network`)
  }
  const commands = readFileSync(join(engineDir, 'dominoMatchCommands.ts'), 'utf8')
  ok(commands.includes('applyDominoRoundCommand') && commands.includes('scoreDominoRound') && commands.includes('startDominoRound'), 'the match reuses the round engine, the scoring and the dealer')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 2Б', 'dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts', 'startDominoMatch', 'applyDominoMatchCommand', 'start-next-round', 'round-pause', 'check:domino-engine-stage2b', 'точно веднъж', 'firstTurnSeq', 'компактния snapshot']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

void findDominoRoundViolations
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 2B: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

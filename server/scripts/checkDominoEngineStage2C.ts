/**
 * checkDominoEngineStage2C — Етап 2В на Домино: доброволно напускане, довършване на рунда от бот, елиминиране, продължаване с трима и
 * двама участници, победа на последния останал, започващ след елиминиране, защитени изгледи и инварианти (чиста логика).
 *
 *   [1]  Начално състояние: всички 'active'; формат; състояние без статуси е повредено
 *   [2]  Напускане при двама: мачът приключва веднага; без точкуване на недовършен рунд; в рунд, в пауза, в късен рунд
 *   [3]  Напускане при четирима в рунд: 'leaving'; ръката, веригата, купчината и редът остават; ботът довършва ходовете му (еквивалентно на човешки ход)
 *   [4]  Напускане на играч на ход, извън хода и по време на теглене (след теглене стъпката се запазва)
 *   [5]  Довършване на рунда от бота, елиминиране след рунда, продължаване с трима и с двама (раздаване 7/7 и 7/14; цел и ред непроменени)
 *   [6]  Всички редове на напускане при двама и при четирима × момент (начало / среда / пауза): последният останал печели
 *   [7]  Едновременни и повторени напускания (последователно прилагане), напускания след финализиране
 *   [8]  Победа на бот на напуснал: без точки, без прехвърляне, без победител в мача (дори при цел 1); равенство; победа на участник с право
 *   [9]  Напускане в пауза: веднага елиминиран; вече начислените точки не се променят; следващият рунд без него
 *   [10] Започващ след елиминиране: всички комбинации (предвиден × елиминирани), прескачане на няколко места
 *   [11] Цел и натрупани точки: целта и `initialPlayerCount` не се променят; точките на напусналите са история и не се прехвърлят
 *   [12] Отказани команди: повторено напускане, непознат профил, „връщане“, човешки ход след напускане, неправилни форми, подправени полета
 *   [13] Няма канал за единично действие на бот (Етап 3Д): ботът играе само през turn-timeout / bot-act; нито поле, нито копие, JSON, наследник или прокси не дава привилегия
 *   [14] След края на мача нищо няма ефект (и ботът), победителят не се променя
 *   [15] JSON възстановяване, замразени входове и детерминираност във всички фази
 *   [16] Защитени изгледи и проекция на събитията: напусналият е наблюдател; близнаци; без разкриване на скритото
 *   [17] Повредени състояния: целеви повреди с точния код; матрица от единични промени
 *   [18] Компактност: без неограничена история при 150 рунда с напускания
 *   [19] Симулации на цели мачове с напускания срещу независим модел (инварианти след всеки приет преход)
 *   [20] Изолация и документация
 *
 * Оракулът е НЕЗАВИСИМ: собствена таблица на двойките, собствена формула за точките на рунда (последна плочка: сборът на противниците; блокиране: общ
 * сбор − 2 × най-малкия; равенство за най-малкия → без победител), собствено правило за започващия (завъртане на списъка от предвидения) и собствен
 * модел на статусите и точките. Ботът в тестовете е ДОВЕРЕН СИМУЛАТОР (инжектиран през env.botStrategy: избира произволен позволен ход от изгледа на мястото си) — не е продуктова стратегия.
 * Всички случайни избори са с фиксирано семе.
 *
 * Пускане: npm run check:domino-engine-stage2c (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { types as utilTypes } from 'node:util'
import {
  DOMINO_MAX_TARGET_SCORE,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  assertDominoMatchState,
  chooseDominoFallbackBotDecision,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  findDominoMatchViolations,
  projectDominoMatchEvents,
  resolveDominoNextStarterOfMatch,
  startDominoMatch,
  type DominoBotDecision,
  type DominoBotStrategy,
  type DominoMatchCommandResult,
  type DominoMatchEnv,
  type DominoMatchStartInput,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundState,
} from '../src/games/domino/engine/index.js'
import * as engineApi from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js' // Етап 3А: тестовият източник е извън двигателя
import { FALLBACK_STRATEGY, commandOfDecision, dueBotAct, getTestBotTurn, randomViewStrategy, runBotAct } from './dominoTestBot.js' // Етап 3Д: ботът играе само през bot-act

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
const FULL_SET = Array.from({ length: 28 }, (_unused, index) => index)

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

function pick<T>(items: readonly T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)]!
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

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]))
}

// ── Независим оракул (само двойки стойности; без кода на двигателя за плочки, точкуване и мач) ─────────────

const PAIRS: Array<[number, number]> = []
for (let a = 0; a <= 6; a += 1) for (let b = a; b <= 6; b += 1) PAIRS.push([a, b])
const pipsOf = (tile: number): number => PAIRS[tile]![0] + PAIRS[tile]![1]
const handPips = (tiles: readonly number[]): number => tiles.reduce((sum, tile) => sum + pipsOf(tile), 0)

type RoundOutcome = { kind: 'winner'; winnerId: string; points: number } | { kind: 'tie'; points: 0 }

/** Математическият резултат на приключил рунд от оставащите ръце — независима формула. */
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

/** Кой започва: предвиденият, ако има право; иначе първият с право, като се върти списъкът на масата от неговото първоначално място. */
function oracleStarter(order: readonly string[], intended: string, isActive: (id: string) => boolean): string {
  const at = order.indexOf(intended)
  const rotated = [...order.slice(at), ...order.slice(0, at)]
  const found = rotated.find(isActive)
  if (found === undefined) throw new Error('oracle: nobody is left to start')
  return found
}

function tilesOfRound(round: DominoRoundState): number[] {
  return [...Object.values(round.hands).flat(), ...round.boneyard.map((slot) => slot.tile), ...round.chain.tiles.map((entry) => entry.tile)].sort((a, b) => a - b)
}

// ── Помощници за игра ───────────────────────────────────────────────────────

/** Следващата игрова команда по ПРАВИЛАТА на играча на ход (произволен позволен избор) — за човек и за доверения симулатор на бот. */
function nextGameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const options = computeDominoTurnOptions(round)
  const base = { playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (options.kind === 'root') return { type: 'place', ...base, tile: pick(options.tiles, rng) }
  if (options.kind === 'place') {
    const move = pick(options.moves, rng)
    return { type: 'place', ...base, tile: move.tile, end: move.end }
  }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: pick(options.slotIds, rng) }
  throw new Error('the round is finished but the match phase is round-active')
}

/** Команда от защитения изглед на мястото (само публичния интерфейс на бота и на клиента). */
function commandFromView(view: { turn: { roundNo: number; turnSeq: number; step: number } | null; own: { actions: { moves: Array<{ tile: number; end: string }>; draw: { slotIds: string[] } | null } } | null; viewer: { playerId: string | null } }, rng: () => number): Obj {
  const turn = view.turn!
  const base = { playerId: view.viewer.playerId!, roundNo: turn.roundNo, turnSeq: turn.turnSeq, step: turn.step }
  const actions = view.own!.actions
  if (actions.moves.length > 0) {
    const move = pick(actions.moves, rng)
    return move.end === 'root' ? { type: 'place', ...base, tile: move.tile } : { type: 'place', ...base, tile: move.tile, end: move.end }
  }
  return { type: 'draw', ...base, slotId: pick(actions.draw!.slotIds, rng) }
}

/**
 * Човешкият ход, изигран със СЪЩИТЕ решения като на бота (Етап 3Д): действията на стратегията, едно по едно, като клиентски команди до края
 * на хода на мястото. Еквивалентността „ботът играе като човек“ е: цял ход на бота = същата последователност от човешки действия.
 */
function humanTurnWith(state: DominoMatchState, strategy: DominoBotStrategy): { state: DominoMatchState; events: DominoMatchEvent[] } {
  const playerId = state.round.currentPlayerId!
  const turnSeq = state.round.turnSeq
  let current = state
  const events: DominoMatchEvent[] = []
  for (let guard = 0; guard < 20 && current.phase === 'round-active' && current.round.turnSeq === turnSeq; guard += 1) {
    const view = createDominoRoundView(current.round, playerId)
    const outcome = accepted(applyAsRuntime(current, commandOfDecision(view, strategy(view) as DominoBotDecision), { random: seeded(1) }), 'human turn with the bot decisions')
    events.push(...outcome.events)
    current = outcome.state
  }
  return { state: current, events }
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

/**
 * Ботът довършва ЦЕЛИЯ си ход чрез дължимото `bot-act` (Етап 3Д: няма единично действие на бот). Runtime го подава не по-рано от срока на бота за хода
 * (`timing.botActionAt`). `strategy` е инжектиран ДОВЕРЕН СИМУЛАТОР (произволен позволен избор) — не продуктовата стратегия.
 */
function botApply(state: DominoMatchState, strategy?: DominoBotStrategy): DominoMatchCommandResult {
  return runBotAct(state, strategy)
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

function countingRandom(seed: number): { source: DominoRandomSource; calls: () => number } {
  const inner = seeded(seed)
  let calls = 0
  return { source: { nextInt(maxExclusive: number): number { calls += 1; return inner.nextInt(maxExclusive) } }, calls: () => calls }
}

const leaveOf = (playerId: string): Obj => ({ type: 'leave', playerId })
const activeIdsOf = (state: DominoMatchState): string[] => state.playerOrder.filter((id) => state.statuses[id] === 'active')

/** Мач, който се играе стъпка по стъпка. Мястото на напусналия се играе от ДОВЕРЕН симулатор на бот (произволен позволен ход), не от продуктова стратегия. */
class Game {
  state: DominoMatchState
  readonly random: DominoRandomSource
  readonly rng: () => number
  readonly eventLog: DominoMatchEvent[][] = []
  readonly states: DominoMatchState[] = []
  botCommands = 0
  constructor(readonly n: 2 | 4, readonly seed: number, options: { target?: number } = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 7919 + 17)
    this.state = startReadyMatch({ matchId: `g-${n}-${seed}`, playerIds: idsFor(n), targetScore: options.target, random: this.random })
  }
  private take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    this.state = outcome.state
    this.eventLog.push(outcome.events)
    this.states.push(outcome.state)
    return outcome.events
  }
  /** Един ход: човек (едно действие), а на мястото на напусналия — бот (цял ход през `bot-act`, с доверен симулатор). */
  step(): DominoMatchEvent[] {
    if (getTestBotTurn(this.state) !== null) {
      this.botCommands += 1
      return this.take(botApply(this.state, randomViewStrategy(this.rng)), 'bot step')
    }
    const command = nextGameCommand(this.state, this.rng)
    return this.take(applyAsRuntime(this.state, command, { random: this.random }), 'step')
  }
  stepUntil(predicate: (state: DominoMatchState) => boolean, limit = 400): void {
    for (let guard = 0; guard < limit && this.state.phase === 'round-active' && !predicate(this.state); guard += 1) this.step()
  }
  /** Играе до края на рунда; връща състоянието преди последната команда и събитията ѝ. */
  playRound(): { before: DominoMatchState; events: DominoMatchEvent[] } {
    let before = this.state
    let events: DominoMatchEvent[] = []
    while (this.state.phase === 'round-active') {
      before = this.state
      events = this.step()
    }
    return { before, events }
  }
  startNext(): DominoMatchEvent[] {
    const command = createDominoStartNextRoundCommand(this.state)
    if (command === null) throw new Error('startNext: not in a pause')
    return this.take(applyAsRuntime(this.state, command, { random: this.random }), 'start next round')
  }
  leave(playerId: string): DominoMatchEvent[] {
    return this.take(applyAsRuntime(this.state, leaveOf(playerId), { random: this.random }), `leave ${playerId}`)
  }
  playMatch(limit = 20000): void {
    for (let guard = 0; guard < limit && this.state.phase !== 'finished'; guard += 1) {
      if (this.state.phase === 'round-active') this.step()
      else this.startNext()
    }
    if (this.state.phase !== 'finished') throw new Error('the match did not finish (runner guard)')
  }
}

type When = 'start' | 'mid' | 'pause'

/** Привежда играта в желания момент: начало на рунд, средата на рунда или пауза между рундовете. */
function prepareFor(game: Game, when: When): void {
  if (when === 'pause') {
    if (game.state.phase === 'round-active') game.playRound()
    return
  }
  if (game.state.phase === 'round-pause') game.startNext()
  if (when === 'mid') for (let i = 0; i < 6 && game.state.phase === 'round-active'; i += 1) game.step()
}

function searchSeeds<T>(limit: number, label: string, attempt: (seed: number) => T | null): { seed: number; value: T } {
  for (let seed = 1; seed <= limit; seed += 1) {
    const value = attempt(seed)
    if (value !== null) return { seed, value }
  }
  throw new Error(`no scenario found for "${label}" within ${limit} seeds`)
}

/** Четирима; `leavers` напускат в началото на рунд 1; рундът се играе до края (мястото на напусналите — доверен бот). */
function roundWithLeavers(seed: number, leavers: string[], target = UNLIMITED): { game: Game; before: DominoMatchState; events: DominoMatchEvent[] } {
  const game = new Game(4, seed, { target })
  for (const id of leavers) game.leave(id)
  return { game, ...game.playRound() }
}

// ── [1] Начално състояние ───────────────────────────────────────────────────

check('[1] начално състояние: всички участници са active, формат 1, без начисляване; състояние без статуси е повредено', () => {
  for (const n of [2, 4] as const) {
    const state = startReadyMatch({ matchId: 'm', playerIds: idsFor(n), random: seeded(n) })
    eq(state.statuses, Object.fromEntries(idsFor(n).map((id) => [id, 'active'])))
    eq(Object.keys(state.statuses), idsFor(n), 'one status per player, in table order')
    eq([state.lastRound, state.lastRoundAward, state.result, state.formatVersion, state.initialPlayerCount], [null, null, null, 1, n])
    eq(findDominoMatchViolations(state), [])
    eq(getTestBotTurn(state), null, 'nobody has left: no seat is played by the bot')
    eq(createDominoStartNextRoundCommand(state), null)
    const view = createDominoMatchView(state, idsFor(n)[0]!)
    eq(view.players, idsFor(n).map((playerId) => ({ playerId, status: 'active', control: 'human', controlEpoch: 0, canResume: false, resumePending: false, score: 0 }))) // control — Етап 3В; resumePending — Етап 3Г
    eq([view.lastRoundAward, view.result, view.pause], [null, null, null])
    // Състояние от Етап 2Б (без статуси и начисляване) не се приема като валидно.
    const old = json(state) as Obj
    delete old.statuses
    delete old.lastRoundAward
    eq([...new Set(findDominoMatchViolations(old).map((violation) => violation.code))], ['match-structure'])
    // Участници-„призраци“ в имената: статусите стоят върху собствени свойства.
    const odd = startReadyMatch({ matchId: 'odd', playerIds: ['__proto__', 'constructor'], random: seeded(3) })
    eq(Object.keys(odd.statuses).sort(), ['__proto__', 'constructor'])
    const left = accepted(applyAsRuntime(odd, leaveOf('constructor')))
    eq(left.state.result, { winnerId: '__proto__', reason: 'last-remaining', winnerControlledByBot: false })
    eq(Object.keys(left.state.statuses).sort(), ['__proto__', 'constructor'])
  }
})

// ── [2] Напускане при двама ─────────────────────────────────────────────────

/** Състояние на мач с двама в желания момент (target без ограничение; при 'late' — рунд 2 е започнал). */
function twoPlayerMoment(seed: number, moment: 'start' | 'mid' | 'draw' | 'pause' | 'late-mid'): Game {
  const game = new Game(2, seed, { target: UNLIMITED })
  if (moment === 'mid') for (let i = 0; i < 9; i += 1) game.step()
  if (moment === 'draw') game.stepUntil((state) => state.round.step >= 1 && state.round.chain.ends !== null)
  if (moment === 'pause') game.playRound()
  if (moment === 'late-mid') {
    game.playRound()
    game.startNext()
    for (let i = 0; i < 7; i += 1) game.step()
  }
  return game
}

check('[2] двама: напускането завършва мача веднага; последният останал печели; без точкуване и без обобщение на недовършен рунд', () => {
  const moments = ['start', 'mid', 'draw', 'pause', 'late-mid'] as const
  let abandoned = 0
  for (const moment of moments) {
    for (const leaver of idsFor(2)) {
      for (let seed = 1; seed <= 6; seed += 1) {
        const game = twoPlayerMoment(seed, moment)
        const before = game.state
        if (moment === 'draw') ok(before.round.step >= 1, 'the leaver left while a draw was in progress')
        const winner = idsFor(2).find((id) => id !== leaver)!
        const counter = countingRandom(3)
        const result = accepted(applyAsRuntime(before, leaveOf(leaver), { random: counter.source }))
        const after = result.state
        eq(counter.calls(), 0, 'leaving does not shuffle')
        eq(after.phase, 'finished')
        eq(after.result, { winnerId: winner, reason: 'last-remaining', winnerControlledByBot: false })
        eq(after.statuses, { [leaver]: 'eliminated', [winner]: 'active' })
        eq(result.events.map((event) => event.type), ['player-left', 'match-finished'])
        eq(result.events[0], { type: 'player-left', playerId: leaver, status: 'eliminated', nextStarterId: null })
        eq(result.events[1], { type: 'match-finished', winnerId: winner, reason: 'last-remaining', winnerControlledByBot: false, scores: before.playerOrder.map((playerId) => ({ playerId, score: before.scores[playerId]! })) })
        // Нищо за рунда: същият рунд, същите точки, същото обобщение и начисляване; няма нито точкуване, нито ново обобщение.
        eq(canon(after.round), canon(before.round), 'the round is left as it was')
        eq(after.scores, before.scores)
        eq([after.roundNo, after.turnSeq, after.lastRound, after.lastRoundAward], [before.roundNo, before.turnSeq, before.lastRound, before.lastRoundAward])
        ok(!result.events.some((event) => event.type === 'round-scored' || event.type === 'round-ended' || event.type === 'round-started' || event.type === 'round-pause-started'), 'no scoring, no next round')
        ok(Math.max(...Object.values(after.scores)) < after.config.targetScore, 'the target is not a condition of the win')
        eq(findDominoMatchViolations(after), [])
        eq(after.round.status, moment === 'pause' ? 'finished' : 'playing', 'an unfinished round stays unfinished')
        if (moment !== 'pause') abandoned += 1
        if (moment === 'late-mid') eq(after.lastRound!.roundNo, 1, 'the summary of the previous round is kept, no summary of the abandoned one')
        // Победителят и резултатът са окончателни.
        afterEndBattery(after, `${moment}/${leaver}`)
      }
    }
  }
  ok(abandoned > 0, 'abandoned rounds were exercised')
  // Без точки: победителят печели дори без нито една точка.
  const fresh = new Game(2, 1, { target: 50 })
  const early = accepted(applyAsRuntime(fresh.state, leaveOf('ann'))).state
  eq(early.scores, { ann: 0, bob: 0 })
  eq(early.result, { winnerId: 'bob', reason: 'last-remaining', winnerControlledByBot: false })
})

// ── [3] Напускане при четирима в рунд ───────────────────────────────────────

check('[3] четирима: напускане в рунд → leaving; ръката, веригата, купчината и редът остават; ботът довършва ходовете му (еквивалентно на човешки ход)', () => {
  const ids = idsFor(4)
  let onTurn = 0
  let equivalent = 0
  for (const [leaverIndex, leaver] of ids.entries()) {
    for (const warm of [0, 3, 11, 'turn'] as const) {
      const game = new Game(4, 100 + leaverIndex * 13 + (typeof warm === 'number' ? warm : 5), { target: UNLIMITED })
      if (warm === 'turn') game.stepUntil((state) => state.round.currentPlayerId === leaver && state.round.chain.ends !== null)
      else for (let i = 0; i < warm; i += 1) game.step()
      const before = game.state
      const counter = countingRandom(5)
      const result = accepted(applyAsRuntime(before, leaveOf(leaver), { random: counter.source }), 'leave')
      eq(counter.calls(), 0, 'leaving never shuffles')
      const after = result.state
      eq(canon(after.round), canon(before.round), 'hands, chain, boneyard and the turn are untouched')
      eq([after.phase, after.scores, after.result, after.roundNo, after.turnSeq], [before.phase, before.scores, null, before.roundNo, before.turnSeq])
      eq(after.statuses, { ...before.statuses, [leaver]: 'leaving' })
      eq(result.events, [{ type: 'player-left', playerId: leaver, status: 'leaving', nextStarterId: null }])
      eq(findDominoMatchViolations(after), [])
      eq(after.playerOrder, ids, 'the original list and order are kept')
      const botTurn = getTestBotTurn(after)
      if (before.round.currentPlayerId === leaver) {
        onTurn += 1
        ok(botTurn !== null && botTurn.playerId === leaver, 'the bot must act for the leaver')
        eq(botTurn!.view.own!.hand, before.round.hands[leaver], 'the bot sees exactly the seat\'s own hand')
        // Еквивалентност (Етап 3Д): целият ход на бота (`bot-act`) е същата последователност от действия, както ако човекът (преди напускането) ги беше изиграл.
        const command = nextGameCommand(before, makeRng(leaverIndex + 1))
        const human = humanTurnWith(before, randomViewStrategy(makeRng(leaverIndex + 1)))
        const bot = accepted(botApply(after, randomViewStrategy(makeRng(leaverIndex + 1))))
        // Рундът и събитията на рунда са еднакви ВИНАГИ (и когато ходът приключва рунда: тогава се различава само начисляването по статуса).
        equivalent += 1
        eq(canon(bot.state.round), canon(human.state.round), 'the bot move has exactly the effect of the human move')
        const roundEvents = (events: DominoMatchEvent[]): DominoMatchEvent[] => events.filter((event) => ['tile-placed', 'tile-drawn', 'turn-passed', 'turn-started', 'round-ended'].includes(event.type))
        eq(canon(roundEvents(bot.events)), canon(roundEvents(human.events)))
        if (human.state.round.status === 'playing') {
          eq(canon(bot.events), canon(human.events))
          eq(bot.state.statuses[leaver], 'leaving')
        } else eq(bot.state.statuses[leaver], 'eliminated', 'a round finished by the bot eliminates the leaver')
        // Човешка команда от напусналия — отказана (дори валидната).
        eq(rejected(applyAsRuntime(after, command, { random: counter.source })).reason, 'player-left')
      } else {
        eq(botTurn, null, 'no bot turn when another player is on turn')
        const other = nextGameCommand(after, makeRng(7))
        eq(accepted(applyAsRuntime(after, other, { random: seeded(1) })).state.statuses, after.statuses, 'the others continue normally')
      }
    }
  }
  ok(onTurn >= 4, `on-turn leavers ${onTurn}`)
  eq(equivalent, onTurn, 'every on-turn departure was checked for equivalence (no skipped case)')
})

// ── [4] Напускане на ход / извън хода / по време на теглене ─────────────────

check('[4] напускане на играч на ход, извън хода и по време на теглене: идентичността на хода се запазва; ботът продължава от същата стъпка', () => {
  const found = searchSeeds(400, 'a leaver in the middle of a draw', (seed) => {
    const game = new Game(4, seed, { target: UNLIMITED })
    game.leave('bob') // след рунда ще остане трима с купчина от 7
    game.playRound()
    game.startNext()
    game.stepUntil((state) => state.round.step >= 1 && state.round.currentPlayerId !== null && state.statuses[state.round.currentPlayerId] === 'active')
    return game.state.phase === 'round-active' && game.state.round.step >= 1 ? game : null
  })
  const game = found.value
  const before = game.state
  const mover = before.round.currentPlayerId!
  eq(before.round.playerOrder.length, 3, 'a three-player round')
  ok(before.round.step >= 1 && before.round.boneyard.length < 7, 'the player on turn has already drawn')
  const after = accepted(applyAsRuntime(before, leaveOf(mover))).state
  eq(after.statuses[mover], 'leaving')
  eq(canon(after.round), canon(before.round), 'the unfinished draw is untouched')
  const turn = getTestBotTurn(after)!
  eq(turn.view.turn, { roundNo: before.round.roundNo, turnSeq: before.round.turnSeq, step: before.round.step }, 'the identity of the turn is unchanged')
  // Ботът довършва: целият ход през `bot-act` дава същото като същите действия на човека преди напускането.
  const command = nextGameCommand(before, makeRng(4))
  const human = humanTurnWith(before, randomViewStrategy(makeRng(4)))
  const due = dueBotAct(after)!
  eq([due.command.roundNo, due.command.turnSeq, due.command.playerId], [before.round.roundNo, before.round.turnSeq, mover], 'the due bot-act takes the identity of the unfinished turn from the state')
  const bot = accepted(botApply(after, randomViewStrategy(makeRng(4))))
  eq(canon(bot.state.round), canon(human.state.round))
  // Изпълненото `bot-act` не важи повторно: ходът вече е минал (или рундът е приключил).
  const replay = applyDominoSystemCommand(bot.state, due.command, { now: bot.state.updatedAt + 1 })
  ok(['stale-command', 'round-pause', 'match-finished'].includes(rejected(replay).reason), 'a played bot-act is no longer valid')
  // Извън хода: напуска играч, чийто ред още не е дошъл — ходът на другия остава непроменен.
  const other = before.round.playerOrder.find((id) => id !== mover && before.statuses[id] === 'active')!
  const quiet = accepted(applyAsRuntime(before, leaveOf(other))).state
  eq(quiet.round.currentPlayerId, mover)
  eq(getTestBotTurn(quiet), null, 'the player on turn is still a human')
  const moved = accepted(applyAsRuntime(quiet, command, { random: seeded(1) })).state
  ok(moved.round.turnSeq >= quiet.round.turnSeq && moved.statuses[other] === 'leaving', 'the player on turn moves normally while another has left')
  // Когато редът на напусналия дойде, ботът е на ход.
  const g2 = new Game(4, found.seed, { target: UNLIMITED })
  g2.leave('bob')
  g2.playRound()
  g2.startNext()
  g2.stepUntil((state) => state.round.step >= 1 && state.round.currentPlayerId === mover)
  g2.leave(other)
  for (let guard = 0; guard < 400 && g2.state.phase === 'round-active' && g2.state.round.currentPlayerId !== other; guard += 1) g2.step()
  eq(g2.state.phase, 'round-active', 'the leaver\'s turn came before the end of the round')
  eq(getTestBotTurn(g2.state)!.playerId, other, 'the leaver\'s turn came: the bot acts')
  const turnBefore = g2.state.round.turnSeq
  g2.step()
  ok(g2.state.round.turnSeq > turnBefore || g2.state.round.step > 0 || g2.state.phase !== 'round-active', 'the bot acted on the leaver\'s turn')
})

// ── [5] Довършване, елиминиране, продължаване с трима и с двама ─────────────

check('[5] бот довършва рунда на напусналия → елиминиране след рунда → нов рунд с трима (7/7) и с двама (7/14); целта, редът и точките се пазят', () => {
  const ids = idsFor(4)
  const game = new Game(4, 21, { target: UNLIMITED })
  const target = game.state.config.targetScore
  eq(target, UNLIMITED)
  const initialHand = [...game.state.round.hands.bob!]
  for (let i = 0; i < 8; i += 1) game.step()
  const chainBefore = game.state.round.chain.tiles.length
  game.leave('bob')
  const { before, events } = game.playRound()
  ok(game.botCommands > 0, 'the bot played for the leaver')
  ok(before.statuses.bob === 'leaving', 'the leaver is still leaving until the round ends')
  // Рундът е довършен нормално: ръката му е участвала (плочките му са във веригата или още в ръката му).
  const round = game.state.round
  const owned = new Set([...round.chain.tiles.map((entry) => entry.tile), ...round.hands.bob!])
  ok(initialHand.every((tile) => owned.has(tile)), 'the leaver\'s tiles stayed in the game')
  ok(round.chain.tiles.length > chainBefore, 'the chain grew after the departure')
  eq(round.playerOrder, ids, 'the leaver is still a player of this round')
  eq(game.state.statuses.bob, 'eliminated', 'after the round the leaver is eliminated')
  const types = events.map((event) => event.type)
  ok(types.includes('player-eliminated') && types.indexOf('round-scored') < types.indexOf('player-eliminated'), 'elimination follows the scoring')
  ok(events.some((event) => event.type === 'player-eliminated' && event.playerId === 'bob'), 'the elimination event names the leaver')
  eq(types[types.length - 1], 'round-pause-started')
  const summary = game.state.lastRound!
  ok(summary.players.some((player) => player.playerId === 'bob'), 'the leaver\'s remaining tiles are part of the summary')
  eq(findDominoMatchViolations(game.state), [])
  const scoresAfterRound1 = { ...game.state.scores }
  const turnSeqAfterRound1 = game.state.turnSeq
  // Рунд с трима.
  game.startNext()
  const r2 = game.state
  eq(r2.round.playerOrder, ['ann', 'cid', 'dan'], 'the remaining players keep their clockwise order')
  eq(r2.playerOrder, ids, 'the match keeps the original list')
  eq([r2.roundNo, r2.initialPlayerCount, r2.config.targetScore], [2, 4, target], 'the initial player count and the target are not recalculated')
  ok(r2.round.playerOrder.every((id) => r2.round.hands[id]!.length === 7) && r2.round.boneyard.length === 7, 'three players: 7 tiles each, 7 in the boneyard')
  eq(tilesOfRound(r2.round), FULL_SET, 'the full set of 28 tiles was reshuffled')
  eq(r2.round.hands.bob, undefined, 'the eliminated player has no hand')
  eq(r2.scores, scoresAfterRound1, 'the scores are kept')
  eq(r2.round.turnSeq, turnSeqAfterRound1 + 1, 'turnSeq continues monotonically')
  eq(r2.round.mandatoryTile, null)
  eq(r2.round.starterId, oracleStarter(ids, summary.nextStarter.playerId, (id) => id !== 'bob'))
  eq(getTestBotTurn(r2), null, 'nobody is played by a bot in the new round')
  // Втори напуснал: четирима → трима → двама.
  for (let i = 0; i < 5; i += 1) game.step()
  game.leave('cid')
  eq(activeIdsOf(game.state), ['ann', 'dan'])
  const r2end = game.playRound()
  eq(game.state.statuses.cid, 'eliminated')
  ok(r2end.events.some((event) => event.type === 'player-eliminated' && event.playerId === 'cid'), 'the second departure is eliminated after its round')
  const scoresAfterRound2 = { ...game.state.scores }
  const turnSeqAfterRound2 = game.state.turnSeq
  game.startNext()
  const r3 = game.state
  eq(r3.round.playerOrder, ['ann', 'dan'])
  ok(r3.round.playerOrder.every((id) => r3.round.hands[id]!.length === 7) && r3.round.boneyard.length === 14, 'two players: 7 tiles each, 14 in the boneyard')
  eq(tilesOfRound(r3.round), FULL_SET)
  eq([r3.config.targetScore, r3.initialPlayerCount, r3.playerOrder, r3.scores], [target, 4, ids, scoresAfterRound2], 'a match that began with four keeps its target even with two left')
  eq(r3.round.turnSeq, turnSeqAfterRound2 + 1, 'turnSeq continues monotonically with two players')
  eq(findDominoMatchViolations(r3), [])
  // Последният: напуска единият от двамата → другият печели.
  game.stepUntil(() => false, 3)
  const finalLeave = accepted(applyAsRuntime(game.state, leaveOf('ann')))
  eq(finalLeave.state.result, { winnerId: 'dan', reason: 'last-remaining', winnerControlledByBot: false })
  eq(finalLeave.state.scores, game.state.scores, 'no scoring of the unfinished round')
  eq(finalLeave.state.statuses, { ann: 'eliminated', bob: 'eliminated', cid: 'eliminated', dan: 'active' })
})

// ── [6] Всички редове на напускане ──────────────────────────────────────────

check('[6] всички редове на напускане при 2 и 4 играчи × момент (начало, среда, пауза): последният останал печели веднага', () => {
  const whens: When[] = ['start', 'mid', 'pause']
  // Двама: и двата реда × всички моменти.
  for (const order of permutations(idsFor(2))) {
    for (const when of whens) {
      const game = new Game(2, 600 + (order[0] === 'ann' ? 0 : 3) + whens.indexOf(when), { target: UNLIMITED })
      prepareFor(game, when)
      const scores = { ...game.state.scores }
      game.leave(order[0]!)
      eq(game.state.phase, 'finished')
      eq(game.state.result, { winnerId: order[1]!, reason: 'last-remaining', winnerControlledByBot: false })
      eq(game.state.scores, scores)
      eq(rejected(applyAsRuntime(game.state, leaveOf(order[1]!))).reason, 'match-finished', 'the winner cannot change by a later departure')
    }
  }
  // Четирима: 24 реда × 27 комбинации от моменти.
  let scenarios = 0
  let eliminatedAtOnce = 0
  let leavingFirst = 0
  for (const order of permutations(idsFor(4))) {
    for (const w1 of whens) {
      for (const w2 of whens) {
        for (const w3 of whens) {
          scenarios += 1
          const game = new Game(4, 1000 + scenarios, { target: UNLIMITED })
          const windows = [w1, w2, w3]
          for (let i = 0; i < 3; i += 1) {
            prepareFor(game, windows[i]!)
            const before = game.state
            const leaver = order[i]!
            const events = game.leave(leaver)
            const after = game.state
            if (i < 2) {
              eq(after.phase, windows[i] === 'pause' ? 'round-pause' : 'round-active', 'the phase does not change by a departure that leaves two or more')
              eq(after.statuses[leaver], windows[i] === 'pause' ? 'eliminated' : 'leaving')
              eq(activeIdsOf(after).length, 3 - i)
              eq(events.length, 1)
              eq(canon(after.round), canon(before.round), 'the round is untouched')
              eq(after.scores, before.scores)
              if (windows[i] === 'pause') eliminatedAtOnce += 1
              else leavingFirst += 1
            } else {
              eq(after.phase, 'finished')
              eq(after.result, { winnerId: order[3]!, reason: 'last-remaining', winnerControlledByBot: false })
              eq(after.scores, before.scores, 'no points for the unfinished round')
              eq(after.statuses, { [order[0]!]: 'eliminated', [order[1]!]: 'eliminated', [order[2]!]: 'eliminated', [order[3]!]: 'active' })
              eq(canon(after.round), canon(before.round))
              eq([after.lastRound, after.lastRoundAward], [before.lastRound, before.lastRoundAward], 'no fictitious summary')
              const types = events.map((event) => event.type)
              eq(types[0], 'player-left')
              eq(types[types.length - 1], 'match-finished')
              ok(!types.includes('round-scored'), 'no scoring event')
            }
            eq(findDominoMatchViolations(after), [])
          }
          // Четвъртата команда на победителя и повторени на напусналите нямат ефект.
          const winnerLeave = rejected(applyAsRuntime(game.state, leaveOf(order[3]!)))
          eq(winnerLeave.reason, 'match-finished')
          for (const id of order.slice(0, 3)) eq(rejected(applyAsRuntime(game.state, leaveOf(id))).reason, 'match-finished')
          eq(game.state.result!.winnerId, order[3]!)
        }
      }
    }
  }
  eq(scenarios, 24 * 27)
  ok(eliminatedAtOnce > 100 && leavingFirst > 100, `both kinds of departure were exercised (${eliminatedAtOnce} in pause, ${leavingFirst} in a round)`)
})

// ── [7] Едновременни и повторени напускания ─────────────────────────────────

/** Серия от команди, прилагани ПОСЛЕДОВАТЕЛНО (както ще ги подреди runtime); връща всички резултати. */
function applyInSequence(start: DominoMatchState, commands: Obj[]): Array<{ command: Obj; result: DominoMatchCommandResult; state: DominoMatchState }> {
  const out: Array<{ command: Obj; result: DominoMatchCommandResult; state: DominoMatchState }> = []
  let state = start
  for (const command of commands) {
    const result = applyAsRuntime(state, command, { random: seeded(1) })
    if (result.status === 'accepted') state = result.state
    out.push({ command, result, state })
  }
  return out
}

check('[7] практически едновременни напускания: всяка последователност е атомарна и точно един победител; повторените напускания не променят нищо', () => {
  const ids = idsFor(4)
  // Всички 24 реда, когато и четирите команди пристигнат подред (и всяка по два пъти): първите три се приемат, останалите нямат ефект.
  for (const order of permutations(ids)) {
    const game = new Game(4, 40, { target: UNLIMITED })
    game.step()
    const doubled = order.flatMap((id) => [leaveOf(id), leaveOf(id)])
    const results = applyInSequence(game.state, doubled)
    const winner = order[3]!
    let accepted_ = 0
    for (const [index, entry] of results.entries()) {
      const who = order[Math.floor(index / 2)]!
      const second = index % 2 === 1
      if (entry.result.status === 'accepted') {
        accepted_ += 1
        ok(!second, 'a repeated command is never accepted')
      } else {
        const finished = Math.floor(index / 2) >= 3 || (Math.floor(index / 2) === 2 && second)
        eq(entry.result.reason, finished ? 'match-finished' : 'already-left', `${who}: ${second ? 'repeat' : 'late'} departure`)
      }
    }
    eq(accepted_, 3, 'exactly the first three departures were accepted')
    const last = results[results.length - 1]!.state
    eq(last.result, { winnerId: winner, reason: 'last-remaining', winnerControlledByBot: false }, 'exactly one winner: the one who never left')
    eq(last.statuses[winner], 'active')
    eq(findDominoMatchViolations(last), [])
  }
  // Същата команда върху СТАРОТО състояние е детерминирана (резултатът е един и същ); редът е задача на runtime — тя прилага последователно.
  const base = new Game(4, 41, { target: UNLIMITED })
  base.step()
  const a = accepted(applyAsRuntime(base.state, leaveOf('ann'))).state
  const b = accepted(applyAsRuntime(base.state, leaveOf('ann'))).state
  eq(canon(a), canon(b), 'the same command on the same state gives the same state')
  eq(rejected(applyAsRuntime(a, leaveOf('ann'))).reason, 'already-left', 'on the new state the repeat is refused')
  // Две напускания в единия момент и игрови команди между тях.
  const mixed = new Game(4, 42, { target: UNLIMITED })
  mixed.leave('bob')
  mixed.step()
  mixed.leave('cid')
  while (mixed.state.phase === 'round-active') mixed.step()
  ok(mixed.state.phase === 'round-pause', 'the round ended with two leavers and two active players')
  eq(Object.values(mixed.state.statuses).filter((status) => status === 'eliminated').length, 2)
  // Победата на последния останал по време на пауза, веднага след системната команда за следващ рунд (стара команда).
  const paused = new Game(4, 43, { target: UNLIMITED })
  paused.playRound()
  const startCommand = createDominoStartNextRoundCommand(paused.state)!
  paused.leave('ann')
  paused.leave('bob')
  paused.leave('cid')
  eq(paused.state.result, { winnerId: 'dan', reason: 'last-remaining', winnerControlledByBot: false })
  eq(rejected(applyAsRuntime(paused.state, startCommand, { random: seeded(1) })).reason, 'match-finished', 'the pending next-round command has no effect after the final departure')
  // Системната команда преди напускане в паузата остава валидна и започва рунда без напусналия.
  const keep = new Game(4, 44, { target: UNLIMITED })
  keep.playRound()
  const pending = createDominoStartNextRoundCommand(keep.state)!
  keep.leave('cid')
  const started = accepted(applyAsRuntime(keep.state, pending, { random: seeded(2) })).state
  eq(started.round.playerOrder, ['ann', 'bob', 'dan'])
  eq(rejected(applyAsRuntime(started, pending, { random: seeded(2) })).reason, 'stale-command', 'the repeated start does not start another round')
})

// ── [8] Победа на бот на напуснал, равенство, победа на участник с право ────

check('[8] победа на бот на доброволно напуснал: нито точки, нито прехвърляне, нито победител в мача; равенство; победа на участник с право (включва плочките на напусналите)', () => {
  const ids = idsFor(4)
  const leavers = ['bob', 'cid']
  // а) Бот на напуснал печели с последна плочка / като единствен най-малък сбор при блокиране; наградата е поне една точка (за да се докаже, че не се начислява).
  for (const endReason of ['domino', 'blocked'] as const) {
    const found = searchSeeds(4000, `a departed winner (${endReason})`, (seed) => {
      const r = roundWithLeavers(seed, leavers)
      const summary = r.game.state.lastRound!
      return summary.endReason === endReason && summary.result.kind === 'winner' && leavers.includes(summary.result.winnerId) && summary.result.awardedPoints >= 1 ? r : null
    })
    const { game, before, events } = found.value
    const state = game.state
    const summary = state.lastRound!
    const winnerId = (summary.result as { winnerId: string }).winnerId
    const expected = oracleRound(state.round)
    eq(expected.kind === 'winner' ? [expected.winnerId, expected.points] : null, [winnerId, (summary.result as { awardedPoints: number }).awardedPoints], 'the mathematical summary is untouched and matches the oracle')
    eq(state.lastRoundAward, { playerId: null, points: 0, reason: 'departed-winner' })
    eq(state.scores, Object.fromEntries(ids.map((id) => [id, 0])), 'nobody is awarded: not the bot, not the second place')
    eq(state.phase, 'round-pause')
    eq(state.result, null, 'no winner of the match')
    eq(state.statuses, { ann: 'active', bob: 'eliminated', cid: 'eliminated', dan: 'active' })
    const scored = events.find((event) => event.type === 'round-scored')
    eq(scored && scored.type === 'round-scored' ? scored.award : null, { playerId: null, points: 0, reason: 'departed-winner' })
    eq(scored && scored.type === 'round-scored' ? scored.scores.map((entry) => entry.score) : null, [0, 0, 0, 0])
    eq(before.statuses[winnerId], 'leaving', 'the winner was still leaving when the round ended')
    // Следващият започващ: следващият с право по часовниковата стрелка от мястото на победилия бот.
    const intended = summary.nextStarter.playerId
    eq(intended, winnerId)
    const expectedStarter = oracleStarter(ids, winnerId, (id) => state.statuses[id] === 'active')
    eq(createDominoMatchView(state, 'ann').pause, { roundNo: 1, durationMs: 5000, nextStarterId: expectedStarter })
    eq(events[events.length - 1], { type: 'round-pause-started', roundNo: 1, durationMs: 5000, nextStarterId: expectedStarter })
    game.startNext()
    eq([game.state.round.starterId, game.state.round.currentPlayerId], [expectedStarter, expectedStarter])
    // Изгледът не показва неначислените точки като спечелени.
    const view = createDominoMatchView(state, 'dan')
    eq(view.lastRoundAward, { playerId: null, points: 0, reason: 'departed-winner' })
    eq(view.scores.map((entry) => entry.score), [0, 0, 0, 0])
    // Същото при цел 1: математическата награда е ≥ 1, но мачът НЕ приключва и никой не печели.
    const small = roundWithLeavers(found.seed, leavers, 1)
    eq(small.game.state.phase, 'round-pause', 'a departed winner never ends the match, not even on target 1')
    eq(small.game.state.result, null)
    eq(small.game.state.scores, Object.fromEntries(ids.map((id) => [id, 0])))
    eq(small.game.state.lastRoundAward!.reason, 'departed-winner')
    eq(findDominoMatchViolations(small.game.state), [])
  }
  // б) Победа на участник с право: точките включват оставащите плочки на напусналите; мач с цел 1 приключва с победителя.
  const withRemainders = searchSeeds(4000, 'an active winner with a leaver\'s tiles on the table', (seed) => {
    const r = roundWithLeavers(seed, ['bob'])
    const summary = r.game.state.lastRound!
    const bobPips = summary.players.find((player) => player.playerId === 'bob')!.pips
    return summary.result.kind === 'winner' && summary.result.winnerId !== 'bob' && bobPips > 0 ? r : null
  })
  {
    const { game, events } = withRemainders.value
    const state = game.state
    const summary = state.lastRound!
    const winner = (summary.result as { winnerId: string }).winnerId
    const expected = oracleRound(state.round)
    eq(expected.kind === 'winner' ? expected.points : -1, (summary.result as { awardedPoints: number }).awardedPoints)
    eq(state.lastRoundAward, { playerId: winner, points: expected.kind === 'winner' ? expected.points : -1, reason: 'winner' })
    eq(state.scores[winner], expected.kind === 'winner' ? expected.points : -1)
    eq(Object.entries(state.scores).filter(([id]) => id !== winner).every(([, score]) => score === 0), true)
    const lossTotal = summary.players.filter((player) => player.playerId !== winner).reduce((sum, player) => sum + player.pips, 0)
    if (summary.endReason === 'domino') eq(lossTotal, expected.kind === 'winner' ? expected.points : -1, 'the opponents\' tiles, including the leaver\'s, are counted')
    eq(events.some((event) => event.type === 'player-eliminated' && event.playerId === 'bob'), true)
    // Със цел 1 същият рунд приключва мача с победителя (причина „цел“).
    const quick = roundWithLeavers(withRemainders.seed, ['bob'], Math.max(1, expected.kind === 'winner' ? expected.points : 1))
    if (expected.kind === 'winner' && expected.points >= 1) {
      eq(quick.game.state.phase, 'finished')
      eq(quick.game.state.result, { winnerId: winner, reason: 'target', winnerControlledByBot: false })
      eq(quick.game.state.statuses[winner], 'active')
      eq(quick.game.state.statuses.bob, 'eliminated')
    }
  }
  // в) Равенство при блокиране с напуснал: никой не получава точки; започва предишният започващ.
  const tie = searchSeeds(6000, 'a tie that involves a leaver', (seed) => {
    const r = roundWithLeavers(seed, leavers)
    const result = r.game.state.lastRound!.result
    return result.kind === 'tie' && result.tiedPlayerIds.some((id) => leavers.includes(id)) ? r : null
  })
  {
    const state = tie.value.game.state
    eq(state.lastRoundAward, { playerId: null, points: 0, reason: 'tie' })
    eq(state.scores, Object.fromEntries(ids.map((id) => [id, 0])))
    eq(state.lastRound!.nextStarter.reason, 'repeat-starter')
    eq(oracleRound(state.round).kind, 'tie')
    const expectedStarter = oracleStarter(ids, state.round.starterId, (id) => state.statuses[id] === 'active')
    eq(resolveDominoNextStarterOfMatch(state), expectedStarter)
  }
  // г) Равенство, при което повторно започващият е напуснал → следващият с право по часовниковата стрелка.
  const skipped = searchSeeds(8000, 'a tie where the repeating starter has left', (seed) => {
    const game = new Game(4, seed, { target: UNLIMITED })
    const starter = game.state.round.starterId
    game.leave(starter)
    game.playRound()
    const result = game.state.lastRound!.result
    return result.kind === 'tie' ? { game, starter } : null
  })
  {
    const { game, starter } = skipped.value
    const state = game.state
    eq(state.lastRound!.nextStarter, { playerId: starter, reason: 'repeat-starter' })
    eq(state.statuses[starter], 'eliminated')
    const expectedStarter = oracleStarter(idsFor(4), starter, (id) => state.statuses[id] === 'active')
    ok(expectedStarter !== starter, 'the leaver cannot start again')
    game.startNext()
    eq(game.state.round.starterId, expectedStarter, 'the next active player clockwise from the leaver\'s seat starts')
    eq(game.state.round.playerOrder.includes(starter), false)
  }
})

// ── [9] Напускане по време на пауза ─────────────────────────────────────────

check('[9] напускане между рундовете: веднага елиминиран; без бот в следващия рунд; начислените точки не се променят ретроактивно', () => {
  const ids = idsFor(4)
  let withPoints = 0
  for (let seed = 1; seed <= 40; seed += 1) {
    const game = new Game(4, seed, { target: UNLIMITED })
    game.playRound()
    const before = game.state
    const summary = before.lastRound!
    const winner = summary.result.kind === 'winner' ? summary.result.winnerId : null
    // Напуска победителят с току-що начислените точки (при равенство — започващият).
    const leaver = winner ?? summary.starterId
    const counter = countingRandom(2)
    const result = accepted(applyAsRuntime(before, leaveOf(leaver), { random: counter.source }))
    eq(counter.calls(), 0)
    const after = result.state
    eq(after.statuses[leaver], 'eliminated', 'eliminated at once, not leaving')
    eq(after.phase, 'round-pause')
    eq(after.scores, before.scores, 'the points already awarded are not changed retroactively')
    eq([after.lastRound, after.lastRoundAward], [before.lastRound, before.lastRoundAward], 'the summary of the finished round is untouched')
    eq(canon(after.round), canon(before.round))
    const expectedStarter = oracleStarter(ids, summary.nextStarter.playerId, (id) => id !== leaver)
    eq(result.events, [{ type: 'player-left', playerId: leaver, status: 'eliminated', nextStarterId: expectedStarter }])
    eq(createDominoMatchView(after, null).pause!.nextStarterId, expectedStarter)
    // Етап 3В: напусналият е винаги под бот (смяна от човек → поколение 1) и няма право на връщане.
    eq(createDominoMatchView(after, null).players.find((player) => player.playerId === leaver), { playerId: leaver, status: 'eliminated', control: 'bot', controlEpoch: 1, canResume: false, resumePending: false, score: before.scores[leaver]! })
    if (winner !== null && (summary.result as { awardedPoints: number }).awardedPoints > 0) withPoints += 1
    eq(getTestBotTurn(after), null, 'no bot in a pause')
    // Следващият рунд: без бот и без напусналия.
    const next = accepted(applyAsRuntime(after, createDominoStartNextRoundCommand(after)!, { random: seeded(seed) })).state
    eq(next.round.playerOrder, ids.filter((id) => id !== leaver))
    eq(next.round.starterId, expectedStarter)
    eq(getTestBotTurn(next), null, 'the eliminated player is not played by a bot in the next round')
    eq(next.scores, before.scores)
    // Игрови команда от елиминирания в паузата и в новия рунд — отказана.
    const dead = { type: 'place', playerId: leaver, roundNo: next.roundNo, turnSeq: next.round.turnSeq, step: 0, tile: next.round.hands[expectedStarter]![0]! }
    eq(rejected(applyAsRuntime(next, dead)).reason, 'player-left')
    eq(rejected(applyAsRuntime(after, { ...dead, roundNo: after.roundNo, turnSeq: after.round.turnSeq })).reason, 'round-pause')
  }
  ok(withPoints >= 5, `${withPoints} winners with points left during the pause`)
  // Напускане в паузата, което оставя един: мачът приключва, математическото обобщение и начисляването остават.
  const game = new Game(2, 5, { target: UNLIMITED })
  game.playRound()
  const before = game.state
  const loser = before.lastRound!.result.kind === 'winner' ? idsFor(2).find((id) => id !== (before.lastRound!.result as { winnerId: string }).winnerId)! : 'ann'
  const done = accepted(applyAsRuntime(before, leaveOf(loser))).state
  eq(done.result, { winnerId: idsFor(2).find((id) => id !== loser)!, reason: 'last-remaining', winnerControlledByBot: false })
  eq([done.scores, done.lastRound, done.lastRoundAward], [before.scores, before.lastRound, before.lastRoundAward])
})

// ── [10] Започващ след елиминиране ──────────────────────────────────────────

check('[10] започващ след елиминиране: всички комбинации (предвиден × елиминирани места), прескачане на няколко съседни, без произволен избор', () => {
  const ids = idsFor(4)
  const subsets: string[][] = [[]]
  for (const a of ids) subsets.push([a])
  for (let i = 0; i < ids.length; i += 1) for (let j = i + 1; j < ids.length; j += 1) subsets.push([ids[i]!, ids[j]!])
  const covered = new Set<string>()
  let skips = 0
  let chains = 0
  for (let seed = 1; seed <= 800 && covered.size < 4 * subsets.length; seed += 1) {
    const game = new Game(4, seed, { target: UNLIMITED })
    game.playRound()
    const pause = game.state
    const intended = pause.lastRound!.nextStarter.playerId
    for (const subset of subsets) {
      const key = `${intended}|${subset.join(',')}`
      if (covered.has(key)) continue
      let state = pause
      for (const id of subset) {
        const result = accepted(applyAsRuntime(state, leaveOf(id)))
        state = result.state
        const expectedNow = oracleStarter(ids, intended, (x) => state.statuses[x] === 'active')
        eq(result.events, [{ type: 'player-left', playerId: id, status: 'eliminated', nextStarterId: expectedNow }])
        eq(createDominoMatchView(state, null).pause!.nextStarterId, expectedNow)
      }
      const expected = oracleStarter(ids, intended, (id) => !subset.includes(id))
      eq(resolveDominoNextStarterOfMatch(state), expected)
      const next = accepted(applyAsRuntime(state, createDominoStartNextRoundCommand(state)!, { random: seeded(seed) })).state
      eq([next.round.starterId, next.round.currentPlayerId], [expected, expected])
      eq(next.round.playerOrder, ids.filter((id) => !subset.includes(id)))
      eq(next.round.mandatoryTile, null, 'any first tile is free')
      eq(tilesOfRound(next.round), FULL_SET)
      eq(next.round.boneyard.length, 28 - 7 * (4 - subset.length))
      eq(next.round.turnSeq, pause.round.turnSeq + 1)
      if (expected !== intended) skips += 1
      if (subset.length === 2 && subset.includes(intended) && expected !== intended) chains += 1
      covered.add(key)
    }
  }
  eq(covered.size, 4 * subsets.length, 'every (intended starter × set of eliminated players) combination was exercised')
  ok(skips >= 10 && chains >= 5, `${skips} skips of an eliminated starter, ${chains} of them over two eliminated seats`)
  // Съседни елиминирани места: ann→bob→cid→dan; предвиден dan, елиминирани dan и ann → bob.
  eq(oracleStarter(ids, 'dan', (id) => id !== 'dan' && id !== 'ann'), 'bob')
})

// ── [11] Цел и натрупани точки ──────────────────────────────────────────────

check('[11] целта и първоначалният брой не се променят; точките на напусналите са история и не се прехвърлят; общата сума расте само с начислените', () => {
  let departedRounds = 0
  for (let seed = 1; seed <= 60; seed += 1) {
    const game = new Game(4, seed, { target: 100 })
    const ids = idsFor(4)
    const config = json(game.state.config)
    let previousScores = { ...game.state.scores }
    const frozenAtLeaving = new Map<string, number>()
    const leaveAfterRound = [1, 3]
    let rounds = 0
    for (let guard = 0; guard < 20000 && game.state.phase !== 'finished'; guard += 1) {
      if (game.state.phase === 'round-active') {
        game.step()
        if (game.state.phase !== 'round-active') {
          rounds += 1
          const award = game.state.lastRoundAward!
          const total = (record: Record<string, number>): number => Object.values(record).reduce((sum, value) => sum + value, 0)
          eq(total(game.state.scores) - total(previousScores), award.points, 'the sum of the scores grows only by what was awarded')
          if (award.reason === 'departed-winner') departedRounds += 1
          for (const [id, frozen] of frozenAtLeaving) eq(game.state.scores[id], frozen, 'a leaver\'s points never change and are never transferred')
          previousScores = { ...game.state.scores }
        }
      } else {
        // Напускане след рунд 1 и 3: на нечетните семена — в паузата, на четните — в началото на следващия рунд (там бот може да спечели рунд).
        const leaveNow = (): void => {
          const candidates = activeIdsOf(game.state)
          if (candidates.length > 2) {
            const leaver = candidates[(seed + rounds) % candidates.length]!
            game.leave(leaver)
            frozenAtLeaving.set(leaver, game.state.scores[leaver]!)
            previousScores = { ...game.state.scores }
          }
        }
        const departureRound = rounds === leaveAfterRound[0] || rounds === leaveAfterRound[1]
        if (departureRound && seed % 2 === 1) leaveNow()
        game.startNext()
        if (departureRound && seed % 2 === 0) leaveNow()
      }
      eq(game.state.config, config, 'the configuration is fixed')
      eq([game.state.initialPlayerCount, game.state.playerOrder], [4, ids])
    }
  }
  ok(departedRounds > 0, 'rounds won by the bot of a leaver were exercised')
})

// ── [12] Отказани команди ───────────────────────────────────────────────────

check('[12] отказани команди: повторено напускане, непознат профил, „връщане“, човешки ход след напускане, неправилни форми и подправени полета', () => {
  const game = new Game(4, 61, { target: UNLIMITED })
  for (let i = 0; i < 5; i += 1) game.step()
  const base = game.state
  const left = accepted(applyAsRuntime(base, leaveOf('bob'))).state
  const unchanged = (state: DominoMatchState, command: unknown, reason: string, message: string): void => {
    const counter = countingRandom(1)
    const before = canon(state)
    eq(rejected(applyAsRuntime(state, command, { random: counter.source }), message).reason, reason, message)
    eq(canon(state), before, `${message}: the state is unchanged`)
    eq(counter.calls(), 0, `${message}: no shuffle`)
  }
  // Повторено напускане.
  unchanged(left, leaveOf('bob'), 'already-left', 'a repeated departure')
  // Непознат профил (вкл. имена от прототипа на обектите).
  for (const stranger of ['zed', '', 'ann ', 'Ann', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'x'.repeat(129)]) {
    unchanged(left, leaveOf(stranger), stranger === '' || stranger.length > 128 ? 'malformed-command' : 'unknown-player', `unknown profile "${stranger.slice(0, 12)}"`)
  }
  // Неправилни форми.
  const forms: unknown[] = [
    { type: 'leave' }, { type: 'leave', playerId: 5 }, { type: 'leave', playerId: null }, { type: 'leave', playerId: ['ann'] }, { type: 'leave', playerId: '   ' },
    { type: 'leave', playerId: 'ann', reason: 'tired' }, { type: 'leave', playerId: 'ann', playerIds: ['ann'] }, { type: 'leave', playerId: 'ann', roundNo: 1 },
    { type: 'LEAVE', playerId: 'ann' }, { type: 'leave ', playerId: 'ann' }, null, undefined, 'leave', 5, [], [leaveOf('ann')], () => 1,
  ]
  for (const form of forms) unchanged(left, form, 'malformed-command', `malformed form ${JSON.stringify(form) ?? String(form)}`)
  // Опит за връщане: няма такава команда.
  for (const type of ['join', 'rejoin', 'return', 'resume', 'enter', 'take-over', 'takeover', 'sit', 'unleave', 'cancel-leave', 'bot-leave', 'eliminate']) {
    unchanged(left, { type, playerId: 'bob' }, 'malformed-command', `no way back: ${type}`)
  }
  // Човешки ход от напусналия — валидна команда, но отказана; напусналият остава напуснал.
  const mover = left.round.currentPlayerId!
  const moveFor = (state: DominoMatchState, playerId: string): Obj => ({ ...nextGameCommand(state, makeRng(3)), playerId })
  unchanged(left, moveFor(left, 'bob'), 'player-left', 'a human move of the leaver (valid identity)')
  unchanged(left, { ...moveFor(left, 'bob'), turnSeq: 999 }, 'player-left', 'a human move of the leaver (any identity)')
  unchanged(left, { type: 'draw', playerId: 'bob', roundNo: 1, turnSeq: left.round.turnSeq, step: left.round.step, slotId: '0123456789abcdef' }, 'player-left', 'a draw of the leaver')
  unchanged(left, { type: 'place', playerId: 'bob', roundNo: 1, turnSeq: left.round.turnSeq, step: left.round.step, tile: 0, end: 'north' }, 'player-left', 'invalid details do not matter: the player has left')
  ok(mover !== undefined, 'a player is on turn')
  // Неправилна форма от напусналия остава неправилна форма.
  unchanged(left, { type: 'place', playerId: 'bob' }, 'malformed-command', 'a malformed move of the leaver')
  // Подправени полета: клиентската команда не става по-доверена и не променя нищо.
  for (const extra of [{ bot: true }, { trusted: true }, { source: 'bot' }, { actor: 'bot' }, { control: 'bot' }, { channel: 'bot' }, { by: 'server' }, { admin: true }, { force: true }, { statuses: { bob: 'active' } }]) {
    unchanged(left, { ...moveFor(left, 'ann'), ...extra }, 'malformed-command', `forged field ${Object.keys(extra)[0]!}`)
    unchanged(left, { ...leaveOf('ann'), ...extra }, 'malformed-command', `forged field on leave ${Object.keys(extra)[0]!}`)
  }
  // Четене на полетата по веднъж: акцесор, който променя отговора, не може да подмени участника след проверката (Етап 3А: сесията е отделен аргумент).
  let reads = 0
  const sneaky = { type: 'place', matchId: left.matchId, roundNo: 1, turnSeq: left.round.turnSeq, step: left.round.step, tile: 0, get playerId(): string { reads += 1; return reads === 1 ? 'bob' : 'ann' } }
  eq(rejected(applyDominoClientCommand(left, sneaky, { actorId: 'bob', now: nextNow(left) })).reason, 'player-left', 'the first read decides: the leaver cannot pose as another player')
  eq(reads, 1, 'every field is read exactly once')
  let readsAsOther = 0
  const sneakyAsOther = { type: 'place', matchId: left.matchId, roundNo: 1, turnSeq: left.round.turnSeq, step: left.round.step, tile: 0, get playerId(): string { readsAsOther += 1; return readsAsOther === 1 ? 'bob' : 'ann' } }
  eq(rejected(applyDominoClientCommand(left, sneakyAsOther, { actorId: 'ann', now: nextNow(left) })).reason, 'actor-mismatch', 'the second read cannot turn the command into the session\'s own')
  eq(readsAsOther, 1)
  let leaveReads = 0
  const sneakyLeave = { type: 'leave', matchId: base.matchId, get playerId(): string { leaveReads += 1; return leaveReads === 1 ? 'cid' : 'dan' } }
  eq(accepted(applyDominoClientCommand(base, sneakyLeave, { actorId: 'cid', now: nextNow(base) })).state.statuses, { ann: 'active', bob: 'active', cid: 'leaving', dan: 'active' })
  eq(leaveReads, 1)
  // Прокси и странни обекти → неправилна форма, не изключение.
  unchanged(left, new Proxy(leaveOf('ann'), { ownKeys() { throw new Error('boom') } }), 'malformed-command', 'a proxy with a throwing ownKeys')
  unchanged(left, new Proxy(leaveOf('ann'), { get() { throw new Error('boom') } }), 'malformed-command', 'a proxy with a throwing get')
  class Sneaky { type = 'leave'; playerId = 'ann' }
  unchanged(left, new Sneaky(), 'malformed-command', 'a class instance')
  unchanged(left, Object.assign(Object.create({ type: 'leave' }), { playerId: 'ann' }), 'malformed-command', 'an inherited type')
  eq(accepted(applyAsRuntime(base, Object.assign(Object.create(null), leaveOf('ann')))).state.statuses.ann, 'leaving', 'a plain object without a prototype is a plain command')
  // Невалиден доверен контекст (идва от сървъра): грешка на сървъра, не отказ.
  for (const context of [null, undefined, 5, 'ann', {}, { actorId: '' }, { actorId: '   ' }, { actorId: 5 }, { actorId: 'x'.repeat(129) }, { actorId: 'ann', random: 1 }]) {
    throwsEngine(() => applyDominoClientCommand(left, { ...leaveOf('ann'), matchId: left.matchId }, context as never), 'invalid-input', `a broken client context ${JSON.stringify(context) ?? String(context)}`)
  }
  // Невалидна последователност и за бота: `bot-act` от по-късен ход върху по-ранно състояние, повторено `bot-act`.
  const seq = new Game(4, 62, { target: UNLIMITED })
  seq.stepUntil((state) => state.round.chain.ends !== null)
  const order = seq.state.round.playerOrder
  const ahead = order[(order.indexOf(seq.state.round.currentPlayerId!) + 1) % order.length]!
  seq.leave(ahead) // напуска играчът след текущия — още не е на ход
  const earlier = seq.state
  seq.stepUntil((state) => state.round.currentPlayerId === ahead)
  eq(getTestBotTurn(seq.state)!.playerId, ahead, 'the leaver\'s turn came')
  const later = seq.state
  const dueLater = dueBotAct(later)!
  eq(rejected(applyDominoSystemCommand(earlier, dueLater.command, { now: dueLater.now })).reason, 'future-command', 'a bot-act of a later turn on an earlier state')
  const played = accepted(botApply(later, randomViewStrategy(makeRng(2)))).state
  ok(['stale-command', 'round-pause', 'match-finished'].includes(rejected(applyDominoSystemCommand(played, dueLater.command, { now: played.updatedAt + 1 })).reason), 'the same bot-act twice')
})

// ── [13] Единственият механизъм за ход на бот ───────────────────────────────

check('[13] няма канал за единично действие на бот (Етап 3Д): ботът играе само през turn-timeout / bot-act; поле, копие, JSON, наследник и прокси не дават привилегия', () => {
  // Премахнатите имена не са част от интерфейса на двигателя.
  for (const name of ['applyDominoTrustedBotCommand', 'createDominoTrustedBotCommand', 'isDominoTrustedBotCommand', 'getDominoTrustedBotCommandControlEpoch', 'getDominoBotTurn']) {
    ok(!(name in engineApi), `${name} is not exported any more`)
  }
  const game = new Game(4, 71, { target: UNLIMITED })
  game.stepUntil((state) => state.round.chain.ends !== null && state.round.currentPlayerId !== 'bob')
  game.leave('bob')
  game.stepUntil((state) => state.round.currentPlayerId === 'bob' && state.round.step === 0)
  ok(game.state.phase === 'round-active' && game.state.round.currentPlayerId === 'bob', 'it is the leaver\'s turn')
  const state = game.state
  const before = canon(state)
  const turn = getTestBotTurn(state)!
  eq(turn.playerId, 'bob')
  const raw = commandFromView(turn.view, makeRng(9))
  const matchRaw = { ...raw, matchId: state.matchId }
  // Нищо, подадено като игрова команда на мястото на бота, не е привилегировано: клиентският вход го отказва, системният не знае такива команди.
  const forged: Array<[string, unknown]> = [
    ['the plain payload', raw],
    ['a payload with the match', matchRaw],
    ['a JSON copy', json(matchRaw)],
    ['a structured clone', structuredClone(matchRaw)],
    ['Object.assign', Object.assign({}, matchRaw)],
    ['an inheriting object', Object.create(matchRaw)],
    ['a proxy', new Proxy(matchRaw, {})],
    ['a frozen copy', Object.freeze({ ...matchRaw })],
    ['a payload with bot fields', { ...matchRaw, bot: true, trusted: true, source: 'bot', actor: 'bot' }],
    ['a symbol-tagged payload', { ...matchRaw, [Symbol.for('trusted')]: true }],
    ['null', null], ['a string', 'bot'], ['a number', 1], ['an array', [matchRaw]],
  ]
  for (const [name, value] of forged) {
    const viaClient = applyAsRuntime(state, value)
    ok(viaClient.status === 'rejected' && ['player-left', 'malformed-command', 'actor-mismatch'].includes(viaClient.reason), `${name}: the client channel refuses it (${viaClient.status === 'rejected' ? viaClient.reason : 'accepted'})`)
    eq(rejected(applyDominoSystemCommand(state, value, { now: nextNow(state) }), name).reason, 'malformed-command', `${name}: the system channel has no such command`)
  }
  eq(canon(state), before, 'refusals change nothing')
  // Същата команда през клиентския канал от името на напусналия е отказана; никое поле не я прави бот.
  eq(rejected(applyAsRuntime(state, matchRaw)).reason, 'player-left')
  for (const extra of [{ bot: true }, { trusted: true }, { source: 'bot' }, { actor: 'bot' }, { control: 'bot' }]) eq(rejected(applyAsRuntime(state, { ...raw, ...extra })).reason, 'malformed-command')
  eq(rejected(applyAsRuntime(state, { type: 'bot-place', playerId: 'bob', roundNo: 1, turnSeq: 1, step: 0, tile: 0 })).reason, 'malformed-command', 'there is no bot command type')
  // Планираното действие на бота е СИСТЕМНА команда: клиент не може да го подаде, а подправено е отказано по идентичността си.
  const due = dueBotAct(state)!
  const cmd = due.command
  eq(rejected(applyDominoClientCommand(state, cmd, { actorId: 'bob', now: due.now })).reason, 'malformed-command', 'a client cannot submit the scheduled bot action')
  eq(rejected(applyDominoSystemCommand(state, { ...cmd, playerId: 'ann' }, { now: due.now })).reason, 'not-your-turn', 'a bot-act for another seat')
  eq(rejected(applyDominoSystemCommand(state, { ...cmd, controlEpoch: (cmd.controlEpoch as number) + 1 }, { now: due.now })).reason, 'future-command', 'a bot-act of a later control')
  eq(rejected(applyDominoSystemCommand(state, { ...cmd, botActionAt: (cmd.botActionAt as number) + 1 }, { now: due.now + 1 })).reason, 'future-command', 'a bot-act of a later bot deadline')
  eq(rejected(applyDominoSystemCommand(state, cmd, { now: (cmd.botActionAt as number) - 1 })).reason, 'too-early', 'the bot acts at its scheduled time')
  for (const extra of [{ bot: true }, { trusted: true }, { decision: { action: 'place', tile: 0 } }, { tile: 0 }, { slotId: '0123456789abcdef' }]) {
    eq(rejected(applyDominoSystemCommand(state, { ...cmd, ...extra }, { now: due.now })).reason, 'malformed-command', `a bot-act cannot carry ${Object.keys(extra)[0]!}`)
  }
  // Решението на стратегията е само действието: поле извън него (участник, мач, идентичност на хода) или нещо друго — невалидно → резервният ход.
  const plainFallback = canon(accepted(botApply(state, FALLBACK_STRATEGY)).state)
  for (const extra of [{ playerId: 'ann' }, { playerId: 'bob' }, { matchId: 'other' }, { roundNo: 1 }, { turnSeq: state.round.turnSeq }, { step: 0 }, { type: 'place' }, { bot: true }]) {
    const withExtra: DominoBotStrategy = (view) => ({ ...chooseDominoFallbackBotDecision(view), ...extra })
    eq(canon(accepted(botApply(state, withExtra)).state), plainFallback, `the decision cannot carry ${Object.keys(extra)[0]!}: the fallback is played`)
  }
  // Ботът не може нищо друго: няма напускане, започване на рунд или администриране.
  for (const bad of [leaveOf('ann'), { type: 'start-next-round', roundNo: 1, turnSeq: 1 }, { type: 'leave' }, null, [], 5, { type: 'bot' }, { action: 'leave' }, { action: 'start-next-round' }, { action: 'place' }, { action: 'place', tile: 99 }, { action: 'place', tile: 1, end: 'north' }, { action: 'draw' }, { action: 'draw', slotId: 'zz' }]) {
    eq(canon(accepted(botApply(state, (() => bad) as DominoBotStrategy)).state), plainFallback, `the bot can do nothing else than a game action: ${JSON.stringify(bad)}`)
  }
  // `bot-act` важи само докато мястото е на бот и ходът е същият: повторено — остаряло.
  const done = accepted(botApply(state, FALLBACK_STRATEGY))
  eq(rejected(applyDominoSystemCommand(done.state, cmd, { now: done.state.updatedAt + 1 })).reason, 'stale-command', 'replaying a bot-act')
  // Човешко място: няма дължимо bot-act, а подправеното е отказано.
  const humanTurn = new Game(4, 72, { target: UNLIMITED })
  humanTurn.leave('cid')
  humanTurn.stepUntil((s) => s.round.currentPlayerId !== 'cid' && s.round.chain.ends !== null)
  eq(getTestBotTurn(humanTurn.state), null)
  eq(dueBotAct(humanTurn.state), null, 'no bot-act is due for a human seat')
  const humanState = humanTurn.state
  const humanId = humanState.round.currentPlayerId!
  const forgedAct = { type: 'bot-act', matchId: humanState.matchId, roundNo: humanState.round.roundNo, turnSeq: humanState.round.turnSeq, playerId: humanId, controlEpoch: humanState.controlEpoch[humanId]!, botActionAt: humanState.updatedAt }
  eq(rejected(applyDominoSystemCommand(humanState, forgedAct, { now: humanState.updatedAt + 1 })).reason, 'not-bot-turn', 'a forged bot-act for a human seat')
  game.playRound()
  eq(game.state.statuses.bob, 'eliminated')
  eq(rejected(applyDominoSystemCommand(game.state, cmd, { now: game.state.updatedAt + 1 })).reason, 'round-pause', 'in the pause nobody acts')
  game.startNext()
  eq(rejected(applyDominoSystemCommand(game.state, cmd, { now: game.state.updatedAt + 1 })).reason, 'stale-command', 'an old bot-act is refused in the next round')
  // Повредено състояние се отказва и на системния канал.
  throwsEngine(() => applyDominoSystemCommand({ ...state, phase: 'round-pause' } as DominoMatchState, cmd, { now: due.now }), 'invariant-violation', 'a corrupt state')
  // Замразените входове не се променят.
  deepFreeze(state)
  eq(accepted(botApply(state, FALLBACK_STRATEGY)).status, 'accepted')
})

// ── [14] След края на мача ──────────────────────────────────────────────────

/** След края на мача никоя команда няма ефект: нито игрова, нито напускане, нито системна, нито доверена; победителят и точките остават. */
function afterEndBattery(state: DominoMatchState, label: string, pending?: { command: Record<string, unknown>; now: number }): void {
  const before = canon(state)
  const winner = state.result!.winnerId
  const counter = countingRandom(9)
  const env = { random: counter.source }
  const round = state.round
  const identity = { roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  const refused: Obj[] = [
    ...state.playerOrder.map(leaveOf), leaveOf('nobody'), leaveOf('__proto__'),
    ...state.playerOrder.flatMap((playerId) => [
      { type: 'place', playerId, ...identity, tile: 0 },
      { type: 'place', playerId, ...identity, roundNo: round.roundNo + 1, tile: 0 },
      { type: 'draw', playerId, ...identity, slotId: '0123456789abcdef' },
    ]),
    { type: 'start-next-round', roundNo: round.roundNo, turnSeq: round.turnSeq },
    { type: 'start-next-round', roundNo: round.roundNo + 1, turnSeq: round.turnSeq + 1 },
    { type: 'start-next-round', roundNo: 1, turnSeq: 1 },
  ]
  if (round.status === 'playing') refused.push(nextGameCommand(state, makeRng(5)))
  for (const command of refused) eq(rejected(applyAsRuntime(state, command, env), `${label}: ${canon(command).slice(0, 60)}`).reason, 'match-finished', `${label}: ${canon(command).slice(0, 60)}`)
  for (const malformed of [null, { type: 'dance' }, { type: 'leave' }, { type: 'start-next-round' }, [], 5]) eq(rejected(applyAsRuntime(state, malformed, env)).reason, 'malformed-command', `${label}: malformed stays malformed`)
  // След края няма бот на ход: нито дължимо bot-act, нито ефект от системните команди на бота (стратегията изобщо не се пита); създадено преди края — също няма ефект.
  eq(dueBotAct(state), null, `${label}: no bot-act is due after the end`)
  let asked = 0
  const spy: DominoBotStrategy = () => { asked += 1; return null }
  for (const playerId of state.playerOrder) {
    const botAct = { type: 'bot-act', matchId: state.matchId, roundNo: round.roundNo, turnSeq: round.turnSeq, playerId, controlEpoch: state.controlEpoch[playerId]!, botActionAt: state.updatedAt }
    const timeout = { type: 'turn-timeout', matchId: state.matchId, roundNo: round.roundNo, turnSeq: round.turnSeq, controlEpoch: state.controlEpoch[playerId]! }
    eq(rejected(applyDominoSystemCommand(state, botAct, { now: state.updatedAt + 1, botStrategy: spy })).reason, 'match-finished', `${label}: a bot-act for ${playerId} after the end`)
    eq(rejected(applyDominoSystemCommand(state, timeout, { now: state.updatedAt + 1, botStrategy: spy })).reason, 'match-finished', `${label}: a turn-timeout for ${playerId} after the end`)
  }
  eq(asked, 0, `${label}: the strategy is not asked after the end`)
  if (pending !== undefined) eq(rejected(applyDominoSystemCommand(state, pending.command, { now: Math.max(pending.now, state.updatedAt + 1), botStrategy: spy })).reason, 'match-finished', `${label}: a bot-act due before the end`)
  eq(asked, 0, `${label}: the strategy is not asked for a bot-act of a finished match`)
  eq(counter.calls(), 0, `${label}: nothing is reshuffled`)
  eq(canon(state), before, `${label}: the final state is unchanged`)
  eq(state.result!.winnerId, winner)
  eq(createDominoStartNextRoundCommand(state), null)
  eq(getTestBotTurn(state), null, `${label}: no bot after the end`)
}

check('[14] след финализиране никоя команда няма ефект (игрова, напускане, системна, на бот); победителят не се променя', () => {
  // Край по цел с напуснали участници.
  const byTarget = searchSeeds(200, 'a match won by the target with an eliminated player', (seed) => {
    const game = new Game(4, seed, { target: 30 })
    game.leave('bob')
    game.playMatch()
    return game.state.result!.reason === 'target' ? game : null
  })
  afterEndBattery(byTarget.value.state, 'target')
  eq(byTarget.value.state.statuses.bob, 'eliminated')
  // Край с последен останал: в рунд, в пауза.
  const inRound = new Game(4, 7, { target: UNLIMITED })
  inRound.stepUntil((s) => s.round.chain.ends !== null && s.round.currentPlayerId === 'bob')
  inRound.leave('bob')
  // `bot-act`, дължимо ПРЕДИ финализирането (ботът на bob е на ход), не действа след него.
  const pending = dueBotAct(inRound.state)!
  for (const id of ['cid', 'dan']) inRound.leave(id)
  eq(inRound.state.result, { winnerId: 'ann', reason: 'last-remaining', winnerControlledByBot: false })
  afterEndBattery(inRound.state, 'last-remaining in a round', pending)
  const inPause = new Game(4, 8, { target: UNLIMITED })
  inPause.playRound()
  for (const id of ['dan', 'cid', 'ann']) inPause.leave(id)
  eq(inPause.state.result, { winnerId: 'bob', reason: 'last-remaining', winnerControlledByBot: false })
  afterEndBattery(inPause.state, 'last-remaining in a pause')
  // Победителят не може да смени резултата с по-късно напускане, нито друг да стане победител.
  for (const state of [byTarget.value.state, inRound.state, inPause.state]) {
    for (const id of state.playerOrder) eq(rejected(applyAsRuntime(state, leaveOf(id))).reason, 'match-finished')
  }
})

// ── [15] JSON, замразени входове, детерминираност ───────────────────────────

type Sample = { name: string; state: DominoMatchState }

function phaseSamples(): Sample[] {
  const samples: Sample[] = []
  const add = (name: string, state: DominoMatchState): void => { samples.push({ name, state }) }
  const g1 = new Game(4, 11, { target: 100 })
  add('r1-start', g1.state)
  const g2 = new Game(4, 12, { target: UNLIMITED })
  for (let i = 0; i < 5; i += 1) g2.step()
  g2.leave('bob')
  for (let i = 0; i < 4; i += 1) g2.step()
  add('r1-mid-leaving', g2.state)
  const g3 = new Game(4, 13, { target: UNLIMITED })
  g3.leave('bob')
  g3.leave('cid')
  for (let i = 0; i < 6; i += 1) g3.step()
  add('r1-two-leaving', g3.state)
  const departed = searchSeeds(4000, 'a departed winner sample', (seed) => {
    const r = roundWithLeavers(seed, ['bob', 'cid'])
    const summary = r.game.state.lastRound!
    return r.game.state.lastRoundAward!.reason === 'departed-winner' && summary.result.kind === 'winner' && summary.result.awardedPoints >= 1 ? r.game : null
  })
  add('pause-departed-winner', departed.value.state)
  const g5 = new Game(4, 15, { target: UNLIMITED })
  g5.playRound()
  g5.leave('cid')
  add('pause-left-in-pause', g5.state)
  // Четирима → трима → двама; кръгът с двама след рунд 2 е спечелен от участник с право и с точки (за целеви повреди на начисляването).
  const chain = searchSeeds(200, 'a 4 → 3 → 2 chain with an awarded round', (seed) => {
    const g = new Game(4, seed, { target: UNLIMITED })
    g.leave('bob')
    g.playRound()
    const afterLeaver = g.state
    g.startNext()
    const r2Start = g.state
    for (let i = 0; i < 6; i += 1) g.step()
    g.leave('cid')
    for (let i = 0; i < 3; i += 1) g.step()
    const r2Mid = g.state
    g.playRound()
    const award = g.state.lastRoundAward!
    if (award.reason !== 'winner' || award.points < 1) return null
    const pause3 = g.state
    g.startNext()
    return { afterLeaver, r2Start, r2Mid, pause3, r3Start: g.state }
  })
  add('pause-after-leaver', chain.value.afterLeaver)
  add('r2-3p-start', chain.value.r2Start)
  add('r2-3p-mid-leaving', chain.value.r2Mid)
  add('pause-3p', chain.value.pause3)
  add('r3-2p-start', chain.value.r3Start)
  const skipped = searchSeeds(200, 'a skipped starter', (seed) => {
    const game = new Game(4, seed, { target: UNLIMITED })
    game.playRound()
    const intended = game.state.lastRound!.nextStarter.playerId
    game.leave(intended)
    game.startNext()
    return game
  })
  add('r2-skipped-starter', skipped.value.state)
  const byTarget = searchSeeds(200, 'finished by the target', (seed) => {
    const game = new Game(4, seed, { target: 30 })
    game.leave('bob')
    game.playMatch()
    return game.state.result!.reason === 'target' ? game : null
  })
  add('finished-target-eliminated', byTarget.value.state)
  const g9 = new Game(2, 19, { target: UNLIMITED })
  for (let i = 0; i < 5; i += 1) g9.step()
  g9.leave('ann')
  add('abandoned-r1', g9.state)
  const g10 = new Game(4, 20, { target: UNLIMITED })
  g10.playRound()
  g10.startNext()
  for (let i = 0; i < 5; i += 1) g10.step()
  for (const id of ['bob', 'cid', 'dan']) g10.leave(id)
  add('abandoned-r2', g10.state)
  const g11 = new Game(2, 21, { target: UNLIMITED })
  g11.playRound()
  g11.leave('bob')
  add('finished-last-in-pause', g11.state)
  return samples
}

const SAMPLES = phaseSamples()

/** Продължава стъпка по стъпка (напускане, ход, бот, нов рунд) с фиксирани семена; връща следите. */
function continueFrom(start: DominoMatchState, seed: number, steps: number): string[] {
  const rng = makeRng(seed)
  const random = seeded(seed)
  const trace: string[] = []
  let state = start
  for (let i = 0; i < steps && state.phase !== 'finished'; i += 1) {
    let result: DominoMatchCommandResult
    if (state.phase === 'round-pause') result = applyAsRuntime(state, createDominoStartNextRoundCommand(state)!, { random })
    else if (i % 11 === 5 && activeIdsOf(state).length > 1) result = applyAsRuntime(state, leaveOf(pick(activeIdsOf(state), rng)), { random })
    else if (getTestBotTurn(state) !== null) result = botApply(state, randomViewStrategy(rng))
    else result = applyAsRuntime(state, nextGameCommand(state, rng), { random })
    const outcome = accepted(result, 'continue')
    state = outcome.state
    trace.push(canon({ state, events: outcome.events }))
  }
  return trace
}

check('[15] JSON възстановяване, замразени входове и детерминираност във всички фази (с напуснали, елиминирани, прекъснат рунд)', () => {
  const names = new Set(SAMPLES.map((sample) => sample.name))
  for (const name of ['r1-start', 'r1-mid-leaving', 'r1-two-leaving', 'pause-departed-winner', 'pause-left-in-pause', 'pause-after-leaver', 'r2-3p-start', 'r2-3p-mid-leaving', 'pause-3p', 'r3-2p-start', 'r2-skipped-starter', 'finished-target-eliminated', 'abandoned-r1', 'abandoned-r2', 'finished-last-in-pause']) ok(names.has(name), `the sample ${name} exists`)
  for (const { name, state } of SAMPLES) {
    eq(findDominoMatchViolations(state), [], `${name}: valid`)
    const restored = json(state)
    eq(canon(restored), canon(state), `${name}: the JSON restore loses nothing`)
    eq(findDominoMatchViolations(restored), [], `${name}: the restored state is valid`)
    assertDominoMatchState(restored)
    eq(canon(createDominoMatchView(restored, null)), canon(createDominoMatchView(state, null)), `${name}: the same view`)
    eq(restored.statuses, state.statuses)
    // Продължение от оригинала и от възстановеното копие — идентично, при всяка фаза.
    if (state.phase !== 'finished') eq(continueFrom(restored, 3, 40), continueFrom(state, 3, 40), `${name}: continuing from the restored state gives the same result`)
    else afterEndBattery(restored, name)
    // Детерминираност.
    const command: unknown = state.phase === 'finished' ? leaveOf('ann') : state.phase === 'round-pause' ? createDominoStartNextRoundCommand(state) : leaveOf(activeIdsOf(state)[0]!)
    const first = applyAsRuntime(state, command, { random: seeded(8) })
    const second = applyAsRuntime(json(state), json(command), { random: seeded(8) })
    eq(canon(first), canon(second), `${name}: the same input gives the same result`)
    // Замразени входове: нищо не се променя и нищо не се записва в тях; резултатът не споделя обекти с входа.
    const frozen = deepFreeze(json(state))
    const frozenCommand = deepFreeze(json(command))
    const before = canon(frozen)
    const third = applyAsRuntime(frozen, frozenCommand, { random: seeded(8) })
    eq(canon(third), canon(first), `${name}: frozen inputs work`)
    eq(canon(frozen), before, `${name}: the input is not changed`)
    if (third.status === 'accepted') {
      ok(!Object.isFrozen(third.state) && third.state.statuses !== frozen.statuses && third.state.round !== frozen.round, `${name}: the result shares no objects with the input`)
      third.state.statuses.ann = 'eliminated'
      eq(canon(frozen), before, `${name}: writing to the result does not reach the input`)
    }
    if (state.phase === 'round-active') {
      const turn = getTestBotTurn(frozen)
      if (turn !== null) {
        const bot = botApply(frozen, randomViewStrategy(makeRng(4)))
        eq(bot.status, 'accepted', `${name}: a frozen state works for the bot`)
        eq(canon(frozen), before)
      }
    }
  }
})

// ── [16] Защитени изгледи и проекция на събитията ───────────────────────────

const ROUND_VIEW_KEYS = ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer']
const MATCH_VIEW_KEYS = ['initialPlayerCount', 'lastRound', 'lastRoundAward', 'matchId', 'pause', 'phase', 'players', 'result', 'round', 'roundNo', 'scores', 'targetScore', 'timing', 'turnSeconds']
const viewersOf = (state: DominoMatchState): Array<string | null> => [...state.playerOrder, null, 'stranger']

/** Състояние със същата публична картина за `viewer`, но други скрити плочки (ръце на другите, на напусналите, купчината). Напусналият зрител не пази нищо. */
function hiddenTwin(state: DominoMatchState, viewer: string | null, rng: () => number): DominoMatchState | null {
  const keep = viewer !== null && state.statuses[viewer] === 'active' ? viewer : null
  const twin = json(state)
  const owners = state.round.status === 'playing' ? state.round.playerOrder.filter((id) => id !== keep) : []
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

check('[16] защитени изгледи: напусналият вижда като наблюдател; без скритите ръце и купчината; прекъснатият рунд е „abandoned“; близнаци', () => {
  const rng = makeRng(16)
  let twins = 0
  let departedViews = 0
  for (const { name, state } of SAMPLES) {
    const before = canon(state)
    for (const viewer of viewersOf(state)) {
      const view = createDominoMatchView(state, viewer)
      eq(Object.keys(view).sort(), MATCH_VIEW_KEYS, `${name}: the match view has only the whitelisted fields`)
      eq(Object.keys(view.round).sort(), ROUND_VIEW_KEYS, `${name}: the round view has only the whitelisted fields`)
      eq(json(view), view, `${name}: plain JSON`)
      eq(view.players, state.playerOrder.map((playerId) => ({
        playerId, status: state.statuses[playerId], control: state.control[playerId], controlEpoch: state.controlEpoch[playerId], // Етап 3В
        canResume: state.phase !== 'finished' && state.statuses[playerId] === 'active' && state.control[playerId] === 'bot', resumePending: false, score: state.scores[playerId], // в 2В няма отложено връщане (Етап 3Г)
      })))
      eq(view.scores, state.playerOrder.map((playerId) => ({ playerId, score: state.scores[playerId] })))
      eq(view.result, state.result)
      const status = viewer === null ? null : state.statuses[viewer] ?? null
      const sees = status === 'active'
      // Напусналите (leaving и eliminated) и външните са наблюдатели: нито собствена ръка, нито позиции за теглене, нито действия.
      if (sees) {
        eq(view.round.own!.hand, state.round.hands[viewer!], `${name}: an active player sees his own tiles`)
        eq(view.round.viewer, { playerId: viewer, role: 'player' })
      } else {
        eq(view.round.own, null, `${name}: ${String(viewer)} (${String(status)}) has no hand and no actions`)
        eq(view.round.viewer, { playerId: null, role: 'spectator' })
        if (status === 'leaving' || status === 'eliminated') departedViews += 1
      }
      const slotIds = new Set(JSON.stringify(view).match(/[0-9a-f]{16}/g) ?? [])
      const ownSlots = new Set(view.round.own?.actions.draw?.slotIds ?? [])
      ok([...slotIds].every((slot) => ownSlots.has(slot)), `${name}: only the mover's own draw positions are visible`)
      if (!sees || state.round.currentPlayerId !== viewer) eq(slotIds.size, 0, `${name}: no positions for anyone but an active player on turn`)
      for (const forbidden of ['starterId', 'mandatoryTile', 'lastAccepted', 'boneyard"']) ok(!JSON.stringify(view.round).includes(forbidden), `${name}: the round view has no ${forbidden}`)
      ok(!JSON.stringify(view).includes('statuses'), `${name}: no internal statuses`)
      // Обобщение и начисляване — само за приключил рунд.
      if (state.round.status === 'finished') {
        eq(view.lastRound, state.lastRound)
        eq(view.lastRoundAward, state.lastRoundAward)
        ok(view.lastRound !== state.lastRound && view.lastRoundAward !== state.lastRoundAward, `${name}: no shared objects`)
      } else eq([view.lastRound, view.lastRoundAward], [null, null], `${name}: nothing of a previous round while a round is played or abandoned`)
      // Прекъснат рунд: без ход, без действия, без обобщение.
      if (state.phase === 'finished' && state.round.status === 'playing') {
        eq([view.round.status, view.round.turn, view.round.currentPlayerId], ['abandoned', null, null], `${name}: an abandoned round has no turn`)
        eq(view.round.own === null ? null : view.round.own.actions, view.round.own === null ? null : { moves: [], draw: null }, `${name}: no actions in an abandoned round`)
        eq(view.pause, null)
      }
      if (state.phase === 'round-pause') eq(view.pause, { roundNo: state.round.roundNo, durationMs: 5000, nextStarterId: resolveDominoNextStarterOfMatch(state)! })
      else eq(view.pause, null)
      // Близнаци: същите публични данни и собствена ръка, други скрити плочки → един и същ изглед.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const twin = hiddenTwin(state, viewer, rng)
        if (twin === null) continue
        twins += 1
        eq(canon(createDominoMatchView(twin, viewer)), canon(view), `${name}: the view of ${String(viewer)} depends on hidden tiles`)
        break
      }
    }
    eq(canon(state), before, `${name}: creating views changes nothing`)
  }
  // Още близнаци: състояния по хода на мачове с напуснали (трима и двама играчи, бот на напусналото място).
  for (let seed = 1; seed <= 6; seed += 1) {
    const game = new Game(4, 900 + seed, { target: UNLIMITED })
    game.leave('bob')
    for (let i = 0; i < 6; i += 1) game.step()
    game.playRound()
    game.startNext()
    for (let i = 0; i < 5; i += 1) game.step()
    game.leave('cid')
    game.playRound()
    for (const [index, state] of game.states.entries()) {
      if (index % 3 !== 0) continue
      for (const viewer of viewersOf(state)) {
        const twin = hiddenTwin(state, viewer, rng)
        if (twin === null) continue
        twins += 1
        eq(canon(createDominoMatchView(twin, viewer)), canon(createDominoMatchView(state, viewer)), `game ${seed}/${index}: the view of ${String(viewer)} depends on hidden tiles`)
      }
    }
  }
  ok(twins > 80, `${twins} hidden twins were compared`)
  ok(departedViews > 20, `${departedViews} views of departed players`)
  // Напусналият не вижда нищо повече от наблюдател: собствената му ръка не го отличава от непознат.
  const mid = SAMPLES.find((sample) => sample.name === 'r1-mid-leaving')!.state
  eq(canon(createDominoMatchView(mid, 'bob')), canon(createDominoMatchView(mid, 'stranger')), 'a leaver sees exactly what a stranger sees')
  ok(createDominoMatchView(mid, 'ann').round.own !== null, 'an active player still has his hand')
  // Ботът (само сървърът) вижда своето място — не и чужди ръце.
  const turn = getTestBotTurn(SAMPLES.find((sample) => sample.name === 'r1-mid-leaving')!.state)
  if (turn !== null) {
    eq(turn.playerId, mid.round.currentPlayerId)
    const text = JSON.stringify(turn.view)
    for (const other of mid.round.playerOrder.filter((id) => id !== turn.playerId)) ok(turn.view.players.find((player) => player.playerId === other)!.handCount === mid.round.hands[other]!.length && !text.includes(`"${other}":[`), 'the bot sees only counts of the other hands')
  }
})

check('[16б] проекция на събитията: напусналият не получава плочки (дори когато ботът тегли на мястото му); събитията на мача са публични; нужно е състоянието след прехода', () => {
  let botDraws = 0
  let humanDraws = 0
  let departedEvents = 0
  for (let seed = 1; seed <= 24; seed += 1) {
    const game = new Game(4, 300 + seed, { target: UNLIMITED })
    game.leave('bob')
    game.playRound()
    game.startNext()
    for (let i = 0; i < 4; i += 1) game.step()
    game.leave('cid')
    game.playRound()
    game.leave('ann') // → победа на последния останал (dan след елиминиране? не: остават ann и dan; напуска ann → dan печели)
    for (const [index, events] of game.eventLog.entries()) {
      const state = game.states[index]!
      for (const viewer of [...idsFor(4), null, 'stranger']) {
        const projected = projectDominoMatchEvents(events, viewer, state)
        eq(projected.length, events.length)
        eq(json(projected), projected, 'projected events are plain JSON')
        for (const [position, view] of projected.entries()) {
          const raw = events[position]!
          eq(view.type, raw.type)
          if (raw.type === 'tile-drawn') {
            const ownerActive = state.statuses[raw.playerId] === 'active'
            const sees = viewer === raw.playerId && ownerActive
            eq('tile' in view, sees, 'only an active drawing player sees the tile')
            eq('slotId' in view, sees)
            if (ownerActive) humanDraws += 1
            else { botDraws += 1; ok(!('tile' in view) && !('slotId' in view), 'the tile drawn by the bot for a leaver is shown to nobody') }
          }
          if (raw.type === 'round-scored' && view.type === 'round-scored') {
            eq(Object.keys(view).sort(), ['award', 'scores', 'summary', 'type'])
            eq(view.award, raw.award)
            ok(view.award !== raw.award && view.summary !== raw.summary, 'no shared objects with the raw event')
          }
          if (raw.type === 'player-left' || raw.type === 'player-eliminated') {
            departedEvents += 1
            eq(canon(view), canon(raw), 'departure events are public')
            ok(JSON.stringify(raw).length > 2, 'and serialisable')
          }
          if (raw.type === 'match-finished') eq(Object.keys(view).sort(), ['reason', 'scores', 'type', 'winnerControlledByBot', 'winnerId'])
        }
      }
      for (const event of events) {
        if (['tile-placed', 'tile-drawn', 'turn-passed', 'turn-started', 'round-ended'].includes(event.type)) throwsEngine(() => JSON.stringify(event), 'invalid-input', 'raw round event')
      }
    }
  }
  ok(botDraws > 10 && humanDraws > 10 && departedEvents > 40, `${botDraws} bot draws, ${humanDraws} human draws, ${departedEvents} departure events`)
  const sample = SAMPLES[0]!.state
  throwsEngine(() => projectDominoMatchEvents([], null, undefined as unknown as DominoMatchState), 'invalid-input', 'the state after the transition is required')
  throwsEngine(() => projectDominoMatchEvents([{ type: 'nope' } as unknown as DominoMatchEvent], null, sample), 'invalid-input', 'unknown event type')
})

// ── [17] Повредени състояния ────────────────────────────────────────────────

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
      variants.push('', `${original}x`, 'ghost', 5, null, 'active', 'leaving', 'eliminated', 'winner', 'tie', 'departed-winner', 'target', 'last-remaining')
      for (const id of PLAYER_IDS) if (id !== original) variants.push(id)
      if (/^[0-9a-f]{16}$/.test(original)) variants.push('0123456789abcdef', 'fedcba9876543210')
    } else if (original === null) variants.push(0, 'x', {}, [])
    else if (Array.isArray(original)) variants.push(null, 'x', {}, original.slice(0, -1), [...original, original[0] ?? 0])
    else if (typeof original === 'object') variants.push(null, 'x', [], {}, { ...(original as Obj), __extra: 1 })
    for (const variant of variants) {
      if (JSON.stringify(variant) === JSON.stringify(original)) continue
      const mutated = json(state)
      const parent = get(mutated, parentPath) as Obj
      parent[key as string] = variant
      yield { path: `${label} -> ${JSON.stringify(variant)?.slice(0, 40)}`, mutated }
    }
    if (!Array.isArray(get(state, parentPath))) {
      const mutated = json(state)
      delete (get(mutated, parentPath) as Obj)[key as string]
      yield { path: `${label} -> <deleted>`, mutated }
    }
  }
}

/** Единичните промени, които са неизбежни — фактите, които не могат да се възстановят от компактния snapshot; всяка друга промяна се хваща. */
const UNAVOIDABLE: Array<{ name: string; pattern: RegExp; when?: (state: DominoMatchState) => boolean }> = [
  { name: 'matchId (всеки валиден идентификатор)', pattern: /^matchId -> "/ },
  { name: 'config.roundPauseMs (всяка валидна пауза)', pattern: /^config\.roundPauseMs -> / },
  { name: 'config.dealMs (всяко валидно раздаване, когато раздаването е минало)', pattern: /^config\.dealMs -> / },
  { name: 'updatedAt (само долна граница: не по-рано от началото на срока)', pattern: /^updatedAt -> / },
  { name: 'config.targetScore (всяка цел, съгласувана с точките)', pattern: /^config\.targetScore -> / },
  { name: 'scores.* (точки, които не са определени от последния рунд)', pattern: /^scores\.[^.]+ -> / },
  { name: 'statuses.* (друг валиден статус: кой е напуснал се пази само там)', pattern: /^statuses\.[^.]+ -> "(active|leaving|eliminated)"$/ },
  { name: 'round.boneyard.*.slotId (непрозрачен идентификатор)', pattern: /^round\.boneyard\.\d+\.slotId -> / },
  { name: 'round.lastAccepted.step (само горна граница)', pattern: /^round\.lastAccepted\.step -> / },
  { name: 'round.starterId (рунд 1 след първата плочка; прекъснат рунд)', pattern: /^round\.starterId -> /, when: (state) => state.roundNo === 1 || state.phase === 'finished' },
  { name: 'lastRound.starterId / lastRound.players.*.tiles (обобщение на минал рунд при рунд, който тече или е прекъснат)', pattern: /^lastRound\.(starterId|players\.\d+\.tiles(\.\d+)?) -> /, when: (state) => state.round.status === 'playing' },
]

check('[17] повредени състояния: целеви повреди с точния код; матрица от единични промени (всичко се хваща, освен документираните неизбежни класове)', () => {
  const byName = (name: string): DominoMatchState => SAMPLES.find((sample) => sample.name === name)!.state
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => {
    const copy = json(state) as Loose
    edit(copy)
    return copy
  }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }
  const r1Start = byName('r1-start')
  const r1Leaving = byName('r1-mid-leaving')
  const departed = byName('pause-departed-winner')
  const leftInPause = byName('pause-left-in-pause')
  const r2Three = byName('r2-3p-start')
  const pause3 = byName('pause-3p')
  const skipped = byName('r2-skipped-starter')
  const byTarget = byName('finished-target-eliminated')
  const abandoned1 = byName('abandoned-r1')
  const abandoned2 = byName('abandoned-r2')
  const lastInPause = byName('finished-last-in-pause')

  // Статуси.
  expectCode(mutate(r1Start, (s) => { delete s.statuses }), 'match-structure', 'missing statuses')
  expectCode(mutate(r1Start, (s) => { s.statuses = null }), 'match-players', 'statuses not an object')
  expectCode(mutate(r1Start, (s) => { s.statuses.zed = 'active' }), 'match-players', 'an extra status')
  expectCode(mutate(r1Start, (s) => { delete s.statuses.ann }), 'match-players', 'a missing status')
  expectCode(mutate(r1Start, (s) => { s.statuses.ann = 'gone' }), 'match-players', 'an unknown status')
  expectCode(mutate(r1Start, (s) => { s.statuses.ann = 'eliminated' }), 'match-players', 'an eliminated player inside an active round')
  expectCode(mutate(r1Leaving, (s) => { s.statuses.bob = 'eliminated' }), 'match-players', 'an eliminated player still in the round')
  expectCode(mutate(departed, (s) => { s.statuses.bob = 'leaving' }), 'match-players', 'leaving outside an active round')
  expectCode(mutate(lastInPause, (s) => { s.statuses.ann = 'leaving' }), 'match-players', 'leaving in a finished match')
  expectCode(mutate(pause3, (s) => { s.statuses.bob = 'active' }), 'match-players', 'an active player who took no part in the round')
  expectCode(mutate(r2Three, (s) => { s.statuses.bob = 'active' }), 'match-players', 'an active round without an active player')
  expectCode(mutate(leftInPause, (s) => { for (const id of ['ann', 'bob', 'cid']) s.statuses[id] = 'eliminated' }), 'match-players', 'an unfinished match with one player left')
  expectCode(mutate(leftInPause, (s) => { for (const id of ['ann', 'bob', 'cid', 'dan']) s.statuses[id] = 'eliminated' }), 'match-players', 'nobody left')
  expectCode(mutate(r2Three, (s) => { s.roundNo = 1; s.round.roundNo = 1; s.lastRound = null; s.lastRoundAward = null }), 'match-round', 'a first round played by fewer players')
  expectCode(mutate(r1Start, (s) => { s.initialPlayerCount = 2 }), 'match-players', 'initial player count')
  // Започващ след елиминиране.
  expectCode(mutate(r2Three, (s) => { s.round.starterId = s.round.playerOrder.find((id: string) => id !== s.round.starterId) }), 'match-round', 'a starter other than the planned one')
  expectCode(mutate(skipped, (s) => { s.round.starterId = s.round.playerOrder.find((id: string) => id !== s.round.starterId) }), 'match-round', 'a wrong starter after a skipped seat')
  expectCode(mutate(skipped, (s) => { s.round.starterId = skipped.lastRound!.nextStarter.playerId }), 'match-round', 'the eliminated planned starter cannot start')
  // Начисляване.
  expectCode(mutate(departed, (s) => { s.lastRoundAward = null }), 'match-summary', 'a summary without its award')
  expectCode(mutate(r1Start, (s) => { s.lastRoundAward = { playerId: null, points: 0, reason: 'tie' } }), 'match-summary', 'an award without a summary')
  expectCode(mutate(departed, (s) => { s.lastRoundAward = { playerId: s.lastRound.result.winnerId, points: s.lastRound.result.awardedPoints, reason: 'winner' } }), 'match-scores', 'an award that was never applied to the scores')
  expectCode(mutate(departed, (s) => { s.lastRoundAward.reason = 'winner' }), 'match-summary', 'winner reason without a recipient')
  expectCode(mutate(departed, (s) => { s.lastRoundAward.reason = 'tie' }), 'match-summary', 'tie award on a winner summary')
  expectCode(mutate(departed, (s) => { s.lastRoundAward.points = 3 }), 'match-summary', 'a departed winner with points')
  expectCode(mutate(departed, (s) => { s.statuses[s.lastRound.result.winnerId] = 'active' }), 'match-summary', 'a departed winner who is still active')
  expectCode(mutate(pause3, (s) => { s.lastRoundAward.reason = 'departed-winner'; s.lastRoundAward.playerId = null; s.lastRoundAward.points = 0 }), 'match-summary', 'departed winner who has the right to win')
  expectCode(mutate(pause3, (s) => { s.lastRoundAward.reason = 'tie'; s.lastRoundAward.playerId = null; s.lastRoundAward.points = 0 }), 'match-summary', 'a tie award on a winner summary')
  expectCode(mutate(pause3, (s) => { s.lastRoundAward.points += 1 }), 'match-summary', 'wrong awarded points')
  expectCode(mutate(pause3, (s) => { s.lastRoundAward.playerId = s.playerOrder.find((id: string) => id !== s.lastRoundAward.playerId) }), 'match-summary', 'wrong recipient')
  expectCode(mutate(pause3, (s) => { s.lastRoundAward.extra = 1 }), 'match-summary', 'an extra award field')
  expectCode(mutate(pause3, (s) => { const w = s.lastRoundAward.playerId as string; if (w !== null) s.scores[w] = 0 }), 'match-scores', 'the awarded points are not in the scores')
  // Резултат и край.
  expectCode(mutate(byTarget, (s) => { s.statuses[s.result.winnerId] = 'eliminated' }), 'match-result', 'a target winner who left')
  expectCode(mutate(byTarget, (s) => { s.statuses[s.result.winnerId] = 'leaving' }), 'match-result', 'a target winner who is leaving')
  expectCode(mutate(byTarget, (s) => { s.result.reason = 'last-remaining' }), 'match-result', 'last-remaining with several players with the right to win')
  expectCode(mutate(abandoned1, (s) => { s.result.reason = 'target' }), 'match-result', 'target reason on an abandoned round')
  expectCode(mutate(abandoned1, (s) => { s.result = null }), 'match-result', 'a finished match without a winner')
  expectCode(mutate(abandoned1, (s) => { s.result.winnerId = s.playerOrder.find((id: string) => id !== s.result.winnerId) }), 'match-result', 'the leaver as the winner')
  expectCode(mutate(abandoned1, (s) => { s.statuses[s.result.winnerId] = 'eliminated' }), 'match-result', 'the last remaining player is not active')
  expectCode(mutate(abandoned2, (s) => { s.statuses.bob = 'active' }), 'match-result', 'two players with the right to win at the end')
  expectCode(mutate(abandoned2, (s) => { s.phase = 'round-active' }), 'match-players', 'an abandoned round with a running phase')
  expectCode(mutate(abandoned2, (s) => { s.scores[s.result.winnerId] = s.config.targetScore }), 'match-result', 'a last-remaining match with a score that reached the target')
  expectCode(mutate(lastInPause, (s) => { s.round.status = 'playing' }), 'match-round', 'a corrupt round')
  expectCode(mutate(departed, (s) => { s.result = { winnerId: 'ann', reason: 'last-remaining', winnerControlledByBot: false } }), 'match-result', 'a result before the end')
  // Всички функции отказват повредено състояние.
  const corrupt = mutate(departed, (s) => { s.phase = 'round-active' }) as DominoMatchState
  throwsEngine(() => applyAsRuntime(corrupt, leaveOf('ann')), 'invariant-violation', 'apply on a corrupt state')
  throwsEngine(() => applyAsRuntime(corrupt, null), 'invariant-violation', 'even a malformed command on a corrupt state')
  throwsEngine(() => createDominoMatchView(corrupt, 'ann'), 'invariant-violation', 'view of a corrupt state')
  throwsEngine(() => createDominoStartNextRoundCommand(corrupt), 'invariant-violation', 'next-round command of a corrupt state')
  throwsEngine(() => getTestBotTurn(corrupt), 'invariant-violation', 'bot turn of a corrupt state')
  throwsEngine(() => botApply(corrupt), 'invariant-violation', 'bot-act of a corrupt state')

  // Матрица.
  const matrixStates = ['r1-start', 'r1-mid-leaving', 'pause-departed-winner', 'pause-left-in-pause', 'r2-skipped-starter', 'r2-3p-mid-leaving', 'finished-target-eliminated', 'abandoned-r2', 'finished-last-in-pause'].map(byName)
  const survivors = new Map<string, number>()
  const unknown: string[] = []
  let total = 0
  let caught = 0
  for (const state of matrixStates) {
    for (const { path, mutated } of mutations(json(state) as unknown as Obj)) {
      total += 1
      if (findDominoMatchViolations(mutated).length > 0) { caught += 1; continue }
      const known = UNAVOIDABLE.find((entry) => entry.pattern.test(path) && (entry.when === undefined || entry.when(state)))
      if (known === undefined) { unknown.push(`${state.phase}/${state.roundNo}: ${path}`); continue }
      survivors.set(known.name, (survivors.get(known.name) ?? 0) + 1)
    }
  }
  if (unknown.length > 0) throw new Error(`${unknown.length} mutations passed the validator without being a known class: ${[...new Set(unknown.map((entry) => entry.replace(/\.\d+/g, '.#').replace(/ -> .*$/, '')))].slice(0, 40).join(' | ')}`)
  ok(caught > 8000 && caught / total > 0.9, `${caught} of ${total} single mutations were caught`)
  console.log(`        мутации: ${total}, хванати ${caught}; преминали само от неизбежните класове: ${[...survivors.entries()].map(([name, count]) => `${name} ${count}`).join(' · ')}`)
})

// ── [18] Компактност ────────────────────────────────────────────────────────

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

check('[18] компактност: състоянието не расте с броя рундове при напуснали участници (150 рунда: 4 → 3 → 2); няма неограничена история', () => {
  const game = new Game(4, 777, { target: UNLIMITED })
  const sizes: number[] = []
  const nodes: number[] = []
  const allPaths = new Set<string>()
  let maxArray = 0
  const record = (): void => {
    const shape = jsonShape(game.state)
    sizes.push(bytesOf(game.state))
    nodes.push(shape.nodes)
    maxArray = Math.max(maxArray, shape.maxArray)
    for (const path of shape.paths) allPaths.add(path)
  }
  game.leave('bob') // четирима → трима (в началото на рунд 1)
  record()
  let rounds = 0
  let thirdLeft = false
  while (rounds < 150 && game.state.phase !== 'finished') {
    if (game.state.phase === 'round-active') {
      if (rounds === 30 && !thirdLeft) {
        for (let i = 0; i < 3; i += 1) game.step()
        game.leave('cid') // трима → двама в средата на рунд (ботът довършва рунда)
        thirdLeft = true
      }
      game.playRound()
    } else {
      rounds += 1
      game.startNext()
    }
    record()
  }
  eq(rounds, 150)
  eq(activeIdsOf(game.state), ['ann', 'dan'], 'two players have played the last 120 rounds')
  const beforeEnd = game.state
  game.leave('ann') // последен останал
  record()
  eq(game.state.result, { winnerId: 'dan', reason: 'last-remaining', winnerControlledByBot: false })
  eq(game.state.scores, beforeEnd.scores)
  ok(allPaths.size < 200, `a bounded set of fields over all rounds (${allPaths.size})`)
  ok([...allPaths].every((path) => !/\.\d+(\.|$|\[)/.test(path)), 'no field is named after a round, a command or a player number')
  ok(maxArray <= 28, `the longest list stays within the tile set (${maxArray})`)
  const head = nodes.slice(0, 20)
  const tail = nodes.slice(-20)
  ok(Math.max(...tail) <= Math.max(...head) * 1.5, `the number of data nodes does not grow (first ${Math.max(...head)}, last ${Math.max(...tail)})`)
  ok(stats(sizes.slice(-40)).mean < stats(sizes.slice(0, 40)).mean * 1.25, 'the size does not grow with rounds')
  ok(Math.max(...sizes) < 4096, `the state stays small: ${Math.max(...sizes)} bytes`)
  eq(findDominoMatchViolations(game.state), [])
  ok(game.state.roundNo > 150, `no artificial limit on rounds (${game.state.roundNo})`)
  console.log(`        ${game.state.roundNo} рунда с напуснали, най-голямо състояние ${Math.max(...sizes)} байта, средно в началото ${stats(sizes.slice(0, 40)).mean.toFixed(0)}, в края ${stats(sizes.slice(-40)).mean.toFixed(0)}, най-дълъг списък ${maxArray}`)
})

// ── [19] Симулации на цели мачове с напускания ──────────────────────────────

/** Независим модел на статусите, точките и фазата (без кода на двигателя). */
class Model {
  readonly status: Record<string, 'active' | 'leaving' | 'eliminated'>
  readonly scores: Record<string, number>
  phase: 'active' | 'pause' | 'finished' = 'active'
  /** Активните в този модел са само хора (ботове има само на напусналите), затова победата никога не е чрез бот (Етап 3Е). */
  result: { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean } | null = null
  intended: string | null = null
  roundNo = 1
  constructor(readonly order: string[], readonly target: number) {
    this.status = Object.fromEntries(order.map((id) => [id, 'active' as const]))
    this.scores = Object.fromEntries(order.map((id) => [id, 0]))
  }
  activeIds(): string[] { return this.order.filter((id) => this.status[id] === 'active') }
  leave(id: string): void {
    const remaining = this.activeIds().filter((other) => other !== id)
    if (remaining.length === 1) {
      for (const other of this.order) if (other !== remaining[0]) this.status[other] = 'eliminated'
      this.phase = 'finished'
      this.result = { winnerId: remaining[0]!, reason: 'last-remaining', winnerControlledByBot: false }
    } else this.status[id] = this.phase === 'active' ? 'leaving' : 'eliminated'
  }
  endRound(round: DominoRoundState): { playerId: string | null; points: number; reason: 'winner' | 'tie' | 'departed-winner' } {
    const outcome = oracleRound(round)
    let award: { playerId: string | null; points: number; reason: 'winner' | 'tie' | 'departed-winner' } = { playerId: null, points: 0, reason: 'tie' }
    if (outcome.kind === 'winner') {
      if (this.status[outcome.winnerId] === 'active') {
        this.scores[outcome.winnerId] = this.scores[outcome.winnerId]! + outcome.points
        award = { playerId: outcome.winnerId, points: outcome.points, reason: 'winner' }
      } else award = { playerId: null, points: 0, reason: 'departed-winner' }
    }
    for (const id of this.order) if (this.status[id] === 'leaving') this.status[id] = 'eliminated'
    this.intended = outcome.kind === 'winner' ? outcome.winnerId : round.starterId
    if (award.playerId !== null && this.scores[award.playerId]! >= this.target) {
      this.phase = 'finished'
      this.result = { winnerId: award.playerId, reason: 'target', winnerControlledByBot: false }
    } else this.phase = 'pause'
    return award
  }
  expectedStarter(): string { return oracleStarter(this.order, this.intended!, (id) => this.status[id] === 'active') }
}

type SimStats = {
  rounds: number; commands: number; botCommands: number; leaves: number; repeatedLeaves: number; refused: number; endedBy: 'target' | 'last-remaining'
  departedWinner: number; ties: number; skippedStarters: number; threePlayerRounds: number; twoPlayerRoundsFromFour: number; maxBytes: number
  leaveKinds: Set<string>; abandoned: boolean
}

function simulateMatch(n: 2 | 4, seed: number): SimStats {
  const ids = idsFor(n)
  const random = seeded(seed)
  const rng = makeRng(seed * 104729 + n)
  const leaveProbability = [0, 0, 0.004, 0.012, 0.03][seed % 5]!
  let state = startReadyMatch({ matchId: `sim-${n}-${seed}`, playerIds: ids, random })
  const model = new Model(ids, n === 2 ? 50 : 100)
  const stat: SimStats = { rounds: 0, commands: 0, botCommands: 0, leaves: 0, repeatedLeaves: 0, refused: 0, endedBy: 'target', departedWinner: 0, ties: 0, skippedStarters: 0, threePlayerRounds: 0, twoPlayerRoundsFromFour: 0, maxBytes: bytesOf(state), leaveKinds: new Set(), abandoned: false }
  const fail = (message: string): never => { throw new Error(`n=${n} seed=${seed}: ${message}`) }
  let lastTurnSeq = state.turnSeq
  const config = canon(state.config)
  const tileCheck = (round: DominoRoundState): void => { if (canon(tilesOfRound(round)) !== canon(FULL_SET)) fail('the 28 tiles are not conserved') }
  /** Инварианти след всеки приет преход. */
  const verify = (next: DominoMatchState, previous: DominoMatchState): void => {
    if (findDominoMatchViolations(json(next)).length > 0) fail(`invariants: ${findDominoMatchViolations(json(next)).map((violation) => violation.code).join(',')}`)
    if (next.turnSeq < lastTurnSeq) fail('turnSeq went back')
    lastTurnSeq = next.turnSeq
    if (canon(next.config) !== config || next.initialPlayerCount !== n || canon(next.playerOrder) !== canon(ids)) fail('configuration, count or order changed')
    for (const id of ids) {
      if (previous.statuses[id] === 'eliminated' && next.statuses[id] !== 'eliminated') fail('an eliminated player came back')
      if (previous.statuses[id] === 'leaving' && next.statuses[id] === 'active') fail('a leaver came back')
      if (next.scores[id]! < previous.scores[id]!) fail('a score decreased')
      if (previous.statuses[id] !== 'active' && next.scores[id] !== previous.scores[id]) fail('a leaver\'s points changed')
    }
    tileCheck(next.round)
    if (canon(next.statuses) !== canon(model.status) || canon(next.scores) !== canon(model.scores)) fail(`statuses/scores differ from the model: ${canon(next.statuses)} ${canon(next.scores)} vs ${canon(model.status)} ${canon(model.scores)}`)
    const phase = next.phase === 'round-active' ? 'active' : next.phase === 'round-pause' ? 'pause' : 'finished'
    if (phase !== model.phase || canon(next.result) !== canon(model.result)) fail(`phase/result ${next.phase} ${canon(next.result)} vs model ${model.phase} ${canon(model.result)}`)
    stat.maxBytes = Math.max(stat.maxBytes, bytesOf(next))
  }
  for (let guard = 0; guard < 200000 && state.phase !== 'finished'; guard += 1) {
    // Напускане (и повторени напускания) на случаен участник.
    if (rng() < leaveProbability) {
      const who = pick(ids, rng)
      const result = applyAsRuntime(state, leaveOf(who), { random })
      if (model.status[who] !== 'active') {
        if (result.status !== 'rejected' || result.reason !== 'already-left') fail('a repeated departure must be refused')
        stat.repeatedLeaves += 1
        continue
      }
      if (result.status !== 'accepted') fail(`a departure was refused: ${result.reason}`)
      const accepted_ = result as Extract<DominoMatchCommandResult, { status: 'accepted' }>
      const previous = state
      const kind = state.phase === 'round-pause' ? 'pause' : state.round.chain.ends === null ? 'before-first-tile' : state.round.step > 0 ? 'mid-draw' : state.round.currentPlayerId === who ? 'own-turn' : 'other-turn'
      stat.leaveKinds.add(kind)
      model.leave(who)
      state = accepted_.state
      if (state.phase === 'finished' && previous.round.status === 'playing') stat.abandoned = true
      stat.leaves += 1
      verify(state, previous)
      if (canon(state.round) !== canon(previous.round)) fail('a departure changed the round')
      continue
    }
    if (state.phase === 'round-active') {
      const previous = state
      // Понякога се опитва забранена команда — човешки ход на напуснал, подправено bot-act за човешко място.
      if (rng() < 0.03) {
        const dead = ids.find((id) => state.statuses[id] !== 'active')
        if (dead !== undefined) {
          const forbidden = { type: 'place', playerId: dead, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: state.round.step, tile: 0 }
          const refusal = applyAsRuntime(state, forbidden, { random })
          if (refusal.status !== 'rejected' || refusal.reason !== 'player-left') fail('a human move of a leaver must be refused')
          stat.refused += 1
        }
        const human = state.round.currentPlayerId!
        if (state.statuses[human] === 'active') {
          // Етап 3Д: за човешко място няма дължимо bot-act, а подправено е отказано ('not-bot-turn').
          if (dueBotAct(state) !== null) fail('no bot-act may be due for a human seat')
          const forgedAct = { type: 'bot-act', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: human, controlEpoch: state.controlEpoch[human]!, botActionAt: state.updatedAt }
          const forgedResult = applyDominoSystemCommand(state, forgedAct, { now: nextNow(state) })
          ok(forgedResult.status === 'rejected' && forgedResult.reason === 'not-bot-turn', 'a bot-act for a human seat must be refused')
          if (forgedResult.status !== 'rejected' || forgedResult.reason !== 'not-bot-turn') fail('a bot-act for a human seat must be refused')
          stat.refused += 1
        }
      }
      const bot = state.statuses[state.round.currentPlayerId!] === 'leaving'
      if (bot !== (getTestBotTurn(state) !== null)) fail('the bot turn does not match the status of the player on turn')
      const outcome = bot ? botApply(state, randomViewStrategy(rng)) : applyAsRuntime(state, nextGameCommand(state, rng), { random })
      if (outcome.status !== 'accepted') throw new Error(`n=${n} seed=${seed}: rejected ${outcome.reason}: ${outcome.message}`)
      stat.commands += 1
      if (bot) stat.botCommands += 1
      state = outcome.state
      if (state.round.status === 'playing') { verify(state, previous); continue }
      // Рундът приключи.
      const round = state.round
      const awardBefore = canon(model.scores)
      const award = model.endRound(round)
      void awardBefore
      stat.rounds += 1
      if (round.playerOrder.length === 3) stat.threePlayerRounds += 1
      if (round.playerOrder.length === 2 && n === 4) stat.twoPlayerRoundsFromFour += 1
      if (award.reason === 'departed-winner') stat.departedWinner += 1
      if (award.reason === 'tie') stat.ties += 1
      if (canon(state.lastRoundAward) !== canon(award)) fail(`award ${canon(state.lastRoundAward)} vs ${canon(award)}`)
      const summary = state.lastRound!
      const expected = oracleRound(round)
      if (summary.result.kind !== expected.kind || summary.result.awardedPoints !== expected.points) fail('the mathematical summary differs from the oracle')
      const types = outcome.events.map((event) => event.type)
      if (types.filter((type) => type === 'round-scored').length !== 1 || types[types.length - 1] !== (model.phase === 'finished' ? 'match-finished' : 'round-pause-started')) fail(`events ${types.join(',')}`)
      verify(state, previous)
      if (model.phase === 'pause') {
        const view = createDominoMatchView(state, null)
        if (view.pause === null || view.pause.nextStarterId !== model.expectedStarter()) fail('the pause announces a wrong next starter')
      }
      continue
    }
    // Пауза: следващ рунд без напусналите.
    const previous = state
    const command = createDominoStartNextRoundCommand(state)!
    const outcome = accepted(applyAsRuntime(state, command, { random }), 'start')
    state = outcome.state
    model.phase = 'active'
    model.roundNo += 1
    const active = model.activeIds()
    const expectedStarter = model.expectedStarter()
    if (expectedStarter !== model.intended) stat.skippedStarters += 1
    if (canon(state.round.playerOrder) !== canon(active)) fail('the new round is not played by exactly the players with the right to win')
    if (state.round.starterId !== expectedStarter || state.round.currentPlayerId !== expectedStarter || state.round.mandatoryTile !== null) fail('wrong starter of the next round')
    if (!active.every((id) => state.round.hands[id]!.length === 7) || state.round.boneyard.length !== 28 - 7 * active.length) fail('hand sizes')
    if (state.round.turnSeq !== previous.round.turnSeq + 1) fail('the next round must start at the last turnSeq + 1')
    if (state.round.chain.ends !== null) fail('a new chain must be empty')
    if (outcome.events.length !== 1 || outcome.events[0]!.type !== 'round-started') fail('round-started event')
    verify(state, previous)
  }
  if (state.phase !== 'finished') fail('the match did not finish (runner guard)')
  stat.endedBy = state.result!.reason
  // След края нищо няма ефект и победителят не се променя.
  afterEndBattery(state, `sim ${n}/${seed}`)
  return stat
}

check('[19] симулации: 2500 пълни мача с напускания (1000 с двама, 1500 с четирима) срещу независим модел; инварианти след всеки приет преход', () => {
  const summary = (label: string, results: SimStats[]): void => {
    const rounds = stats(results.map((r) => r.rounds))
    const by = (reason: string): number => results.filter((r) => r.endedBy === reason).length
    console.log(`        ${label}: мачове ${results.length} (приключили ${results.length}), по цел ${by('target')}, последен останал ${by('last-remaining')} (от тях в недовършен рунд ${results.filter((r) => r.abandoned).length}), рундове средно ${rounds.mean.toFixed(2)}, медиана ${rounds.median}, p95 ${rounds.p95}, най-много ${rounds.max}`)
    console.log(`          напускания ${results.reduce((s, r) => s + r.leaves, 0)} (повторени и отказани ${results.reduce((s, r) => s + r.repeatedLeaves, 0)}), ходове на бот (bot-act) ${results.reduce((s, r) => s + r.botCommands, 0)} от ${results.reduce((s, r) => s + r.commands, 0)} прехода, рундове със 3 играчи ${results.reduce((s, r) => s + r.threePlayerRounds, 0)}, с 2 играчи след 4 ${results.reduce((s, r) => s + r.twoPlayerRoundsFromFour, 0)}`)
    console.log(`          победа на бот на напуснал (без точки) ${results.reduce((s, r) => s + r.departedWinner, 0)}, равенства ${results.reduce((s, r) => s + r.ties, 0)}, прескочен започващ ${results.reduce((s, r) => s + r.skippedStarters, 0)}, най-голямо състояние ${Math.max(...results.map((r) => r.maxBytes))} байта`)
  }
  const all: SimStats[] = []
  for (const [n, count] of [[2, 1000], [4, 1500]] as const) {
    const results: SimStats[] = []
    for (let seed = 1; seed <= count; seed += 1) results.push(simulateMatch(n, seed))
    eq(results.length, count)
    ok(results.some((r) => r.endedBy === 'target') && results.some((r) => r.endedBy === 'last-remaining'), `n=${n}: both ways to end a match were exercised`)
    ok(results.some((r) => r.abandoned), `n=${n}: a win by the last remaining player in the middle of a round was exercised`)
    const kinds = new Set(results.flatMap((r) => [...r.leaveKinds]))
    for (const kind of ['pause', 'before-first-tile', 'own-turn', 'other-turn']) ok(kinds.has(kind), `n=${n}: a departure of kind ${kind} was exercised (${[...kinds].join(',')})`)
    if (n === 4) {
      ok(results.some((r) => r.threePlayerRounds > 0) && results.some((r) => r.twoPlayerRoundsFromFour > 0), 'rounds with three and with two players after four were exercised')
      ok(results.some((r) => r.departedWinner > 0), 'a win of the bot of a leaver was exercised')
      ok(results.some((r) => r.skippedStarters > 0), 'a skipped starter was exercised')
      ok(results.some((r) => r.ties > 0), 'ties were exercised')
      ok(kinds.has('mid-draw'), 'a departure in the middle of a draw was exercised')
    }
    summary(`${n} играчи`, results)
    all.push(...results)
  }
  eq(all.length, 2500)
  console.log(`        общо: ${all.length} мача, ${all.reduce((s, r) => s + r.rounds, 0)} рунда, ${all.reduce((s, r) => s + r.commands, 0)} игрови команди, най-голямо състояние ${Math.max(...all.map((r) => r.maxBytes))} байта`)
  console.log('        (симулациите не доказват реалната продължителност на мачовете в минути)')
})

// ── [20] Изолация и документация ────────────────────────────────────────────

check('[20] модулите са само вътрешна чиста логика (без часовник, таймери, мрежа, база, други игри); документацията описва Етап 2В', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const files = ['dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts', 'dominoMatchPlayers.ts', 'dominoMatchBot.ts']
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
  const bot = readFileSync(join(engineDir, 'dominoMatchBot.ts'), 'utf8')
  ok(!/strategy|Strategy/.test(bot.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'the engine contains no bot strategy in the code')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 2В', 'dominoMatchPlayers.ts', 'dominoMatchBot.ts', 'dominoBotStrategy.ts', 'bot-act', 'last-remaining', 'leaving', 'eliminated', 'lastRoundAward', 'departed-winner', 'player-left', 'check:domino-engine-stage2c', 'already-left', 'player-left']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 2C: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

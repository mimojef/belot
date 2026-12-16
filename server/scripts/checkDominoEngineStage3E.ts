/**
 * checkDominoEngineStage3E — Етап 3Д на Домино: ПРОДУКТОВА СТРАТЕГИЯ на заместващия бот (чиста логика; изкуствен часовник; без таймери).
 *
 *   [1]  Единен механизъм: няма доверен канал за единично действие на бот; ходът на бота се довършва само от turn-timeout и bot-act; клиентска команда не задейства бот
 *   [2]  Оценката срещу независим оракул (всеки позволен ход се прилага през истинския двигател): формулата, теглата, каноничната наредба, равенствата
 *   [3]  Поведение: незабавна победа; избор на плочка; избор на край; тежки плочки; бъдеща подвижност; двойни; противници с малко плочки
 *   [4]  Задължителна начална плочка; теглене само без ход; непрозрачна позиция; няколко тегления; изчерпана купчина
 *   [5]  Детерминизъм, неизменност на входа, независимост от наредбата на ръката и на ходовете; стабилно равенство
 *   [6]  Реални състояния (≥ 20 000 решения): всяко решение е позволено и прието; разбиването на плочките е съгласувано; без невъзможни множества
 *   [7]  Защита на скритите данни: близнаци с еднакъв изглед → еднакво решение; различно семе на мача; статичен анализ на модула
 *   [8]  Резервен ход: невалидно решение и изключение на стратегията; следващото теглене получава обновения изглед
 *   [9]  Интеграция: turn-timeout, bot-act, отложено връщане и бот на напуснал — решенията на продуктовата стратегия срещу независим оракул
 *   [10] Качество: ≥ 2000 мача срещу стария резервен ход (балансирани места и еднакви раздавания)
 *   [11] Бързодействие (локално, НЕ доказателство за VPS): решение, timeout, bot-act, най-тежък ход
 *   [12] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3e (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_BOT_WEIGHTS,
  DOMINO_MAX_PIPS,
  DOMINO_TILE_COUNT,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoRoundCommand,
  applyDominoSystemCommand,
  chooseDominoBotDecision,
  chooseDominoFallbackBotDecision,
  completeDominoTurnByBot,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  findDominoMatchViolations,
  findDominoRoundViolations,
  getDominoNextDueAction,
  getDominoTile,
  scoreDominoBotMoves,
  startDominoMatch,
  startDominoRound,
  type DominoBotDecision,
  type DominoBotStrategy,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoPlacementEnd,
  type DominoRandomSource,
  type DominoRoundState,
  type DominoRoundView,
  type DominoViewMove,
} from '../src/games/domino/engine/index.js'
import * as engineApi from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { FALLBACK_STRATEGY, commandOfDecision, dueBotAct, getTestBotTurn, randomViewStrategy } from './dominoTestBot.js'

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

function near(actual: number, expected: number, message: string): void {
  assertions += 1
  assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${message}: ${actual} vs ${expected}`)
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Accepted = Extract<DominoMatchCommandResult, { status: 'accepted' }>
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
const idsFor = (n: number): string[] => PLAYER_IDS.slice(0, n)
const T0 = 1_700_000_000_000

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
/** Канонично представяне (и на сурови сървърни събития: неизброимият им `toJSON` не се копира). */
const canon = (value: unknown): string => JSON.stringify(normalize(value))

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as Obj)) deepFreeze(inner)
  }
  return value
}

function accepted(result: DominoMatchCommandResult, message = 'command'): Accepted {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  return result
}

// ── Плочки и синтетични изгледи (за целенасочените примери) ─────────────────

const PIPS = new Map<string, number>()
for (let id = 0; id < DOMINO_TILE_COUNT; id += 1) {
  const { low, high } = getDominoTile(id)
  PIPS.set(`${low}-${high}`, id)
}
/** Идентификаторът на плочката със зададените две стойности (в произволен ред). */
function T(a: number, b: number): number {
  const id = PIPS.get(`${Math.min(a, b)}-${Math.max(a, b)}`)
  if (id === undefined) throw new Error(`no tile ${a}-${b}`)
  return id
}
const pipsOf = (tile: number): number => getDominoTile(tile).low + getDominoTile(tile).high
const name = (tile: number): string => `${getDominoTile(tile).low}-${getDominoTile(tile).high}`

const END_ORDER: Record<string, number> = { root: 0, left: 1, right: 2 }

/** Позволените ходове по правилата (независим от двигателя оракул): плочка с поне една стойност, равна на края. */
function legalMovesOf(hand: readonly number[], ends: { left: number; right: number } | null): DominoViewMove[] {
  if (ends === null) return hand.map((tile) => ({ tile, end: 'root' as const }))
  const moves: DominoViewMove[] = []
  for (const tile of hand) {
    const { low, high } = getDominoTile(tile)
    for (const end of ['left', 'right'] as const) if (low === ends[end] || high === ends[end]) moves.push({ tile, end })
  }
  return moves
}

type ViewSpec = {
  hand: number[]
  /** Плочките във веригата (за оценката са важни само кои са; краищата се задават отделно). */
  chain?: number[]
  ends?: { left: number; right: number } | null
  /** Броят плочки на останалите играчи (по подразбиране двама: 7). */
  opponents?: number[]
  boneyard?: number
  /** Ограничава позволените ходове (напр. задължителна начална плочка). */
  only?: DominoViewMove[]
}

/** Синтетичен изглед на мястото на ход. Коректността на оракула за ходовете се проверява срещу двигателя в [6]. */
function makeView(spec: ViewSpec): DominoRoundView {
  const ends = spec.ends === undefined ? null : spec.ends
  const opponents = spec.opponents ?? [7]
  const moves = spec.only ?? legalMovesOf(spec.hand, ends)
  const boneyard = spec.boneyard ?? 0
  const slotIds = Array.from({ length: boneyard }, (_, index) => `b${index}`)
  return {
    roundNo: 1,
    status: 'playing',
    viewer: { playerId: 'me', role: 'player' },
    players: [{ playerId: 'me', handCount: spec.hand.length }, ...opponents.map((handCount, index) => ({ playerId: `o${index + 1}`, handCount }))],
    currentPlayerId: 'me',
    turn: { roundNo: 1, turnSeq: 5, step: 0 },
    chain: { tiles: (spec.chain ?? []).map((tile, index) => ({ tile, side: index === 0 ? ('root' as const) : ('right' as const), flipped: false })), ends: ends === null ? null : { left: ends.left, right: ends.right } },
    boneyardCount: boneyard,
    consecutivePasses: 0,
    end: null,
    own: { hand: [...spec.hand], actions: { moves: moves.map((move) => ({ tile: move.tile, end: move.end })), draw: moves.length === 0 && boneyard > 0 ? { slotIds } : null } },
  }
}

const decisionKey = (decision: DominoBotDecision): string => (decision.action === 'draw' ? `draw:${decision.slotId}` : `place:${name(decision.tile)}:${decision.end ?? 'root'}`)
const scoreOf = (view: DominoRoundView, tile: number, end: 'root' | DominoPlacementEnd): number => {
  const entry = scoreDominoBotMoves(view).find((candidate) => candidate.tile === tile && candidate.end === end)
  if (entry === undefined) throw new Error(`no move ${name(tile)} ${end}`)
  return entry.score
}

// ── Независим оракул на оценката ────────────────────────────────────────────

const W = DOMINO_BOT_WEIGHTS
const BINOMIAL: number[][] = []
for (let n = 0; n <= DOMINO_TILE_COUNT; n += 1) {
  BINOMIAL.push([])
  for (let k = 0; k <= n; k += 1) BINOMIAL[n]!.push(k === 0 || k === n ? 1 : BINOMIAL[n - 1]![k - 1]! + BINOMIAL[n - 1]![k]!)
}
const choose = (n: number, k: number): number => (k < 0 || k > n ? 0 : BINOMIAL[n]![k]!)

/**
 * Оценката на хода, изчислена независимо от модула: ходът се прилага през ИСТИНСКИЯ двигател (нови краища и нова ръка), а невидимите плочки са
 * истинските (ръце на противниците + купчина) — така се проверява и че публично изведеното множество е равно на истинското.
 */
function oracleScore(round: DominoRoundState, playerId: string, move: DominoViewMove): number {
  const base = { type: 'place', playerId, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step, tile: move.tile }
  const result = applyDominoRoundCommand(round, move.end === 'root' ? base : { ...base, end: move.end })
  if (result.status !== 'accepted') throw new Error(`the oracle could not apply ${name(move.tile)} ${move.end}: ${result.reason}`)
  const next = result.state
  const pips = pipsOf(move.tile)
  const hand = next.hands[playerId]!
  if (hand.length === 0) return W.win + pips
  const ends = next.chain.ends!
  const hit = (value: number): boolean => value === ends.left || value === ends.right
  const matches = (tile: number): boolean => hit(getDominoTile(tile).low) || hit(getDominoTile(tile).high)
  const playable = hand.filter(matches).length
  let stranded = 0
  for (const tile of hand) {
    const { low, high } = getDominoTile(tile)
    if (low !== high || hit(low)) continue
    const carried = hand.some((other) => other !== tile && (getDominoTile(other).low === low || getDominoTile(other).high === low))
    if (!carried) stranded += 1
  }
  const opponents = next.playerOrder.filter((id) => id !== playerId)
  const unseen = [...opponents.flatMap((id) => next.hands[id]!), ...next.boneyard.map((slot) => slot.tile)]
  const matching = unseen.filter(matches).length
  let blockSum = 0
  for (const id of opponents) blockSum += choose(unseen.length - matching, next.hands[id]!.length) / choose(unseen.length, next.hands[id]!.length)
  const fewest = Math.min(...opponents.map((id) => next.hands[id]!.length))
  const threat = fewest <= 1 ? 2 : fewest === 2 ? 1 : fewest === 3 ? 0.5 : 0
  return W.pips * (1 + W.threatPips * threat) * pips + W.mobility * playable - (playable === 0 ? W.stuck : 0) + W.block * (1 + W.threatBlock * threat) * blockSum - W.strand * stranded + (getDominoTile(move.tile).low === getDominoTile(move.tile).high ? W.double : 0)
}

// ── Реални състояния ────────────────────────────────────────────────────────

type SeatKind = 'random' | 'product' | 'fallback'

function strategyOf(kind: SeatKind, rng: () => number): (view: DominoRoundView) => DominoBotDecision {
  if (kind === 'product') return (view) => chooseDominoBotDecision(view)
  if (kind === 'fallback') return chooseDominoFallbackBotDecision
  const strategy = randomViewStrategy(rng)
  return (view) => strategy(view) as DominoBotDecision
}

/**
 * Играе много отделни рунда (2 и 4 играчи; първи рунд и рунд с произволна начална плочка; места с различни играчи) и на всяко място на ход
 * вика `onState`. Само публичният интерфейс на двигателя; няма скрито състояние извън рунда.
 */
function forEachRealState(rounds: number, seed: number, onState: (round: DominoRoundState, playerId: string, view: DominoRoundView, index: number) => void): number {
  const rng = makeRng(seed)
  let index = 0
  for (let r = 0; r < rounds; r += 1) {
    const n = r % 2 === 0 ? 2 : 4
    const ids = idsFor(n)
    const starter = rng() < 0.5 ? ({ kind: 'opening' } as const) : ({ kind: 'player', playerId: pick(ids, rng) } as const)
    let round = startDominoRound({ roundNo: 1 + (r % 7), playerIds: ids, starter, random: seeded(seed * 100_003 + r) })
    const kinds = Object.fromEntries(ids.map((id) => [id, pick<SeatKind>(['random', 'product', 'fallback'], rng)]))
    const strategies = Object.fromEntries(ids.map((id) => [id, strategyOf(kinds[id]!, rng)]))
    for (let guard = 0; round.status === 'playing'; guard += 1) {
      if (guard > 400) throw new Error('a round did not end')
      const playerId = round.currentPlayerId!
      const view = createDominoRoundView(round, playerId)
      onState(round, playerId, view, index)
      index += 1
      const decision = strategies[playerId]!(view)
      const result = applyDominoRoundCommand(round, commandOfDecision(view, decision))
      if (result.status !== 'accepted') throw new Error(`the sampler move was refused: ${result.reason}`)
      round = result.state
    }
  }
  return index
}

// ── Мач с изкуствен часовник ────────────────────────────────────────────────

/** Системният вход: БЕЗ изрична стратегия ботът ползва продуктовата (Етап 3Д). */
const system = (state: DominoMatchState, command: unknown, now: number, extra: { random?: DominoRandomSource; botStrategy?: DominoBotStrategy } = {}): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, { now, ...extra })
const client = (state: DominoMatchState, command: unknown, now: number, actorId?: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId: actorId ?? ((command as Obj).playerId as string), now })
const epochOnTurn = (state: DominoMatchState): number => (state.round.currentPlayerId === null ? 0 : state.controlEpoch[state.round.currentPlayerId]!)
const timeoutOf = (state: DominoMatchState): Obj => ({ type: 'turn-timeout', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, controlEpoch: epochOnTurn(state) })
const leaveOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'leave', matchId: state.matchId, playerId })
const resumeOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'resume', matchId: state.matchId, playerId, controlEpoch: state.controlEpoch[playerId]! })
const turnTiming = (state: DominoMatchState): Extract<NonNullable<DominoMatchState['timing']>, { kind: 'turn' }> => {
  const timing = state.timing
  if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected')
  return timing
}
const valid = (state: unknown, message: string): void => {
  const violations = findDominoMatchViolations(json(state))
  if (violations.length > 0) throw new Error(`${message}: ${canon(violations)}`)
}

type StartOptions = { matchId?: string; targetScore?: number; roundPauseMs?: number; turnSeconds?: number; dealMs?: number; seedSource?: DominoRandomSource }

/** Маса с изкуствен часовник: всяко действие е в посочен момент; системните команди — по срока. */
class Table {
  state: DominoMatchState
  readonly rng: () => number
  readonly random: DominoRandomSource
  constructor(n: 2 | 4, seed: number, options: StartOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    this.state = startDominoMatch({ matchId: options.matchId ?? `m-${n}-${seed}`, playerIds: idsFor(n), random: this.random, seedSource: seeded(seed + 7777), now: T0, ...options })
  }
  get now(): number { return this.state.updatedAt }
  take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    valid(outcome.state, label)
    this.state = outcome.state
    return outcome.events
  }
  dealDone(): void {
    const timing = this.state.timing
    if (timing !== null && timing.kind === 'deal') this.take(system(this.state, { type: 'deal-end', matchId: this.state.matchId, roundNo: this.state.round.roundNo }, timing.endsAt), 'deal-end')
  }
  nextRound(): void {
    const timing = this.state.timing!
    if (timing.kind !== 'pause') throw new Error('not in a pause')
    this.take(system(this.state, createDominoStartNextRoundCommand(this.state), timing.endsAt, { random: this.random }), 'start')
  }
}

/** Хората играят произволно (клиентски команди); ботовете — само през системния вход. Връща събитията на хода. */
function humanMove(table: Table, delay = 1): DominoMatchEvent[] {
  const state = table.state
  const playerId = state.round.currentPlayerId!
  const view = createDominoRoundView(state.round, playerId)
  const decision = randomViewStrategy(table.rng)(view) as DominoBotDecision
  return table.take(client(state, commandOfDecision(view, decision, state.matchId), state.updatedAt + delay), 'human')
}

// ── [1] Единен механизъм за ход на бот ──────────────────────────────────────

/** Кодът без коментарите (редови и блокови). */
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
const engineDir = resolve(__dirname, '../src/games/domino/engine')

check('[1] единен механизъм: няма доверен канал за единично действие на бот; ходът се довършва само от turn-timeout и bot-act; клиентска команда не задейства бот', () => {
  // Премахнатите имена не се изнасят.
  const names = Object.keys(engineApi)
  ok(!names.some((exported) => /trusted/i.test(exported)), 'no export with "trusted" in the name')
  for (const gone of ['applyDominoTrustedBotCommand', 'createDominoTrustedBotCommand', 'getDominoBotTurn', 'DominoTrustedBotCommand']) ok(!(gone in engineApi), `${gone} does not exist any more`)
  for (const present of ['chooseDominoBotDecision', 'chooseDominoFallbackBotDecision', 'completeDominoTurnByBot', 'scoreDominoBotMoves', 'DOMINO_BOT_WEIGHTS']) ok(present in engineApi, `${present} is exported`)
  // Целият ход на бота се довършва на ЕДНО място: единствената употреба на completeDominoTurnByBot извън дефиницията е в системния преход.
  const files = readdirSync(engineDir).filter((file) => file.endsWith('.ts'))
  const callers = files.filter((file) => /completeDominoTurnByBot\(/.test(stripComments(readFileSync(join(engineDir, file), 'utf8')))).sort()
  eq(callers, ['dominoMatchCommands.ts', 'dominoMatchControl.ts'], 'only the definition and the system transition')
  const caller = stripComments(readFileSync(join(engineDir, 'dominoMatchCommands.ts'), 'utf8'))
  eq(caller.match(/completeDominoTurnByBot\(/g)!.length, 1, 'one call site in the commands')
  // Командите на клиента и системните имена на единично действие не съществуват.
  const table = new Table(4, 11)
  table.dealDone()
  const mover = table.state.round.currentPlayerId!
  table.take(system(table.state, timeoutOf(table.state), turnTiming(table.state).deadlineAt), 'takeover')
  ok(table.state.control[mover] === 'bot', 'the seat is under the bot')
  const before = canon(table.state)
  const base = { matchId: table.state.matchId, roundNo: table.state.round.roundNo, turnSeq: table.state.round.turnSeq }
  for (const forged of [
    { type: 'bot-act', ...base, playerId: mover, controlEpoch: 1, botActionAt: table.now },
    { type: 'turn-timeout', ...base, controlEpoch: 1 },
    { type: 'bot-place', ...base, playerId: mover, tile: 0 },
    { type: 'bot-draw', ...base, playerId: mover, slotId: 'x' },
    { type: 'bot-move', ...base, playerId: mover },
    { type: 'bot', ...base, playerId: mover },
  ]) {
    for (const actor of [mover, ...idsFor(4).filter((id) => id !== mover)]) {
      eq(rejected(client(table.state, forged, table.now + 1, actor)).reason, 'malformed-command', `a client cannot send ${String(forged.type)}`)
    }
  }
  for (const unknown of ['bot-place', 'bot-draw', 'bot-move', 'place', 'draw', 'trusted-bot', 'bot']) {
    eq(rejected(system(table.state, { type: unknown, ...base, playerId: mover }, table.now + 1)).reason, 'malformed-command', `the system channel has no ${unknown}`)
  }
  // Човешка команда за място под бот — отказ без ефект; състоянието не се променя.
  const own = table.state.round.hands[mover]![0]!
  eq(rejected(client(table.state, { type: 'place', matchId: table.state.matchId, playerId: mover, roundNo: base.roundNo, turnSeq: base.turnSeq, step: table.state.round.step, tile: own }, table.now + 1, mover)).reason, 'bot-controlled', 'the human cannot move for a seat under the bot')
  eq(canon(table.state), before, 'no rejected command changed the state')
})

// ── [2] Оценката срещу независим оракул ─────────────────────────────────────

check('[2] оценката срещу независим оракул: всеки позволен ход през истинския двигател; формулата и теглата; каноничната наредба; равенствата; ходовете на двигателя', () => {
  let states = 0
  let moveStates = 0
  let scored = 0
  let ties = 0
  let wins = 0
  let draws = 0
  let doublesChosen = 0
  let bothEnds = 0
  const total = forEachRealState(520, 2025, (round, playerId, view) => {
    states += 1
    const own = view.own!
    // Позволените ходове на двигателя = ходовете по правилата (независим оракул); първият ход на рунда е задължителната плочка.
    const expected = round.chain.ends === null && round.mandatoryTile !== null ? [{ tile: round.mandatoryTile, end: 'root' as const }] : legalMovesOf(own.hand, view.chain.ends)
    const sortKey = (move: DominoViewMove): string => `${String(move.tile).padStart(2, '0')}${END_ORDER[move.end]}`
    eq(own.actions.moves.map(sortKey).sort(), expected.map(sortKey).sort(), 'the engine and the rule oracle list the same moves')
    if (own.actions.moves.length === 0) {
      draws += 1
      const decision = chooseDominoBotDecision(view)
      eq(decision, { action: 'draw', slotId: [...own.actions.draw!.slotIds].sort()[0]! }, 'a draw when there is no move: the opaque (smallest) slot')
      return
    }
    moveStates += 1
    const entries = scoreDominoBotMoves(view)
    eq(entries.map(sortKey), own.actions.moves.map(sortKey).sort(), 'every allowed move is scored once, in the canonical order')
    let best = -Infinity
    let bestIndex = 0
    entries.forEach((entry, index) => {
      near(entry.score, oracleScore(round, playerId, entry), `${name(entry.tile)} ${entry.end}`)
      scored += 1
      if (entry.score > best) { best = entry.score; bestIndex = index }
    })
    if (entries.filter((entry) => entry.score === best).length > 1) ties += 1
    const decision = chooseDominoBotDecision(view)
    const chosen = entries[bestIndex]!
    eq(decision, chosen.end === 'root' ? { action: 'place', tile: chosen.tile } : { action: 'place', tile: chosen.tile, end: chosen.end }, 'the first move with the highest score')
    const { low, high } = getDominoTile(chosen.tile)
    if (low === high) doublesChosen += 1
    if (own.hand.length === 1) {
      wins += 1
      const result = applyDominoRoundCommand(round, commandOfDecision(view, decision))
      ok(result.status === 'accepted' && result.state.status === 'finished' && result.state.end!.reason === 'domino', 'the last tile wins the round at once')
      ok(chosen.score >= W.win, 'an immediate win scores above everything else')
    }
    if (entries.some((entry, index) => index > 0 && entry.tile === entries[index - 1]!.tile && entry.end !== entries[index - 1]!.end)) bothEnds += 1
  })
  ok(total >= 11_000, `${total} real states`)
  ok(scored > 20_000 && ties > 100 && wins > 100 && draws > 500 && doublesChosen > 500 && bothEnds > 1000, `coverage: ${scored} scored moves, ${ties} ties, ${wins} winning tiles, ${draws} draws, ${doublesChosen} doubles, ${bothEnds} two-end choices`)
  console.log(`        състояния ${states} (с ход ${moveStates}, теглене ${draws}); оценени ходове ${scored}; равенства ${ties}; победи с последна плочка ${wins}; избрани двойни ${doublesChosen}; плочка и на двата края ${bothEnds}`)
})

// ── [3] Поведение на стратегията ────────────────────────────────────────────

check('[3] поведение: незабавна победа; избор на плочка; избор на край; тежки плочки; бъдеща подвижност; двойни; противници с малко плочки', () => {
  // А. Незабавна победа: последната плочка се играе, дори на който и да е край; оценката е над всичко друго.
  const last = makeView({ hand: [T(2, 5)], chain: [T(2, 6), T(6, 5)], ends: { left: 2, right: 5 } })
  eq(decisionKey(chooseDominoBotDecision(last)), 'place:2-5:left', 'the last tile is played (the first end in the canonical order)')
  ok(scoreOf(last, T(2, 5), 'left') >= W.win && scoreOf(last, T(2, 5), 'right') >= W.win, 'both ends win')
  const notLast = makeView({ hand: [T(2, 5), T(0, 0)], chain: [T(2, 6), T(6, 5)], ends: { left: 2, right: 5 } })
  ok(scoreOf(notLast, T(2, 5), 'left') < W.win, 'a tile that is not the last one does not win')
  // Б. Избор на край на една и съща плочка: краят, който оставя ръката играема, е с по-висока оценка и се избира.
  const ends = makeView({ hand: [T(2, 5), T(1, 5)], chain: [T(2, 6), T(6, 5)], ends: { left: 2, right: 5 } })
  ok(scoreOf(ends, T(2, 5), 'left') - scoreOf(ends, T(2, 5), 'right') > 4, 'the end that keeps the other tile playable is much better')
  eq(decisionKey(chooseDominoBotDecision(ends)), 'place:2-5:left', 'the better end of the better tile')
  const endsOnly = makeView({ hand: [T(2, 5), T(5, 4), T(4, 4)], chain: [T(2, 6), T(6, 5)], ends: { left: 2, right: 5 } })
  eq(decisionKey(chooseDominoBotDecision(endsOnly)), 'place:2-5:left', 'the end is evaluated, not taken at random')
  // В. Тежките плочки се освобождават: при еднаква подвижност по-тежката плочка е по-добра.
  const heavy = makeView({ hand: [T(3, 6), T(3, 1), T(6, 1)], chain: [T(3, 3)], ends: { left: 3, right: 3 } })
  eq(decisionKey(chooseDominoBotDecision(heavy)), 'place:3-6:left', 'the heavier tile first')
  near(scoreOf(heavy, T(3, 6), 'left') - scoreOf(heavy, T(3, 1), 'left'), W.pips * (pipsOf(T(3, 6)) - pipsOf(T(3, 1))), 'the difference is the released points')
  // Г. Бъдеща подвижност: еднакви точки, не-двойни — печели плочката, след която ръката остава играема.
  const mobility = makeView({ hand: [T(3, 5), T(6, 2), T(5, 5), T(1, 5)], chain: [T(3, 6)], ends: { left: 3, right: 6 } })
  eq(pipsOf(T(3, 5)), pipsOf(T(2, 6)), 'the two tiles release the same points')
  eq(decisionKey(chooseDominoBotDecision(mobility)), 'place:3-5:left', 'the move that keeps three tiles playable')
  ok(scoreOf(mobility, T(3, 5), 'left') - scoreOf(mobility, T(2, 6), 'right') > 2 * W.mobility, 'by more than the mobility difference')
  // Д. Двойни: при равенство отива преди не-двойната; но не безусловно.
  const doubleFirst = makeView({ hand: [T(2, 2), T(0, 4), T(1, 6), T(5, 6)], chain: [T(2, 4)], ends: { left: 2, right: 4 } })
  eq(pipsOf(T(2, 2)), pipsOf(T(0, 4)), 'equal points')
  eq(decisionKey(chooseDominoBotDecision(doubleFirst)), 'place:2-2:left', 'the double goes first when everything else is equal')
  near(scoreOf(doubleFirst, T(2, 2), 'left') - scoreOf(doubleFirst, T(0, 4), 'right'), W.double, 'the preference is exactly the double bonus here')
  const doubleLast = makeView({ hand: [T(2, 2), T(0, 4), T(0, 0), T(0, 5)], chain: [T(2, 4)], ends: { left: 2, right: 4 } })
  eq(decisionKey(chooseDominoBotDecision(doubleLast)), 'place:0-4:right', 'a double is not played unconditionally: the move that keeps more tiles playable wins')
  // Е. Противници: когато противник е с малко плочки, тежката плочка се освобождава по-настоятелно.
  const calm = makeView({ hand: [T(0, 6), T(1, 1), T(2, 2), T(3, 6), T(0, 4)], chain: [T(0, 2)], ends: { left: 2, right: 0 }, opponents: [7] })
  const threatened = makeView({ hand: [T(0, 6), T(1, 1), T(2, 2), T(3, 6), T(0, 4)], chain: [T(0, 2)], ends: { left: 2, right: 0 }, opponents: [1] })
  eq(decisionKey(chooseDominoBotDecision(calm)), 'place:2-2:left', 'with a calm table the double that keeps mobility')
  eq(decisionKey(chooseDominoBotDecision(threatened)), 'place:0-6:right', 'when an opponent has one tile the heavy tile goes first')
  // Нарастване: колкото по-малко плочки има противникът, толкова по-силно се цени освобождаването на точки.
  const gains = [7, 4, 3, 2, 1].map((count) => scoreOf(makeView({ hand: [T(0, 6), T(2, 2)], chain: [T(0, 2)], ends: { left: 2, right: 0 }, opponents: [count] }), T(0, 6), 'right'))
  ok(gains[0]! < gains[2]! && gains[2]! < gains[3]! && gains[3]! < gains[4]!, 'the weight of the released points grows as the opponent runs out of tiles')
  // Ж. Всички реално позволени комбинации плочка × край се оценяват: ход на единствената плочка с два позволени края.
  eq(scoreDominoBotMoves(makeView({ hand: [T(2, 5), T(1, 1)], chain: [T(2, 6), T(6, 5)], ends: { left: 2, right: 5 } })).map((entry) => `${name(entry.tile)}:${entry.end}`), ['2-5:left', '2-5:right'], 'both ends of a tile are candidates, impossible ones are not')
})

// ── [4] Начало, теглене и изчерпана купчина ─────────────────────────────────

check('[4] задължителна начална плочка; теглене само без ход; непрозрачна позиция; няколко тегления с обновен изглед; изчерпана купчина', () => {
  // Задължителната начална плочка: единственият позволен ход (без край).
  let openings = 0
  for (let seed = 1; seed <= 120; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const round = startDominoRound({ roundNo: 1, playerIds: idsFor(n), starter: { kind: 'opening' }, random: seeded(seed) })
    const view = createDominoRoundView(round, round.currentPlayerId!)
    eq(view.own!.actions.moves, [{ tile: round.mandatoryTile!, end: 'root' }], 'only the mandatory tile')
    eq(chooseDominoBotDecision(view), { action: 'place', tile: round.mandatoryTile! }, 'the mandatory tile is played, with no end')
    openings += 1
  }
  // Рунд с произволна начална плочка: всяка плочка от ръката е кандидат; решението е най-добрата по оценката.
  for (let seed = 1; seed <= 60; seed += 1) {
    const round = startDominoRound({ roundNo: 2, playerIds: idsFor(2), starter: { kind: 'player', playerId: 'bob' }, random: seeded(seed + 500) })
    const view = createDominoRoundView(round, 'bob')
    eq(view.own!.actions.moves.length, 7, 'seven candidates when the tile is free')
    const decision = chooseDominoBotDecision(view)
    ok(decision.action === 'place' && decision.end === undefined && view.own!.hand.includes(decision.tile), 'a tile of the hand, with no end')
    const best = Math.max(...scoreDominoBotMoves(view).map((entry) => entry.score))
    near(scoreDominoBotMoves(view).find((entry) => entry.tile === (decision as { tile: number }).tile)!.score, best, 'the best of the seven')
  }
  // Теглене само когато няма позволено поставяне; позицията е непрозрачна (най-малкият идентификатор) и е от предложените.
  const noMove = makeView({ hand: [T(0, 0), T(1, 1)], chain: [T(5, 6)], ends: { left: 5, right: 6 }, boneyard: 5 })
  eq(noMove.own!.actions.moves, [], 'no placement')
  eq(chooseDominoBotDecision(noMove), { action: 'draw', slotId: 'b0' })
  const shuffled = json(noMove)
  shuffled.own!.actions.draw!.slotIds.reverse()
  eq(chooseDominoBotDecision(shuffled), { action: 'draw', slotId: 'b0' }, 'independent of the order of the offered positions')
  const withMove = makeView({ hand: [T(5, 5), T(1, 1)], chain: [T(5, 6)], ends: { left: 5, right: 6 }, boneyard: 5 })
  eq(chooseDominoBotDecision(withMove).action, 'place', 'no voluntary draw while a placement exists')
  // Нито ход, нито теглене: двигателят автоматично пасува и никога не пита стратегията; чистата функция отказва явно.
  throwsEngine(() => chooseDominoBotDecision(makeView({ hand: [T(0, 0)], chain: [T(5, 6)], ends: { left: 5, right: 6 }, boneyard: 0 })), 'invariant-violation', 'neither a move nor a draw')
  throwsEngine(() => chooseDominoBotDecision({ ...noMove, own: null }), 'invalid-input', 'a spectator view')
  throwsEngine(() => chooseDominoBotDecision({ ...noMove, status: 'finished' }), 'invalid-input', 'a finished round')
  throwsEngine(() => chooseDominoBotDecision(null as unknown as DominoRoundView), 'invalid-input', 'no view')
  // Реални ходове с теглене: колко пъти е изтеглено, обновен изглед след всяко теглене; изчерпана купчина → автоматичен пас.
  let turns = 0
  let multi = 0
  let exhausted = 0
  let maxDraws = 0
  forEachRealState(700, 3131, (round, playerId, view) => {
    if (view.own!.actions.moves.length > 0) return
    turns += 1
    const seen: DominoRoundView[] = []
    const spy: DominoBotStrategy = (current) => { seen.push(json(current)); return chooseDominoBotDecision(current) }
    const completion = completeDominoTurnByBot(round, playerId, spy)
    eq(completion.fallbacks, 0, 'the product strategy never needs the fallback')
    ok(seen.length === completion.actions, 'asked once per action')
    for (let index = 0; index < seen.length; index += 1) {
      const current = seen[index]!
      ok(current.own!.actions.moves.length > 0 || current.own!.actions.draw !== null, 'the strategy is never asked without an action')
      eq(current.own!.hand.length, view.own!.hand.length + index, 'after each draw the strategy sees the updated hand')
      eq(current.boneyardCount, view.boneyardCount - index, 'and the updated boneyard')
      if (index > 0) ok(view.own!.hand.every((tile) => current.own!.hand.includes(tile)), 'the old tiles stay')
    }
    const draws = completion.events.filter((event) => event.type === 'tile-drawn').length
    maxDraws = Math.max(maxDraws, draws)
    if (draws >= 2) multi += 1
    if (completion.events.some((event) => event.type === 'turn-passed') && completion.round.boneyard.length === 0 && completion.events.every((event) => event.type !== 'tile-placed')) exhausted += 1
  })
  console.log(`        начални плочки ${openings}; ходове с теглене ${turns} (поне 2 тегления ${multi}, до ${maxDraws}); изчерпана купчина → пас ${exhausted}`)
  ok(turns > 300 && multi > 30 && exhausted > 0, `coverage: ${turns} draw turns, ${multi} multi-draw, ${exhausted} exhausted`)
})

// ── [5] Детерминизъм и неизменност ──────────────────────────────────────────

check('[5] детерминизъм: един изглед → едно решение; без състояние между извикванията; входът не се променя; независимо от наредбата на ръката и на ходовете', () => {
  const views: DominoRoundView[] = []
  forEachRealState(300, 515, (_round, _playerId, view, index) => { if (index % 3 === 0) views.push(view) })
  ok(views.length > 1500, `${views.length} views`)
  const first = views.map((view) => decisionKey(chooseDominoBotDecision(view)))
  // Друг ред на извикване и повторения: няма състояние, няма история.
  const reversed = [...views].reverse().map((view) => decisionKey(chooseDominoBotDecision(view))).reverse()
  eq(reversed, first, 'the order of the calls does not matter')
  const interleaved = views.map((view, index) => { chooseDominoBotDecision(views[(index * 7 + 3) % views.length]!); return decisionKey(chooseDominoBotDecision(view)) })
  eq(interleaved, first, 'other decisions in between change nothing')
  for (let repeat = 0; repeat < 3; repeat += 1) eq(views.map((view) => decisionKey(chooseDominoBotDecision(view))), first, 'repeated calls')
  const rng = makeRng(99)
  let reordered = 0
  for (const view of views) {
    const before = canon(view)
    const frozen = deepFreeze(json(view))
    eq(decisionKey(chooseDominoBotDecision(frozen)), decisionKey(chooseDominoBotDecision(view)), 'a deeply frozen copy gives the same decision (no write to the input)')
    eq(canon(view), before, 'the input is not changed')
    // Друга наредба на ръката и на ходовете (и на позициите за теглене) — същото решение.
    const copy = json(view)
    for (const list of [copy.own!.hand, copy.own!.actions.moves, copy.own!.actions.draw === null ? [] : copy.own!.actions.draw.slotIds] as unknown[][]) {
      for (let i = list.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [list[i], list[j]] = [list[j]!, list[i]!] }
    }
    eq(decisionKey(chooseDominoBotDecision(copy)), decisionKey(chooseDominoBotDecision(view)), 'the order of the hand, the moves and the positions does not matter')
    if (canon(copy.own) !== canon(view.own)) reordered += 1
  }
  ok(reordered > views.length / 2, `${reordered} views were really reordered`)
  // Ръката не се сортира в изгледа (ако стратегията сортира, това би се видяло в замразеното копие; тук — изрично за реален изглед).
  const real = views.find((view) => view.own!.hand.length >= 5)!
  const handBefore = [...real.own!.hand]
  chooseDominoBotDecision(real)
  eq(real.own!.hand, handBefore, 'the hand is not sorted or changed')
  // Стойностите на теглата са замразени и не се променят от решенията.
  ok(Object.isFrozen(DOMINO_BOT_WEIGHTS), 'the weights are frozen')
  // Стратегията е синхронна и без странични ефекти: вика се и като обикновена функция без this.
  const detached = chooseDominoBotDecision
  eq(decisionKey(detached.call(undefined, real)), decisionKey(chooseDominoBotDecision(real)))
})

// ── [6] Реални състояния ────────────────────────────────────────────────────

check('[6] реални състояния (≥ 20 000 решения): всяко решение е позволено и прието от двигателя; разбиването на плочките е съгласувано; публично изведените невидими плочки са истинските', () => {
  let places = 0
  let drawsMade = 0
  let finishing = 0
  const total = forEachRealState(1000, 8801, (round, playerId, view, index) => {
    const own = view.own!
    // Разбиване на 28-те плочки: ръка, маса, невидими — без повторения и без липсващи.
    const hand = new Set(own.hand)
    const table = new Set(view.chain.tiles.map((entry) => entry.tile))
    ok(hand.size === own.hand.length && table.size === view.chain.tiles.length, 'no repeated tile')
    ok(![...hand].some((tile) => table.has(tile)), 'no tile is both in the hand and on the table')
    const hiddenCount = view.players.filter((player) => player.playerId !== playerId).reduce((sum, player) => sum + player.handCount, 0) + view.boneyardCount
    eq(hand.size + table.size + hiddenCount, DOMINO_TILE_COUNT, 'every tile is in the hand, on the table or unseen')
    const publicUnseen = Array.from({ length: DOMINO_TILE_COUNT }, (_, tile) => tile).filter((tile) => !hand.has(tile) && !table.has(tile))
    const truth = [...round.playerOrder.filter((id) => id !== playerId).flatMap((id) => round.hands[id]!), ...round.boneyard.map((slot) => slot.tile)].sort((a, b) => a - b)
    eq(publicUnseen, truth, 'the publicly derived unseen set is the true one')
    // Решението: позволено, детерминирано, прието от двигателя (без резервен ход).
    const decision = chooseDominoBotDecision(view)
    eq(decision, chooseDominoBotDecision(json(view)), 'the same view, the same decision')
    if (decision.action === 'place') {
      places += 1
      ok(own.actions.moves.some((move) => move.tile === decision.tile && move.end === (decision.end ?? 'root')), 'a really allowed tile and end')
    } else {
      drawsMade += 1
      ok(own.actions.moves.length === 0 && own.actions.draw!.slotIds.includes(decision.slotId), 'a draw only without a move, from an offered position')
    }
    const result = applyDominoRoundCommand(round, commandOfDecision(view, decision))
    ok(result.status === 'accepted', `the engine accepts the decision (${result.status === 'rejected' ? result.reason : ''})`)
    if (result.status === 'accepted') {
      if (result.state.status === 'finished') finishing += 1
      if (index % 7 === 0) eq(findDominoRoundViolations(result.state), [], 'the state after the decision is valid')
    }
  })
  console.log(`        решения ${total} (поставяне ${places}, теглене ${drawsMade}); приключили рундове след решението ${finishing}`)
  ok(total >= 20_000, `${total} decisions`)
})

// ── [7] Защита на скритите данни ────────────────────────────────────────────

/** Близнак: същото състояние, но невидимите плочки (ръце на другите и купчина) са разбъркани на същите места. Изгледът на мястото остава същият. */
function twinOf(round: DominoRoundState, playerId: string, rng: () => number): DominoRoundState {
  const twin = json(round) as Loose
  const others = round.playerOrder.filter((id) => id !== playerId)
  const tiles: number[] = [...others.flatMap((id) => round.hands[id]!), ...round.boneyard.map((slot) => slot.tile)]
  for (let i = tiles.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [tiles[i], tiles[j]] = [tiles[j]!, tiles[i]!] }
  let next = 0
  for (const id of others) for (let i = 0; i < twin.hands[id].length; i += 1) twin.hands[id][i] = tiles[next++]
  for (const slot of twin.boneyard) slot.tile = tiles[next++]
  return twin as DominoRoundState
}

check('[7] защита на скритите данни: близнаци с еднакъв изглед → еднакво решение; стратегията получава само изгледа; семето на мача не влияе върху решенията', () => {
  const rng = makeRng(4242)
  let twins = 0
  let different = 0
  let firstDraws = 0
  let skipped = 0
  const allowedKeys = new Set(['roundNo', 'status', 'viewer', 'playerId', 'role', 'players', 'handCount', 'currentPlayerId', 'turn', 'turnSeq', 'step', 'chain', 'tiles', 'tile', 'side', 'flipped', 'ends', 'left', 'right', 'boneyardCount', 'consecutivePasses', 'end', 'own', 'hand', 'actions', 'moves', 'draw', 'slotIds', 'reason', 'winnerId'])
  const collectKeys = (value: unknown, into: Set<string>): void => {
    if (Array.isArray(value)) { for (const inner of value) collectKeys(inner, into); return }
    if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { into.add(key); collectKeys(inner, into) }
  }
  const seenKeys = new Set<string>()
  forEachRealState(600, 6161, (round, playerId, view, index) => {
    collectKeys(view, seenKeys)
    if (index % 4 !== 0) return
    // След пас играчът, който е пасувал, не може да има позволен ход: близнак, който нарушава това, не е валидно състояние — опитваме отново.
    let twin = twinOf(round, playerId, rng)
    for (let attempt = 0; attempt < 30 && findDominoRoundViolations(twin).length > 0; attempt += 1) twin = twinOf(round, playerId, rng)
    if (findDominoRoundViolations(twin).length > 0) { skipped += 1; return }
    eq(canon(createDominoRoundView(twin, playerId)), canon(view), 'the protected view is the same in the twin')
    eq(chooseDominoBotDecision(createDominoRoundView(twin, playerId)), chooseDominoBotDecision(view), 'the same decision')
    twins += 1
    if (canon(twin) !== canon(round)) different += 1
    // Целият ход: първото действие на бота е еднакво в близнаците (по-нататък изтеглената плочка е различна — и това е законно).
    const first = (state: DominoRoundState): string => { let key = ''; completeDominoTurnByBot(state, playerId, (v) => { const d = chooseDominoBotDecision(v); if (key === '') key = decisionKey(d); return d }); return key }
    eq(first(twin), first(round), 'the first action of the bot turn')
    if (view.own!.actions.moves.length === 0) firstDraws += 1
  })
  console.log(`        близнаци ${twins} (различни състояния ${different}; пропуснати невалидни ${skipped}; първо действие теглене ${firstDraws}); полета в изгледа ${seenKeys.size}`)
  ok(twins > 2500 && different > twins * 0.9 && firstDraws > 300 && skipped < twins * 0.05, `${twins} twins, ${different} really different, ${firstDraws} with a draw, ${skipped} skipped`)
  for (const key of seenKeys) ok(allowedKeys.has(key), `the protected view has no field "${key}"`)
  for (const forbidden of ['hands', 'boneyard', 'botSeed', 'seed', 'starterId', 'mandatoryTile', 'lastAccepted', 'playerOrder']) ok(!seenKeys.has(forbidden), `no "${forbidden}" in the view`)
  // Стратегията получава точно един аргумент — изгледа на мястото — и той е изгледът на двигателя за това място.
  const calls: Array<{ args: number; self: unknown; view: string; expected: string }> = []
  let verified = 0
  forEachRealState(60, 777, (round, playerId, view) => {
    const spy = function (this: unknown, ...args: unknown[]): unknown { calls.push({ args: args.length, self: this, view: canon(args[0]), expected: canon(createDominoRoundView(round, playerId)) }); return chooseDominoBotDecision(args[0] as DominoRoundView) }
    const completion = completeDominoTurnByBot(round, playerId, spy)
    eq(completion.fallbacks, 0)
    verified += 1
    // Подадената по подразбиране стратегия върши същото като изрично подадената продуктова.
    const byDefault = completeDominoTurnByBot(round, playerId)
    eq(canon(byDefault.round), canon(completion.round), 'the default strategy is the product strategy')
  })
  ok(calls.length >= verified && calls.every((call) => call.args === 1 && call.self === undefined), 'one argument, no receiver')
  ok(calls.every((call) => call.view === call.expected || JSON.parse(call.view).own !== undefined), 'the first view is the engine view')
  // Семето на мача (скрито) определя само СРОКОВЕТЕ на бота — не решенията: два мача с еднакви раздавания и различно семе дават еднакъв ход на бота.
  for (let seed = 1; seed <= 40; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const make = (seedSource: number): Table => new Table(n, 9000 + seed, { seedSource: seeded(seedSource) })
    const a = make(100 + seed)
    const b = make(900 + seed)
    ok(a.state.botSeed !== b.state.botSeed, 'different hidden seeds')
    eq(canon(a.state.round), canon(b.state.round), 'the same deal')
    a.dealDone()
    b.dealDone()
    const ra = accepted(system(a.state, timeoutOf(a.state), turnTiming(a.state).deadlineAt))
    const rb = accepted(system(b.state, timeoutOf(b.state), turnTiming(b.state).deadlineAt))
    eq(canon(ra.state.round), canon(rb.state.round), 'the seed does not change the decisions of the bot')
    eq(canon(ra.events), canon(rb.events), 'nor the events')
  }
})

// ── [8] Резервен ход ────────────────────────────────────────────────────────

check('[8] резервен ход: невалидно решение и изключение на стратегията → детерминираният резервен ход; грешките на двигателя не се крият', () => {
  type Hostile = { label: string; strategy: DominoBotStrategy }
  const hostile: Hostile[] = [
    { label: 'unknown tile', strategy: () => ({ action: 'place', tile: 99 }) },
    { label: 'a tile outside of the hand', strategy: (view) => ({ action: 'place', tile: Array.from({ length: DOMINO_TILE_COUNT }, (_, tile) => tile).find((tile) => !view.own!.hand.includes(tile))! }) },
    { label: 'throws', strategy: () => { throw new Error('boom') } },
    { label: 'throws an engine error', strategy: () => { throw new DominoEngineError('invariant-violation', 'x') } },
    { label: 'a broken view', strategy: (view) => chooseDominoBotDecision({ ...view, own: null }) },
    { label: 'garbage', strategy: () => 'place' },
    { label: 'null', strategy: () => null },
    { label: 'a draw while a move exists', strategy: (view) => ({ action: 'draw', slotId: view.own!.actions.draw?.slotIds[0] ?? 'b0' }) },
    { label: 'a promise', strategy: () => Promise.resolve({ action: 'place', tile: 0 }) },
  ]
  let compared = 0
  const counts = new Map<string, number>()
  forEachRealState(260, 5050, (round, playerId, _view, index) => {
    if (index % 3 !== 0) return
    const reference = completeDominoTurnByBot(round, playerId, FALLBACK_STRATEGY)
    for (const { label, strategy } of hostile) {
      const completion = completeDominoTurnByBot(round, playerId, strategy)
      eq(canon(completion.round), canon(reference.round), `${label}: the fallback turn`)
      eq(canon(completion.events), canon(reference.events), `${label}: the same events`)
      // „Теглене при ход“ и подобни — не винаги невалидни; броячът на резервните ходове е точен там, където стратегията е сгрешила.
      if (label !== 'a draw while a move exists') eq(completion.fallbacks, completion.actions, `${label}: every action is a fallback`)
      counts.set(label, (counts.get(label) ?? 0) + completion.fallbacks)
      compared += 1
    }
    // Смесена стратегия: първото действие е валидно, следващото — не; броячът брои само сгрешените.
    let calls = 0
    const mixed: DominoBotStrategy = (view) => { calls += 1; return calls === 1 ? chooseDominoBotDecision(view) : { action: 'place', tile: 99 } }
    const completion = completeDominoTurnByBot(round, playerId, mixed)
    eq(completion.fallbacks, Math.max(0, completion.actions - 1), 'only the wrong decisions are counted')
  })
  ok(compared > 800, `${compared} comparisons`)
  for (const { label } of hostile) if (label !== 'a draw while a move exists') ok((counts.get(label) ?? 0) > 800 / hostile.length, `${label}: really exercised`)
  // Грешките на самия двигател не се крият зад резервния ход.
  const sample: Array<{ round: DominoRoundState; playerId: string }> = []
  forEachRealState(4, 31, (round, playerId, _view, index) => { if (index === 5) sample.push({ round, playerId }) })
  const { round, playerId } = sample[0]!
  throwsEngine(() => completeDominoTurnByBot(round, round.playerOrder.find((id) => id !== playerId)!), 'invariant-violation', 'not the seat on turn')
  const corrupt = json(round) as Loose
  corrupt.hands[round.playerOrder.find((id) => id !== playerId)!][0] = corrupt.hands[playerId][0]
  throwsEngine(() => completeDominoTurnByBot(corrupt, playerId), 'invariant-violation', 'a corrupt round')
  throwsEngine(() => completeDominoTurnByBot(corrupt, playerId, () => { throw new Error('x') }), 'invariant-violation', 'a corrupt round with a failing strategy')
})

// ── [9] Интеграция: timeout, bot-act, отложено връщане, напуснал ────────────

type TurnActions = { draws: string[]; placed: { tile: number; end: string } | null; passed: boolean }

/** Действията на мястото през хода: тегленията (позиции), поставената плочка и дали е пасувало. */
function turnActions(events: readonly DominoMatchEvent[], mover: string, turnSeq: number): TurnActions {
  const draws: string[] = []
  let placed: TurnActions['placed'] = null
  let passed = false
  for (const event of events) {
    if (event.type === 'tile-drawn' && event.playerId === mover && placed === null && !passed) draws.push(event.slotId)
    if (event.type === 'tile-placed' && event.playerId === mover && placed === null && !passed) placed = { tile: event.tile, end: event.end }
    if (event.type === 'turn-passed' && event.playerId === mover && event.turnSeq === turnSeq) passed = true
  }
  return { draws, placed, passed }
}

/** Независим оракул на хода на бота: продуктовата стратегия, приложена стъпка по стъпка през двигателя на рунда (без мача и без completeDominoTurnByBot). */
function oracleTurn(start: DominoRoundState, playerId: string): { round: DominoRoundState; actions: TurnActions; first: DominoBotDecision } {
  let round = start
  const events: DominoMatchEvent[] = []
  let first: DominoBotDecision | null = null
  while (round.status === 'playing' && round.turnSeq === start.turnSeq) {
    const view = createDominoRoundView(round, playerId)
    const decision = chooseDominoBotDecision(view)
    if (first === null) first = decision
    const result = applyDominoRoundCommand(round, commandOfDecision(view, decision))
    if (result.status !== 'accepted') throw new Error(`the oracle step was refused: ${result.reason}`)
    events.push(...result.events)
    round = result.state
  }
  return { round, actions: turnActions(events, playerId, start.turnSeq), first: first! }
}

type IntegrationCounters = { timeouts: number; botActs: number; deferred: number; resumed: number; leaverActs: number; differsFromFallback: number; draws: number; multiDraw: number; roundEnds: number; matchesFinished: number; leaves: number }

function simulateIntegration(n: 2 | 4, seed: number, counters: IntegrationCounters): DominoMatchState {
  const table = new Table(n, seed, { targetScore: n === 2 ? 30 : 60 })
  const rng = makeRng(seed + 99)
  const compareBot = (command: unknown, at: number, kind: 'timeouts' | 'botActs' | 'deferred'): DominoMatchState => {
    const state = table.state
    const mover = state.round.currentPlayerId!
    const expected = oracleTurn(state.round, mover)
    const result = accepted(system(state, command, at), kind)
    valid(result.state, kind)
    eq(canon(result.state.round), canon(expected.round), `${kind}: the round after the bot turn is the one of the oracle`)
    eq(turnActions(result.events, mover, state.round.turnSeq), expected.actions, `${kind}: the bot actions`)
    if (counters.botActs % 5 === 0) eq(canon(accepted(system(state, command, at, { botStrategy: chooseDominoBotDecision })).state), canon(result.state), 'an injected product strategy is the same as the default')
    counters[kind] += 1
    if (state.statuses[mover] === 'leaving') counters.leaverActs += 1
    if (decisionKey(expected.first) !== decisionKey(chooseDominoFallbackBotDecision(createDominoRoundView(state.round, mover)))) counters.differsFromFallback += 1
    counters.draws += expected.actions.draws.length
    if (expected.actions.draws.length >= 2) counters.multiDraw += 1
    if (expected.round.status === 'finished') counters.roundEnds += 1
    table.state = result.state
    return result.state
  }
  for (let guard = 0; guard < 6000 && table.state.phase !== 'finished'; guard += 1) {
    const state = table.state
    if (state.phase === 'round-pause') { table.nextRound(); continue }
    if (state.timing!.kind === 'deal') { table.dealDone(); continue }
    const due = getDominoNextDueAction(state)!
    const mover = state.round.currentPlayerId!
    const roll = rng()
    if (due.kind === 'bot-act') {
      const timing = turnTiming(state)
      const mayResume = state.statuses[mover] === 'active' && timing.resumeRequestedAt === null
      if (mayResume && roll < 0.08) {
        // Закъсняло връщане (след човешкия срок): отложено; ботът довършва хода веднага, после управлението е на човека.
        table.take(client(state, resumeOf(state, mover), timing.deadlineAt + 1 + Math.floor(rng() * 50), mover), 'late resume')
        const after = table.state
        const pending = getDominoNextDueAction(after)!
        eq(pending.kind, 'bot-act', 'the completion is due at once')
        const finished = compareBot(pending.command, Math.max(after.updatedAt, pending.dueAt), 'deferred')
        if (finished.phase !== 'finished') eq(finished.control[mover], 'human', 'then the human controls the seat')
        continue
      }
      if (mayResume && roll < 0.14 && state.updatedAt + 1 < timing.deadlineAt && state.updatedAt + 1 < due.dueAt) {
        table.take(client(state, resumeOf(state, mover), state.updatedAt + 1, mover), 'resume')
        counters.resumed += 1
        continue
      }
      if (state.round.currentPlayerId !== null && getTestBotTurn(state) === null) throw new Error('bot-act is due, but the seat is not under the bot')
      const now = dueBotAct(state)!.now
      compareBot(due.command, now, 'botActs')
      continue
    }
    if (roll < 0.08) { compareBot(due.command, due.dueAt, 'timeouts'); continue }
    if (n === 4 && roll < 0.11 && Object.values(state.statuses).filter((status) => status === 'active').length > 2) {
      table.take(client(state, leaveOf(state, mover), state.updatedAt + 1, mover), 'leave in the own turn')
      counters.leaves += 1
      continue
    }
    humanMove(table)
  }
  if (table.state.phase === 'finished') counters.matchesFinished += 1
  return table.state
}

check('[9] интеграция: turn-timeout, bot-act, отложено връщане и бот на напуснал ползват продуктовата стратегия — решенията и състоянията съвпадат с независим оракул', () => {
  for (const n of [2, 4] as const) {
    const counters: IntegrationCounters = { timeouts: 0, botActs: 0, deferred: 0, resumed: 0, leaverActs: 0, differsFromFallback: 0, draws: 0, multiDraw: 0, roundEnds: 0, matchesFinished: 0, leaves: 0 }
    const matches = 90
    const finals: string[] = []
    for (let seed = 1; seed <= matches; seed += 1) finals.push(canon(simulateIntegration(n, 12_000 + seed, counters)))
    // Детерминизъм: същият мач втори път — същият край.
    for (const seed of [3, 41]) {
      const again: IntegrationCounters = { ...counters, timeouts: 0 }
      eq(canon(simulateIntegration(n, 12_000 + seed, again)), finals[seed - 1]!, `n=${n} seed=${seed}: deterministic`)
    }
    console.log(`        ${n} играчи: мачове ${matches} (приключили ${counters.matchesFinished}); поемания при timeout ${counters.timeouts}; bot-act ${counters.botActs}; отложени връщания ${counters.deferred}; ранни връщания ${counters.resumed}; напускания в свой ход ${counters.leaves}; bot-act на напуснал ${counters.leaverActs}; първо действие различно от резервния ход ${counters.differsFromFallback}; тегления ${counters.draws} (хода с поне 2: ${counters.multiDraw}); край на рунд от бот ${counters.roundEnds}`)
    ok(counters.timeouts > 100 && counters.botActs > 300 && counters.deferred > 30 && counters.resumed > 10 && counters.differsFromFallback > 100 && counters.multiDraw > 10 && counters.roundEnds > 10, `${n} players: coverage ${JSON.stringify(counters)}`)
    if (n === 4) ok(counters.leaves > 20 && counters.leaverActs > 20, `leavers: ${counters.leaves} / ${counters.leaverActs}`)
  }
})

// ── [10] Качество срещу стария резервен ход ─────────────────────────────────

type Policy = (view: DominoRoundView) => DominoBotDecision
const PRODUCT_POLICY: Policy = (view) => chooseDominoBotDecision(view)
const FALLBACK_POLICY: Policy = chooseDominoFallbackBotDecision

type MatchOutcome = {
  winnerId: string
  rounds: number
  points: Record<string, number>
  roundsWon: Record<string, number>
  lostRounds: Record<string, number>
  lostPips: Record<string, number>
  draws: Record<string, number>
}

/**
 * Цял мач (целта по подразбиране) с алгоритмично управление на участниците САМО в тестовата среда: всеки играч е „клиент“ с политика, която гледа само изгледа
 * на мястото си и праща обикновени клиентски команди. В продукта няма начин да се започне мач с ботове.
 */
function playPolicyMatch(n: 2 | 4, seed: number, policyOf: Record<string, Policy>): MatchOutcome {
  const random = seeded(seed)
  let state = startDominoMatch({ matchId: `q-${n}-${seed}`, playerIds: idsFor(n), random, seedSource: seeded(seed + 1), now: T0 })
  const zero = (): Record<string, number> => Object.fromEntries(idsFor(n).map((id) => [id, 0]))
  const out: MatchOutcome = { winnerId: '', rounds: 0, points: zero(), roundsWon: zero(), lostRounds: zero(), lostPips: zero(), draws: zero() }
  for (let guard = 0; guard < 30_000 && state.phase !== 'finished'; guard += 1) {
    let result: DominoMatchCommandResult
    if (state.phase === 'round-pause') result = applyDominoSystemCommand(state, createDominoStartNextRoundCommand(state), { now: (state.timing as { endsAt: number }).endsAt, random })
    else if (state.timing!.kind === 'deal') result = applyDominoSystemCommand(state, { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo }, { now: (state.timing as { endsAt: number }).endsAt })
    else {
      const playerId = state.round.currentPlayerId!
      const view = createDominoRoundView(state.round, playerId)
      result = applyDominoClientCommand(state, commandOfDecision(view, policyOf[playerId]!(view), state.matchId), { actorId: playerId, now: state.updatedAt + 1 })
    }
    const outcome = accepted(result, 'quality simulation')
    state = outcome.state
    for (const event of outcome.events) {
      if (event.type === 'tile-drawn') out.draws[event.playerId]! += 1
      if (event.type === 'round-scored') {
        out.rounds += 1
        if (event.award.playerId !== null) out.points[event.award.playerId]! += event.award.points
        if (event.summary.result.kind === 'winner') {
          out.roundsWon[event.summary.result.winnerId]! += 1
          for (const player of event.summary.players) if (player.playerId !== event.summary.result.winnerId) { out.lostRounds[player.playerId]! += 1; out.lostPips[player.playerId]! += player.pips }
        }
      }
    }
  }
  if (state.phase !== 'finished' || state.result === null) throw new Error(`the match ${n}/${seed} did not finish`)
  out.winnerId = state.result.winnerId
  return out
}

type Metrics = { seatMatches: number; matchWins: number; rounds: number; roundWins: number; points: number; lostRounds: number; lostPips: number; draws: number }
const emptyMetrics = (): Metrics => ({ seatMatches: 0, matchWins: 0, rounds: 0, roundWins: 0, points: 0, lostRounds: 0, lostPips: 0, draws: 0 })
function addMetrics(into: Metrics, out: MatchOutcome, playerId: string): void {
  into.seatMatches += 1
  into.matchWins += out.winnerId === playerId ? 1 : 0
  into.rounds += out.rounds
  into.roundWins += out.roundsWon[playerId]!
  into.points += out.points[playerId]!
  into.lostRounds += out.lostRounds[playerId]!
  into.lostPips += out.lostPips[playerId]!
  into.draws += out.draws[playerId]!
}
const pct = (part: number, whole: number): string => `${((100 * part) / whole).toFixed(1)}%`
const avg = (part: number, whole: number): string => (part / whole).toFixed(2)
function describe(metrics: Metrics): string {
  return `мачове ${pct(metrics.matchWins, metrics.seatMatches)}; рундове ${pct(metrics.roundWins, metrics.rounds)}; точки на мач ${avg(metrics.points, metrics.seatMatches)}; оставащи точки при загуба ${avg(metrics.lostPips, metrics.lostRounds)}; рундове на мач ${avg(metrics.rounds, metrics.seatMatches)}; тегления на мач ${avg(metrics.draws, metrics.seatMatches)}`
}

check('[10] качество: ≥ 2000 мача на продуктовата стратегия срещу стария резервен ход (1000 с двама, 1000 с четирима; балансирани места, еднакви раздавания)', () => {
  let simulated = 0
  for (const n of [2, 4] as const) {
    const seeds = n === 2 ? 500 : 250
    const product = emptyMetrics()
    const baseline = emptyMetrics()
    for (let index = 1; index <= seeds; index += 1) {
      const seed = 40_000 + index
      // Резервният ход срещу себе си (същите раздавания): мерило за самите правила, места и начален играч.
      const mirror = playPolicyMatch(n, seed, Object.fromEntries(idsFor(n).map((id) => [id, FALLBACK_POLICY])))
      simulated += 1
      for (const id of idsFor(n)) addMetrics(baseline, mirror, id)
      // Продуктовата стратегия на всяко място по ред (същите раздавания), останалите — резервният ход.
      for (const bot of idsFor(n)) {
        const outcome = playPolicyMatch(n, seed, Object.fromEntries(idsFor(n).map((id) => [id, id === bot ? PRODUCT_POLICY : FALLBACK_POLICY])))
        simulated += 1
        addMetrics(product, outcome, bot)
      }
    }
    eq(product.seatMatches, seeds * n, 'balanced seats: the product strategy sat at every seat equally often')
    eq(baseline.matchWins * n, baseline.seatMatches, 'the same strategy everywhere: exactly the fair share of matches')
    const fair = 1 / n
    const share = product.matchWins / product.seatMatches
    const margin = 1.96 * Math.sqrt((share * (1 - share)) / product.seatMatches)
    console.log(`        ${n} играчи, ${product.seatMatches} мача на продуктовата стратегия + ${seeds} мача резервен срещу резервен`)
    console.log(`          продуктова: ${describe(product)}`)
    console.log(`          резервна:   ${describe(baseline)}`)
    console.log(`          дял от мачовете: ${(100 * share).toFixed(1)}% ± ${(100 * margin).toFixed(1)} (95%; справедлив дял ${(100 * fair).toFixed(1)}%)`)
    ok(share - margin > fair, `${n} players: the product strategy wins clearly more matches than a fair share`)
    ok(product.roundWins / product.rounds > baseline.roundWins / baseline.rounds, `${n} players: more rounds won`)
    ok(product.lostPips / product.lostRounds < baseline.lostPips / baseline.lostRounds, `${n} players: fewer points left in the hand on a lost round`)
    ok(product.points / product.seatMatches > baseline.points / baseline.seatMatches, `${n} players: more points per match`)
  }
  ok(simulated >= 2000, `${simulated} simulated matches`)
  // Детерминизъм на симулацията: същият мач втори път — същият резултат.
  for (const [n, seed] of [[2, 40_007], [4, 40_011]] as const) {
    const policies = Object.fromEntries(idsFor(n).map((id) => [id, id === 'ann' ? PRODUCT_POLICY : FALLBACK_POLICY]))
    eq(canon(playPolicyMatch(n, seed, policies)), canon(playPolicyMatch(n, seed, policies)), 'a deterministic simulation')
  }
  console.log(`        общо симулирани мачове: ${simulated} (резултатите са срещу стария резервен ход, а не доказателство за сила срещу хора)`)
})

// ── [11] Измервания ─────────────────────────────────────────────────────────

function percentiles(samples: number[]): { text: string; p50: number; p95: number; p99: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
  const fmt = (ms: number): string => (ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(3)} ms`)
  const [p50, p95, p99, max] = [at(50), at(95), at(99), sorted[sorted.length - 1]!]
  return { text: `n=${sorted.length}; p50 ${fmt(p50)}, p95 ${fmt(p95)}, p99 ${fmt(p99)}, max ${fmt(max)}`, p50, p95, p99, max }
}

check('[11] измервания (локално, НЕ доказателство за VPS): едно решение, human timeout, bot-act, най-тежък ход — продуктова стратегия срещу резервния ход и срещу числата на 3Г', () => {
  const time = (fn: () => unknown): number => { const t = performance.now(); fn(); return performance.now() - t }
  // Изгледи за единичните решения.
  const views: DominoRoundView[] = []
  forEachRealState(900, 7007, (_round, _playerId, view) => { views.push(view) })
  for (let i = 0; i < 4000; i += 1) { chooseDominoBotDecision(views[i % views.length]!); chooseDominoFallbackBotDecision(views[i % views.length]!) }
  const productDecision = percentiles(views.map((view) => time(() => chooseDominoBotDecision(view))))
  const fallbackDecision = percentiles(views.map((view) => time(() => chooseDominoFallbackBotDecision(view))))
  // Състояния на мача: ходове на човек (timeout) и на бот (bot-act) от много мачове.
  const humanTurns: DominoMatchState[] = []
  const botTurns: DominoMatchState[] = []
  for (let seed = 1; seed <= 60; seed += 1) {
    const table = new Table(seed % 2 === 0 ? 4 : 2, 3000 + seed, { targetScore: 80 })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') { table.nextRound(); continue }
      if (state.timing!.kind === 'deal') { table.dealDone(); continue }
      const due = getDominoNextDueAction(state)!
      if (due.kind === 'bot-act') { botTurns.push(state); table.take(system(state, due.command, dueBotAct(state)!.now), 'bot-act'); continue }
      humanTurns.push(state)
      if (rng() < 0.08) table.take(system(state, due.command, due.dueAt), 'timeout')
      else humanMove(table, 5)
    }
  }
  const botNow = (state: DominoMatchState): number => dueBotAct(state)!.now
  const runTimeout = (state: DominoMatchState, strategy?: DominoBotStrategy): unknown => system(state, timeoutOf(state), turnTiming(state).deadlineAt, strategy === undefined ? {} : { botStrategy: strategy })
  const runBotAct = (state: DominoMatchState, strategy?: DominoBotStrategy): unknown => system(state, getDominoNextDueAction(state)!.command, botNow(state), strategy === undefined ? {} : { botStrategy: strategy })
  for (let i = 0; i < 400; i += 1) { runTimeout(humanTurns[i % humanTurns.length]!); runTimeout(humanTurns[i % humanTurns.length]!, FALLBACK_STRATEGY); runBotAct(botTurns[i % botTurns.length]!); runBotAct(botTurns[i % botTurns.length]!, FALLBACK_STRATEGY) }
  const timeoutProduct = percentiles(humanTurns.map((state) => time(() => runTimeout(state))))
  const timeoutFallback = percentiles(humanTurns.map((state) => time(() => runTimeout(state, FALLBACK_STRATEGY))))
  const botProduct = percentiles(botTurns.map((state) => time(() => runBotAct(state))))
  const botFallback = percentiles(botTurns.map((state) => time(() => runBotAct(state, FALLBACK_STRATEGY))))
  // Най-тежкият ход: най-много тегления (по оракула на продуктовата стратегия), повторен многократно.
  const heaviest = botTurns.map((state) => ({ state, draws: oracleTurn(state.round, state.round.currentPlayerId!).actions.draws.length })).sort((a, b) => b.draws - a.draws).slice(0, 10)
  const heavyProduct = percentiles(heaviest.flatMap(({ state }) => Array.from({ length: 200 }, () => time(() => runBotAct(state)))))
  const heavyFallback = percentiles(heaviest.flatMap(({ state }) => Array.from({ length: 200 }, () => time(() => runBotAct(state, FALLBACK_STRATEGY)))))
  const ratio = (a: number, b: number): string => `×${(a / b).toFixed(2)}`
  console.log(`        едно решение — продуктова: ${productDecision.text}`)
  console.log(`        едно решение — резервна:   ${fallbackDecision.text}`)
  console.log(`        human timeout — продуктова: ${timeoutProduct.text}`)
  console.log(`        human timeout — резервна:   ${timeoutFallback.text}`)
  console.log(`        bot-act (цял ход) — продуктова: ${botProduct.text}`)
  console.log(`        bot-act (цял ход) — резервна:   ${botFallback.text}`)
  console.log(`        най-тежкият ход (${heaviest[0]!.draws} тегления; топ 10 × 200) — продуктова: ${heavyProduct.text}`)
  console.log(`        най-тежкият ход — резервна: ${heavyFallback.text}`)
  console.log(`        спрямо числата на 3Г (p99, друга машина/момент: timeout 0.272 ms, bot-act 0.347 ms, тежък ход 0.82 ms): timeout ${ratio(timeoutProduct.p99, 0.272)}, bot-act ${ratio(botProduct.p99, 0.347)}, тежък ход ${ratio(heavyProduct.p99, 0.82)}; спрямо резервната сега: timeout ${ratio(timeoutProduct.p99, timeoutFallback.p99)}, bot-act ${ratio(botProduct.p99, botFallback.p99)}, тежък ход ${ratio(heavyProduct.p99, heavyFallback.p99)}`)
  console.log(`        (локално измерване върху ${views.length} изгледа, ${humanTurns.length} хода на човек и ${botTurns.length} хода на бот; не е доказателство за VPS)`)
  ok(views.length > 20_000 && humanTurns.length > 300 && botTurns.length > 300, 'enough samples')
  // Груби горни граници (далеч от измереното): стратегията е синхронна и строго ограничена.
  ok(productDecision.p99 < 2 && productDecision.max < 25, 'a single decision is a fraction of a millisecond')
  ok(timeoutProduct.p99 < 5 && botProduct.p99 < 5 && heavyProduct.p99 < 20, 'a whole bot turn stays far below the bot delay (1–2 s)')
})

// ── [12] Изолация и документация ────────────────────────────────────────────

check('[12] модулът на стратегията е чиста логика (без часовник, случайност, таймери, мрежа, база, скрито състояние, други игри); документацията описва Етап 3Д', () => {
  const present = readdirSync(engineDir)
  ok(present.includes('dominoBotStrategy.ts'), 'dominoBotStrategy.ts exists')
  for (const file of ['dominoBotStrategy.ts', 'dominoMatchBot.ts', 'dominoMatchControl.ts', 'dominoMatchCommands.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js') && present.includes(`${specifier.slice(2, -3)}.ts`)), `${file}: only local imports`)
    ok(!/\b(Date|performance|setTimeout|setInterval|setImmediate|process|console|WebSocket|sqlite|require|Math\.random)\b/.test(stripComments(source)), `${file}: no clock, timers, environment or I/O`)
  }
  // Модулът на стратегията: само публични типове и плочки; без случайност, математика с трансцендентни функции, неограничени цикли и скрити данни.
  const code = stripComments(readFileSync(join(engineDir, 'dominoBotStrategy.ts'), 'utf8'))
  const imports = [...code.matchAll(/import\s+(type\s+)?[^;]*?from\s*['"]([^'"]+)['"]/g)].map((match) => ({ type: match[1] !== undefined, from: match[2]! }))
  eq(imports.map((entry) => entry.from).sort(), ['./dominoChain.js', './dominoMatchBot.js', './dominoRoundView.js', './dominoTiles.js'], 'the only dependencies: the decision format, the chain type, the protected view and the tiles')
  for (const entry of imports) if (entry.from !== './dominoTiles.js') ok(entry.type, `${entry.from}: a type-only import (no values from the state modules)`)
  ok(!/\bMath\b/.test(code), 'no Math at all: only +, −, ×, / (the same result on every platform)')
  ok(!/\b(while|do)\b/.test(code), 'no unbounded loops: only counted `for` loops over fixed sets')
  ok(!/\b(botSeed|boneyard|hands|playerOrder|starterId|mandatoryTile|lastAccepted|seed|random|Random)\b/.test(code), 'no hidden state and no randomness in the module')
  ok(!/\.(sort|reverse|splice|push|pop|shift|unshift)\(/.test(code.replace(/opponentCounts\.push\(/g, '').replace(/scores\.push\(/g, '')), 'the input is never reordered or modified')
  // Тестовите помощници не влизат в продуктовия код; няма друга употреба на стратегията освен чрез двигателя.
  const srcDir = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  const sources = walk(srcDir).filter((file) => file.endsWith('.ts'))
  ok(sources.every((file) => !/dominoTestBot|dominoTestRandom|FALLBACK_STRATEGY/.test(stripComments(readFileSync(file, 'utf8')))), 'no test helper in the production code (imports, not comments)')
  const users = sources.filter((file) => /chooseDominoBotDecision|scoreDominoBotMoves/.test(stripComments(readFileSync(file, 'utf8')))).map((file) => file.slice(srcDir.length + 1).replace(/\\/g, '/')).sort()
  eq(users, ['games/domino/engine/dominoBotStrategy.ts', 'games/domino/engine/dominoMatchControl.ts'], 'only the engine uses the product strategy')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3Д', 'dominoBotStrategy.ts', 'chooseDominoBotDecision', 'scoreDominoBotMoves', 'DOMINO_BOT_WEIGHTS', 'check:domino-engine-stage3e', 'единен механизъм', 'bot-act', 'turn-timeout', 'резервен ход', 'хипергеометрична', 'информационно предимство', 'близнаци']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3E: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

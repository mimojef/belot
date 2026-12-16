/**
 * checkDominoEngineStage3F — Етап 3Е на Домино: атомарно фиксиране на вида на победата (`winnerControlledByBot`) в крайния резултат на мача.
 *
 *   [1]  Победа по цел под човек: последна плочка и блокиране
 *   [2]  Победа по цел под бот: временно заместен; при първия timeout; при планиран bot-act
 *   [3]  След успешно връщане и при многократни замествания — решава само управлението в момента на финализиране
 *   [4]  Отложено връщане: ботът печели при довършването; последен останал при чакаща заявка
 *   [5]  Последен останал под човек и под бот; ботът на доброволно напуснал не може да спечели мача
 *   [6]  Конкуренция — и двата реда: връщане / bot-act, отложено връщане / bot-act, напускане / победа, timeout / човешки ход
 *   [7]  След края: връщане, напускане, повторени timeout и bot-act, закъсняла човешка команда, системни команди — без ефект; JSON
 *   [8]  Инварианти: обърната стойност, липсващо поле, невалиден тип, излишно поле, несъгласувано управление
 *   [9]  Защитен изглед и събитието за край носят същата фиксирана стойност; без скрити данни
 *   [10] 1000 детерминирани мача (500 × 2, 500 × 4) с timeout, bot-act, връщания, отложени връщания и напускания срещу независим оракул
 *   [11] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3f (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyDominoClientCommand,
  applyDominoSystemCommand,
  createDominoMatchView,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  findDominoMatchViolations,
  getDominoNextDueAction,
  projectDominoMatchEvents,
  startDominoMatch,
  type DominoBotDecision,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoMatchViolationCode,
  type DominoRandomSource,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { commandOfDecision, dueBotAct, randomViewStrategy } from './dominoTestBot.js'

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

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, normalize(inner)]))
  }
  return value
}
const canon = (value: unknown): string => JSON.stringify(normalize(value))

function accepted(result: DominoMatchCommandResult, message = 'command'): Accepted {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  return result
}

const valid = (state: unknown, message: string): void => {
  const violations = findDominoMatchViolations(json(state))
  if (violations.length > 0) throw new Error(`${message}: ${canon(violations)}`)
}

// ── Мач с изкуствен часовник ────────────────────────────────────────────────

const system = (state: DominoMatchState, command: unknown, now: number, random?: DominoRandomSource): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, random === undefined ? { now } : { now, random })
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
/** Фазата без стесняване на типа (след команда тя може да се е сменила). */
const phaseOf = (table: { state: DominoMatchState }): string => table.state.phase
const isTurn = (state: DominoMatchState): boolean => state.phase === 'round-active' && state.timing !== null && state.timing.kind === 'turn'
const onTurn = (state: DominoMatchState, playerId: string): boolean => isTurn(state) && state.round.currentPlayerId === playerId
/** Мястото е на ход с последна плочка, която може да постави (следващото действие приключва рунда с победа). */
const lastTileReady = (state: DominoMatchState, playerId: string): boolean =>
  onTurn(state, playerId) && state.round.hands[playerId]!.length === 1 && createDominoRoundView(state.round, playerId).own!.actions.moves.length > 0
const finishEvents = (events: readonly DominoMatchEvent[]): Extract<DominoMatchEvent, { type: 'match-finished' }>[] =>
  events.filter((event): event is Extract<DominoMatchEvent, { type: 'match-finished' }> => event.type === 'match-finished')

type StartOptions = { matchId?: string; targetScore?: number; turnSeconds?: number }

/** Маса с изкуствен часовник; всеки приет преход се проверява от валидатора. */
class Table {
  state: DominoMatchState
  readonly rng: () => number
  readonly random: DominoRandomSource
  finishes = 0
  constructor(n: 2 | 4, seed: number, options: StartOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    this.state = startDominoMatch({ matchId: options.matchId ?? `m-${n}-${seed}`, playerIds: idsFor(n), random: this.random, seedSource: seeded(seed + 7777), now: T0, ...options })
  }
  get now(): number { return this.state.updatedAt }
  get mover(): string { return this.state.round.currentPlayerId! }
  take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    valid(outcome.state, label)
    const finished = finishEvents(outcome.events)
    ok(finished.length <= 1, 'at most one match end per transition')
    if (finished.length === 1) {
      this.finishes += 1
      eq(this.state.phase === 'finished', false, 'a finished match is never finished again')
      eq(outcome.state.phase, 'finished', 'the match-finished event comes with the finalization')
    }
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
    this.take(system(this.state, createDominoStartNextRoundCommand(this.state), timing.endsAt, this.random), 'start')
  }
  /** Произволен позволен ход на човека на ход (клиентска команда). */
  human(delay = 1): DominoMatchEvent[] {
    const state = this.state
    const view = createDominoRoundView(state.round, this.mover)
    const decision = randomViewStrategy(this.rng)(view) as DominoBotDecision
    return this.take(client(state, commandOfDecision(view, decision, state.matchId), state.updatedAt + delay), 'human')
  }
  /** Човекът на ход поставя последната си плочка. */
  humanLastTile(): DominoMatchEvent[] {
    const state = this.state
    const view = createDominoRoundView(state.round, this.mover)
    const move = view.own!.actions.moves[0]!
    const decision: DominoBotDecision = move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }
    return this.take(client(state, commandOfDecision(view, decision, state.matchId), state.updatedAt + 1), 'human last tile')
  }
  timeout(): DominoMatchEvent[] { return this.take(system(this.state, timeoutOf(this.state), Math.max(this.now, turnTiming(this.state).deadlineAt)), 'timeout') }
  botAct(): DominoMatchEvent[] {
    const due = dueBotAct(this.state)
    if (due === null) throw new Error('no bot-act is due')
    return this.take(system(this.state, due.command, due.now), 'bot-act')
  }
  resume(playerId: string, at = this.now + 1): DominoMatchEvent[] { return this.take(client(this.state, resumeOf(this.state, playerId), at, playerId), `resume ${playerId}`) }
  leave(playerId: string, at = this.now + 1): DominoMatchEvent[] { return this.take(client(this.state, leaveOf(this.state, playerId), at, playerId), `leave ${playerId}`) }
  /** Обикновен напредък: пауза, раздаване, дължим bot-act, иначе човешки ход. */
  step(): void {
    const state = this.state
    if (state.phase === 'round-pause') this.nextRound()
    else if (state.timing!.kind === 'deal') this.dealDone()
    else if (getDominoNextDueAction(state)!.kind === 'bot-act') this.botAct()
    else this.human()
  }
  /** Напредва, докато условието стане вярно (true) или мачът приключи (false). */
  until(predicate: (state: DominoMatchState) => boolean, limit = 4000): boolean {
    for (let guard = 0; guard < limit; guard += 1) {
      if (predicate(this.state)) return true
      if (this.state.phase === 'finished') return false
      this.step()
    }
    throw new Error('the match did not reach the condition')
  }
  /** Временно заместване на човека на ход (timeout). */
  replaceMover(): string {
    this.dealDone()
    const mover = this.mover
    this.timeout()
    return mover
  }
}

/** Търси по семена, докато `make` върне нещо (до `limit` семена); иначе грешка на теста. */
function find<T>(label: string, from: number, limit: number, make: (seed: number) => T | null): T {
  for (let seed = from; seed < from + limit; seed += 1) {
    const found = make(seed)
    if (found !== null) return found
  }
  throw new Error(`${label}: no seed in [${from}, ${from + limit}) gives the scenario`)
}
/** Събира до `count` случая по семена. */
function collect<T>(from: number, limit: number, count: number, make: (seed: number) => T | null): T[] {
  const found: T[] = []
  for (let seed = from; seed < from + limit && found.length < count; seed += 1) {
    const item = make(seed)
    if (item !== null) found.push(item)
  }
  return found
}

/** Проверява крайния резултат: структура, стойност, събитие, изглед за всички и замразено управление. */
function expectFinal(table: Table, events: readonly DominoMatchEvent[], expected: { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean }, label: string): void {
  const state = table.state
  eq(state.phase, 'finished', `${label}: finished`)
  eq(state.result, expected, `${label}: the final result`)
  eq(Object.keys(state.result!).sort(), ['reason', 'winnerControlledByBot', 'winnerId'], `${label}: exactly the three fields`)
  eq(state.control[expected.winnerId] === 'bot', expected.winnerControlledByBot, `${label}: equal to the control of the winner at finalization`)
  const finished = finishEvents(events)
  eq(finished.length, 1, `${label}: one match-finished event in the finalizing transition`)
  eq([finished[0]!.winnerId, finished[0]!.reason, finished[0]!.winnerControlledByBot], [expected.winnerId, expected.reason, expected.winnerControlledByBot], `${label}: the event carries the fixed value`)
  for (const viewer of [...state.playerOrder, null, 'stranger']) {
    eq(createDominoMatchView(state, viewer).result, expected, `${label}: the view of ${String(viewer)}`)
    const projected = finishEvents(projectDominoMatchEvents(events, viewer, state) as DominoMatchEvent[])
    eq(projected.map((event) => event.winnerControlledByBot), [expected.winnerControlledByBot], `${label}: the projected event for ${String(viewer)}`)
  }
  eq(getDominoNextDueAction(state), null, `${label}: nothing is due after the end`)
  const restored = json(state)
  eq(findDominoMatchViolations(restored), [], `${label}: JSON round-trip`)
  eq(canon(restored), canon(state))
}

// ── [1] Човешка победа по цел ───────────────────────────────────────────────

check('[1] победа по цел под човек: последна плочка (2 и 4 играчи) и блокиране → winnerControlledByBot = false', () => {
  for (const n of [2, 4] as const) {
    const cases = collect(100 * n, 200, 6, (seed) => {
      const table = new Table(n, seed, { targetScore: 1 })
      table.dealDone()
      if (!table.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!))) return null
      const winner = table.mover
      const events = table.humanLastTile()
      if (table.state.phase !== 'finished') return null
      expectFinal(table, events, { winnerId: winner, reason: 'target', winnerControlledByBot: false }, `n=${n} seed=${seed} last tile`)
      eq(table.state.lastRound!.endReason, 'domino')
      return seed
    })
    ok(cases.length >= 5, `n=${n}: ${cases.length} human wins by the last tile`)
  }
  // Блокиране: победителят е с най-малък сбор (не е непременно този, който е направил последния ход).
  const blocked = collect(1, 600, 6, (seed) => {
    const table = new Table(4, 5000 + seed, { targetScore: 1 })
    let events: DominoMatchEvent[] = []
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') table.nextRound()
      else if (state.timing!.kind === 'deal') table.dealDone()
      else events = table.human()
    }
    if (table.state.lastRound!.endReason !== 'blocked') return null
    expectFinal(table, events, { winnerId: table.state.result!.winnerId, reason: 'target', winnerControlledByBot: false }, `blocked seed=${seed}`)
    return seed
  })
  ok(blocked.length >= 5, `${blocked.length} human wins by a blocked round`)
})

// ── [2] Победа по цел под бот ───────────────────────────────────────────────

check('[2] победа по цел под бот: временно заместен; при първия timeout; при планиран bot-act → winnerControlledByBot = true', () => {
  // Временно заместен (след първия timeout) печели мача по-късно, когато и да е.
  const replaced = collect(1, 400, 8, (seed) => {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, 6000 + seed, { targetScore: 1 })
    const seat = table.replaceMover()
    let events: DominoMatchEvent[] = []
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') table.nextRound()
      else if (state.timing!.kind === 'deal') table.dealDone()
      else if (getDominoNextDueAction(state)!.kind === 'bot-act') events = table.botAct()
      else events = table.human()
    }
    if (table.state.result!.winnerId !== seat) return null
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: true }, `replaced seed=${seed}`)
    return seed
  })
  ok(replaced.length >= 8, `${replaced.length} target wins of a replaced player`)
  // Победа точно в прехода на първия timeout: човекът има последна плочка, времето изтича, ботът поема и я поставя.
  const first = collect(1, 400, 6, (seed) => {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, 7000 + seed, { targetScore: 1 })
    table.dealDone()
    if (!table.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!))) return null
    const winner = table.mover
    const events = table.timeout()
    if (table.state.phase !== 'finished') return null
    ok(events.some((event) => event.type === 'control-changed' && event.playerId === winner && event.control === 'bot' && event.reason === 'turn-timeout'), 'the takeover is in the same transition')
    expectFinal(table, events, { winnerId: winner, reason: 'target', winnerControlledByBot: true }, `first timeout seed=${seed}`)
    return seed
  })
  ok(first.length >= 6, `${first.length} wins at the first timeout`)
  // Победа при планиран bot-act (заместен по-рано; сега на ход с последна плочка).
  const scheduled = collect(1, 600, 6, (seed) => {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, 8000 + seed, { targetScore: 1 })
    const seat = table.replaceMover()
    if (!table.until((state) => lastTileReady(state, seat))) return null
    eq(table.state.control[seat], 'bot')
    const events = table.botAct()
    if (table.state.phase !== 'finished') return null
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: true }, `bot-act seed=${seed}`)
    return seed
  })
  ok(scheduled.length >= 6, `${scheduled.length} wins at a scheduled bot-act`)
})

// ── [3] Връщане и многократни замествания ───────────────────────────────────

check('[3] победа след успешно връщане (човешка) и при многократни замествания — решава само управлението при финализирането', () => {
  const afterResume = collect(1, 600, 6, (seed) => {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, 9000 + seed, { targetScore: 1 })
    const seat = table.replaceMover()
    if (table.state.phase === 'finished' || onTurn(table.state, seat)) return null
    table.resume(seat)
    eq(table.state.control[seat], 'human', 'resumed out of the own turn')
    if (!table.until((state) => lastTileReady(state, seat))) return null
    const events = table.humanLastTile()
    if (phaseOf(table) !== 'finished') return null
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: false }, `after resume seed=${seed}`)
    return seed
  })
  ok(afterResume.length >= 6, `${afterResume.length} human wins after a resume (the bot played before)`)
  // Многократни замествания: на всеки свой ход под човек — timeout; под бот, извън хода — връщане. Победата следва крайното управление.
  const outcomes = { human: 0, bot: 0 }
  let maxReplacements = 0
  for (let seed = 1; seed <= 300 && (outcomes.human < 5 || outcomes.bot < 5); seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, 9500 + seed, { targetScore: 30 })
    table.dealDone()
    const seat = table.mover
    let replacements = 0
    let events: DominoMatchEvent[] = []
    for (let guard = 0; guard < 5000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') { table.nextRound(); continue }
      if (state.timing!.kind === 'deal') { table.dealDone(); continue }
      if (state.control[seat] === 'bot' && !onTurn(state, seat) && table.rng() < 0.5) { events = table.resume(seat); continue }
      const due = getDominoNextDueAction(state)!
      if (due.kind === 'bot-act') { events = table.botAct(); continue }
      if (state.round.currentPlayerId === seat && table.rng() < 0.6) { events = table.timeout(); replacements += 1; continue }
      events = table.human()
    }
    if (table.state.result!.winnerId !== seat || replacements < 3) continue
    maxReplacements = Math.max(maxReplacements, replacements)
    const byBot = table.state.control[seat] === 'bot'
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: byBot }, `multiple seed=${seed}`)
    outcomes[byBot ? 'bot' : 'human'] += 1
  }
  ok(outcomes.human >= 5 && outcomes.bot >= 5 && maxReplacements >= 5, `after many replacements: ${outcomes.human} human and ${outcomes.bot} bot wins (up to ${maxReplacements} replacements)`)
})

// ── [4] Отложено връщане ────────────────────────────────────────────────────

/** Заместеният е на ход (под бот) с последна плочка, а runtime закъснява: връщането идва след човешкия срок → отложено. */
function deferredWithLastTile(seed: number): Table | null {
  const n = seed % 2 === 0 ? 4 : 2
  const table = new Table(n, seed, { targetScore: 1 })
  const seat = table.replaceMover()
  if (!table.until((state) => lastTileReady(state, seat))) return null
  const events = table.resume(seat, turnTiming(table.state).deadlineAt + 7)
  eq(events.map((event) => event.type), ['resume-deferred'], 'the resume is deferred')
  return table
}

check('[4] отложено връщане: ботът печели при довършването (bot); последен останал при чакаща заявка (bot); продължил мач и следваща човешка победа (human)', () => {
  const wins = collect(10_000, 600, 6, (seed) => {
    const table = deferredWithLastTile(seed)
    if (table === null) return null
    const seat = table.mover
    const events = table.botAct()
    if (table.state.phase !== 'finished') return null
    ok(!events.some((event) => event.type === 'control-changed'), 'the control is not given back: the match ended')
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: true }, `deferred win seed=${seed}`)
    return seed
  })
  ok(wins.length >= 6, `${wins.length} bot wins while completing a deferred turn`)
  // Последен останал, докато връщането чака: управлението е още на бота.
  const last = collect(11_000, 400, 6, (seed) => {
    const table = new Table(2, seed, { targetScore: 1 })
    const seat = table.replaceMover()
    if (!table.until((state) => onTurn(state, seat) && state.control[seat] === 'bot')) return null
    table.resume(seat, turnTiming(table.state).deadlineAt + 3)
    eq(turnTiming(table.state).resumeRequestedAt !== null, true)
    const other = table.state.playerOrder.find((id) => id !== seat)!
    const events = table.leave(other)
    expectFinal(table, events, { winnerId: seat, reason: 'last-remaining', winnerControlledByBot: true }, `deferred last-remaining seed=${seed}`)
    return seed
  })
  ok(last.length >= 6, `${last.length} last-remaining wins with a pending deferred resume`)
  // Мачът продължава след довършването: управлението е човешко и следващата победа на същия участник е човешка.
  const continued = collect(12_000, 800, 5, (seed) => {
    const n = seed % 2 === 0 ? 4 : 2
    const table = new Table(n, seed, { targetScore: 60 })
    const seat = table.replaceMover()
    if (!table.until((state) => onTurn(state, seat) && state.control[seat] === 'bot')) return null
    table.resume(seat, turnTiming(table.state).deadlineAt + 3)
    table.botAct()
    if (table.state.phase === 'finished') return null
    eq(table.state.control[seat], 'human', 'the human controls the seat after the completion')
    let events: DominoMatchEvent[] = []
    for (let guard = 0; guard < 5000 && phaseOf(table) !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') table.nextRound()
      else if (state.timing!.kind === 'deal') table.dealDone()
      else events = table.human()
    }
    if (table.state.result!.winnerId !== seat) return null
    expectFinal(table, events, { winnerId: seat, reason: 'target', winnerControlledByBot: false }, `after a deferred resume seed=${seed}`)
    return seed
  })
  ok(continued.length >= 5, `${continued.length} later human wins after a completed deferred resume`)
})

// ── [5] Последен останал ────────────────────────────────────────────────────

check('[5] последен останал: под човек (false), под бот (true); отсъствието само по себе си не е бот; ботът на доброволно напуснал не печели мача', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    // Под човек: в раздаване, в ход, в пауза; при четирима — след три напускания.
    const two = new Table(2, 13_000 + seed, { targetScore: 1 })
    if (seed % 3 === 1) two.dealDone()
    const loser = two.state.playerOrder[seed % 2]!
    const winner = two.state.playerOrder.find((id) => id !== loser)!
    expectFinal(two, two.leave(loser), { winnerId: winner, reason: 'last-remaining', winnerControlledByBot: false }, `human last-remaining seed=${seed}`)
    const four = new Table(4, 13_100 + seed, { targetScore: 1000 })
    four.dealDone()
    const order = [...four.state.playerOrder].sort(() => 0).reverse()
    const survivor = order[seed % 4]!
    let events: DominoMatchEvent[] = []
    for (const id of order.filter((other) => other !== survivor)) {
      if (four.state.phase === 'round-active' && four.state.timing!.kind === 'turn' && getDominoNextDueAction(four.state)!.kind === 'bot-act' && four.state.statuses[four.mover] !== 'active') four.botAct()
      if (four.state.phase === 'finished') break
      events = four.leave(id)
    }
    if (four.state.phase === 'finished' && four.state.result!.reason === 'last-remaining') {
      expectFinal(four, events, { winnerId: survivor, reason: 'last-remaining', winnerControlledByBot: false }, `four players human last-remaining seed=${seed}`)
    }
    // Под бот: временно заместеният печели, когато другият напусне (в своя ход, извън него, в пауза).
    const replaced = new Table(2, 13_200 + seed, { targetScore: 1000 })
    const seat = replaced.replaceMover()
    for (let guard = 0; guard < seed * 3 && replaced.state.phase !== 'finished'; guard += 1) replaced.step()
    if (replaced.state.phase === 'finished') continue
    ok(replaced.state.control[seat] === 'bot', 'still replaced')
    const other = replaced.state.playerOrder.find((id) => id !== seat)!
    expectFinal(replaced, replaced.leave(other), { winnerId: seat, reason: 'last-remaining', winnerControlledByBot: true }, `bot last-remaining seed=${seed}`)
  }
  // „Отсъствие“ без заместване (просто не е на ход и не е изтекъл срок) не е победа чрез бот.
  const idle = new Table(2, 13_500, { targetScore: 1 })
  idle.dealDone()
  const idleWinner = idle.state.playerOrder.find((id) => id !== idle.mover)!
  expectFinal(idle, idle.leave(idle.mover, turnTiming(idle.state).deadlineAt + 60_000), { winnerId: idleWinner, reason: 'last-remaining', winnerControlledByBot: false }, 'a silent player who was never replaced')
  // Ботът на доброволно напуснал печели рунда → без точки и без победа в мача.
  let departed = 0
  for (let seed = 1; seed <= 400 && departed < 6; seed += 1) {
    const table = new Table(4, 14_000 + seed, { targetScore: 1 })
    table.dealDone()
    const leaver = table.state.playerOrder[(seed + 1) % 4]!
    table.leave(leaver)
    for (let guard = 0; guard < 3000 && table.state.phase === 'round-active'; guard += 1) table.step()
    const award = table.state.lastRoundAward
    if (award === null || award.reason !== 'departed-winner') continue
    eq(table.state.lastRound!.result.kind === 'winner' && table.state.lastRound!.result.winnerId, leaver, 'the bot of the leaver won the round')
    eq([table.state.phase, table.state.result, table.state.statuses[leaver]], ['round-pause', null, 'eliminated'], 'but not the match')
    for (let guard = 0; guard < 5000 && table.state.phase !== 'finished'; guard += 1) table.step()
    ok(table.state.result !== null && table.state.result.winnerId !== leaver && table.state.statuses[table.state.result.winnerId] === 'active', 'the match is won by a player with the right to win')
    departed += 1
  }
  ok(departed >= 6, `${departed} rounds won by the bot of a leaver`)
})

// ── [6] Конкуренция ─────────────────────────────────────────────────────────

check('[6] конкуренция — и двата реда: връщане / bot-act; отложено връщане / bot-act; напускане / победа (човек и бот); timeout / човешки ход; напускане на бъдещия победител', () => {
  let pairs = 0
  // Връщане преди човешкия срок срещу bot-act, който би спечелил.
  for (const seed of collect(20_000, 800, 6, (s) => { const n = s % 2 === 0 ? 4 : 2; const t = new Table(n, s, { targetScore: 1 }); const seat = t.replaceMover(); if (!t.until((state) => lastTileReady(state, seat))) return null; t.botAct(); return phaseOf(t) === 'finished' ? s : null })) {
    const make = (): { table: Table; seat: string } => { const n = seed % 2 === 0 ? 4 : 2; const table = new Table(n, seed, { targetScore: 1 }); const seat = table.replaceMover(); table.until((state) => lastTileReady(state, seat)); return { table, seat } }
    const a = make()
    const due = dueBotAct(a.table.state)!
    a.table.resume(a.seat)
    eq(rejected(system(a.table.state, due.command, Math.max(due.now, a.table.now + 1))).reason, 'stale-command', 'the scheduled bot-act is void after the resume')
    expectFinal(a.table, a.table.humanLastTile(), { winnerId: a.seat, reason: 'target', winnerControlledByBot: false }, 'resume, then the human wins')
    const b = make()
    const before = b.table.state
    const events = b.table.botAct()
    expectFinal(b.table, events, { winnerId: b.seat, reason: 'target', winnerControlledByBot: true }, 'bot-act wins, then the resume')
    eq(rejected(client(b.table.state, resumeOf(b.table.state, b.seat), b.table.now + 1, b.seat)).reason, 'match-finished', 'a resume after the end changes nothing')
    eq(rejected(client(b.table.state, resumeOf(before, b.seat), b.table.now + 1, b.seat)).reason, 'match-finished')
    pairs += 1
  }
  // Отложено връщане срещу bot-act: и в двата реда — победа чрез бот.
  for (const seed of collect(21_000, 800, 4, (s) => { const t = deferredWithLastTile(s); if (t === null) return null; t.botAct(); return phaseOf(t) === 'finished' ? s : null })) {
    const a = deferredWithLastTile(seed)!
    const seat = a.mover
    expectFinal(a, a.botAct(), { winnerId: seat, reason: 'target', winnerControlledByBot: true }, 'deferred, then bot-act')
    const n = seed % 2 === 0 ? 4 : 2
    const b = new Table(n, seed, { targetScore: 1 })
    b.replaceMover()
    b.until((state) => lastTileReady(state, seat))
    const late = turnTiming(b.state).deadlineAt + 7
    const due = dueBotAct(b.state)!
    const events = b.take(system(b.state, due.command, late), 'late bot-act')
    expectFinal(b, events, { winnerId: seat, reason: 'target', winnerControlledByBot: true }, 'bot-act, then the late resume')
    eq(rejected(client(b.state, resumeOf(b.state, seat), late + 1, seat)).reason, 'match-finished')
    pairs += 1
  }
  // Напускане срещу победа (двама): човек с последна плочка / заместен с последна плочка.
  for (const replaced of [false, true]) {
    for (const seed of collect(22_000 + (replaced ? 500 : 0), 800, 4, (s) => {
      const t = new Table(2, s, { targetScore: 1 })
      if (replaced) { const seat = t.replaceMover(); if (!t.until((state) => lastTileReady(state, seat))) return null; t.botAct(); return phaseOf(t) === 'finished' ? s : null }
      t.dealDone()
      if (!t.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!))) return null
      // Победата в рунда може да носи 0 точки (противникът е само с 0-0) — тогава мачът не свършва и случаят не е за тази проверка.
      t.humanLastTile()
      return phaseOf(t) === 'finished' ? s : null
    })) {
      const make = (): Table => {
        const t = new Table(2, seed, { targetScore: 1 })
        if (replaced) { const seat = t.replaceMover(); t.until((state) => lastTileReady(state, seat)) } else { t.dealDone(); t.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!)) }
        return t
      }
      const a = make()
      const winner = a.mover
      const other = a.state.playerOrder.find((id) => id !== winner)!
      const pending = replaced ? dueBotAct(a.state)! : null
      const humanMove = replaced ? null : commandOfDecision(createDominoRoundView(a.state.round, winner), { action: 'place', tile: a.state.round.hands[winner]![0]!, ...(createDominoRoundView(a.state.round, winner).own!.actions.moves[0]!.end === 'root' ? {} : { end: createDominoRoundView(a.state.round, winner).own!.actions.moves[0]!.end as 'left' | 'right' }) }, a.state.matchId)
      expectFinal(a, a.leave(other), { winnerId: winner, reason: 'last-remaining', winnerControlledByBot: replaced }, 'the other leaves first')
      if (pending !== null) eq(rejected(system(a.state, pending.command, pending.now + 1)).reason, 'match-finished', 'the bot-act after the end')
      if (humanMove !== null) eq(rejected(client(a.state, humanMove, a.now + 1)).reason, 'match-finished', 'the winning move after the end')
      const b = make()
      const events = replaced ? b.botAct() : b.humanLastTile()
      expectFinal(b, events, { winnerId: winner, reason: 'target', winnerControlledByBot: replaced }, 'the win comes first')
      eq(rejected(client(b.state, leaveOf(b.state, other), b.now + 1, other)).reason, 'match-finished', 'the departure after the end')
      // Бъдещият победител напуска преди да е спечелил: печели другият (по своето управление).
      const c = make()
      expectFinal(c, c.leave(winner), { winnerId: other, reason: 'last-remaining', winnerControlledByBot: false }, 'the would-be winner leaves')
      pairs += 1
    }
  }
  // Timeout срещу човешки ход с последна плочка: преди срока печели човекът; на срока — ботът.
  for (const seed of collect(23_000, 800, 4, (s) => { const t = new Table(2, s, { targetScore: 1 }); t.dealDone(); if (!t.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!))) return null; t.humanLastTile(); return phaseOf(t) === 'finished' ? s : null })) {
    const make = (): Table => { const t = new Table(2, seed, { targetScore: 1 }); t.dealDone(); t.until((state) => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human' && lastTileReady(state, state.round.currentPlayerId!)); return t }
    const a = make()
    const winner = a.mover
    const timeout = timeoutOf(a.state)
    const deadline = turnTiming(a.state).deadlineAt
    expectFinal(a, a.humanLastTile(), { winnerId: winner, reason: 'target', winnerControlledByBot: false }, 'the human moves before the deadline')
    eq(rejected(system(a.state, timeout, deadline)).reason, 'match-finished', 'the timeout after the end')
    const b = make()
    const view = createDominoRoundView(b.state.round, winner)
    const move = view.own!.actions.moves[0]!
    const late = commandOfDecision(view, move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }, b.state.matchId)
    expectFinal(b, b.timeout(), { winnerId: winner, reason: 'target', winnerControlledByBot: true }, 'the deadline passes first')
    eq(rejected(client(b.state, late, deadline + 1)).reason, 'match-finished', 'the late human move after the end')
    pairs += 1
  }
  ok(pairs >= 20, `${pairs} race pairs in both orders`)
})

// ── [7] След края ───────────────────────────────────────────────────────────

/** Всички видове команди след края: всички се отказват с 'match-finished', състоянието не се променя. */
function assertFrozen(state: DominoMatchState, label: string, extra: Obj[] = []): number {
  const before = canon(state)
  const at = state.updatedAt + 1
  const identity = { matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq }
  let refused = 0
  for (const id of state.playerOrder) {
    for (const command of [resumeOf(state, id), leaveOf(state, id), { type: 'place', ...identity, playerId: id, step: state.round.step, tile: 0 }, { type: 'draw', ...identity, playerId: id, step: state.round.step, slotId: '0123456789abcdef' }]) {
      eq(rejected(client(state, command, at, id)).reason, 'match-finished', `${label}: ${String(command.type)} by ${id}`)
      refused += 1
    }
  }
  const systemCommands: Obj[] = [
    { type: 'turn-timeout', ...identity, controlEpoch: 0 },
    { type: 'turn-timeout', ...identity, controlEpoch: 1 },
    { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo },
    { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo + 1 },
    { type: 'start-next-round', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq },
    ...state.playerOrder.map((id) => ({ type: 'bot-act', ...identity, playerId: id, controlEpoch: state.controlEpoch[id]!, botActionAt: at })),
    ...extra,
  ]
  for (const command of systemCommands) {
    eq(rejected(system(state, command, at + 60_000, seeded(1))).reason, 'match-finished', `${label}: system ${String(command.type)}`)
    refused += 1
  }
  eq(canon(state), before, `${label}: no command changed the finished match`)
  eq(getDominoNextDueAction(state), null)
  return refused
}

check('[7] неизменност след края: връщане, напускане, повторени timeout и bot-act, закъсняла човешка команда, повторени системни команди; JSON', () => {
  let refused = 0
  let states = 0
  for (let seed = 1; seed <= 40; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    // Край по цел под бот с повторени последни команди.
    const table = new Table(n, 30_000 + seed, { targetScore: 1 })
    const seat = table.replaceMover()
    let lastSystem: Obj | null = null
    let lastAt = 0
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') table.nextRound()
      else if (state.timing!.kind === 'deal') table.dealDone()
      else if (getDominoNextDueAction(state)!.kind === 'bot-act') { const due = dueBotAct(state)!; lastSystem = due.command; lastAt = due.now; table.botAct() } else if (table.rng() < 0.1) { lastSystem = timeoutOf(state); lastAt = turnTiming(state).deadlineAt; table.timeout() } else table.human()
    }
    const final = table.state
    const result = json(final.result)
    refused += assertFrozen(final, `seed=${seed}`, lastSystem === null ? [] : [lastSystem])
    if (lastSystem !== null) eq(rejected(system(final, lastSystem, Math.max(lastAt, final.updatedAt))).reason, 'match-finished', 'the very last system command again')
    eq(final.result, result, 'the result is the same')
    // JSON: възстановеното състояние отказва същото.
    const restored = json(final)
    eq(findDominoMatchViolations(restored), [])
    refused += assertFrozen(restored, `restored seed=${seed}`)
    eq(restored.result, result)
    states += 1
    void seat
    // Край като последен останал.
    const two = new Table(2, 31_000 + seed, { targetScore: 1000 })
    two.dealDone()
    two.leave(two.state.playerOrder[seed % 2]!)
    refused += assertFrozen(two.state, `last-remaining seed=${seed}`)
    states += 1
  }
  ok(states === 80 && refused > 2000, `${states} finished matches, ${refused} refused commands`)
})

// ── [8] Инварианти ──────────────────────────────────────────────────────────

function finishedSamples(): DominoMatchState[] {
  const samples: DominoMatchState[] = []
  for (let seed = 1; seed <= 12; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const human = new Table(n, 40_000 + seed, { targetScore: 1 })
    human.dealDone()
    human.until(() => false, 5000)
    samples.push(human.state)
    const bot = new Table(n, 40_100 + seed, { targetScore: 1 })
    const seat = bot.replaceMover()
    for (let guard = 0; guard < 5000 && bot.state.phase !== 'finished'; guard += 1) bot.step()
    samples.push(bot.state)
    const last = new Table(2, 40_200 + seed, { targetScore: 1000 })
    const replaced = last.replaceMover()
    if (last.state.phase !== 'finished') last.leave(last.state.playerOrder.find((id) => id !== replaced)!)
    samples.push(last.state)
    void seat
  }
  return samples
}

check('[8] инварианти: обърната стойност, липсващо поле, невалиден тип, излишно поле, несъгласувано управление, резултат преди края → повредено състояние', () => {
  const codes = (state: unknown): DominoMatchViolationCode[] => [...new Set(findDominoMatchViolations(state).map((violation) => violation.code))]
  const samples = finishedSamples()
  const kinds = new Set<string>()
  for (const state of samples) {
    eq(findDominoMatchViolations(json(state)), [], 'the sample is valid')
    kinds.add(`${state.result!.reason}:${state.result!.winnerControlledByBot}`)
    const mutate = (fn: (s: Loose) => void): unknown => { const copy = json(state) as Loose; fn(copy); return copy }
    eq(codes(mutate((s) => { s.result.winnerControlledByBot = !s.result.winnerControlledByBot })), ['match-result'], 'a flipped value')
    eq(codes(mutate((s) => { delete s.result.winnerControlledByBot })), ['match-result'], 'a missing field')
    for (const bad of ['true', 'false', 1, 0, null, {}, []]) eq(codes(mutate((s) => { s.result.winnerControlledByBot = bad })), ['match-result'], `a value of the wrong type: ${JSON.stringify(bad)}`)
    eq(codes(mutate((s) => { s.result.botWin = true })), ['match-result'], 'an extra field')
    eq(codes(mutate((s) => { s.result = { winnerId: s.result.winnerId, reason: s.result.reason } })), ['match-result'], 'the result of the old format')
    // Несъгласувано управление: смяна на управлението на победителя (с поколението) без смяна на резултата.
    eq(codes(mutate((s) => {
      const winner = s.result.winnerId
      s.control[winner] = s.control[winner] === 'bot' ? 'human' : 'bot'
      s.controlEpoch[winner] += 1
    })), ['match-result'], 'the control of the winner does not match the result')
    eq(codes(mutate((s) => { s.result = null })), ['match-result'], 'a finished match without a result')
  }
  eq([...kinds].sort(), ['last-remaining:true', 'target:false', 'target:true'], 'human and bot wins in the samples')
  // Нормално неприключил мач няма резултат (и с новото поле).
  const running = new Table(2, 41_000)
  running.dealDone()
  const copy = json(running.state) as Loose
  copy.result = { winnerId: 'ann', reason: 'target', winnerControlledByBot: false }
  eq(codes(copy), ['match-result'], 'no result before the end')
})

// ── [9] Изглед и събития ────────────────────────────────────────────────────

check('[9] защитеният изглед и събитието за край носят същата фиксирана стойност; без скрити данни', () => {
  for (const state of finishedSamples()) {
    for (const viewer of [...state.playerOrder, null, 'stranger']) {
      const view = createDominoMatchView(state, viewer)
      eq(view.result, state.result, 'the view carries the fixed result')
      const text = JSON.stringify(view)
      ok(!['botSeed', 'botActionAt', 'resumeRequestedAt', state.botSeed].some((secret) => text.includes(secret)), 'no internal data in the view')
    }
  }
  // Събитието се взема от фиксирания резултат: при подправено управление ПРЕДИ финализирането събитието следва резултата, а не по-късно състояние.
  const table = new Table(2, 42_000, { targetScore: 1000 })
  const seat = table.replaceMover()
  const other = table.state.playerOrder.find((id) => id !== seat)!
  const events = table.leave(other)
  const finished = finishEvents(events)[0]!
  eq(finished.winnerControlledByBot, table.state.result!.winnerControlledByBot)
  eq(Object.keys(finished).sort(), ['reason', 'scores', 'type', 'winnerControlledByBot', 'winnerId'], 'only public fields')
  JSON.stringify(projectDominoMatchEvents(events, null, table.state))
})

// ── [10] Симулации срещу независим оракул ───────────────────────────────────

type Tally = { humanTarget: number; botTarget: number; humanLast: number; botLast: number; deferredWins: number; resumedWinners: number; leaves: number; timeouts: number; botActs: number; resumes: number; deferred: number; transitions: number }

/**
 * Независим оракул на управлението: води собствен запис кое място е под бот, само от командите, които тестът подава, и от правилата
 * (timeout → бот; напускане → бот; връщане преди човешкия срок или извън хода → човек; след срока в собствения ход → отложено, човек след
 * довършването, ако мачът продължава). При края очакваният вид на победата е записът за победителя.
 */
function simulate(n: 2 | 4, seed: number, tally: Tally): string {
  const table = new Table(n, seed, { targetScore: n === 2 ? 30 : 60 })
  const rng = makeRng(seed + 17)
  const control: Record<string, 'human' | 'bot'> = Object.fromEntries(idsFor(n).map((id) => [id, 'human' as const]))
  const everReplaced = new Set<string>()
  let pending: string | null = null
  let finishedEvents: DominoMatchEvent[] = []
  const after = (events: DominoMatchEvent[]): void => {
    tally.transitions += 1
    eq(canon(table.state.control), canon(control), `seed=${seed}: the oracle control`)
    if (finishEvents(events).length > 0) finishedEvents = events
  }
  for (let guard = 0; guard < 8000 && table.state.phase !== 'finished'; guard += 1) {
    const state = table.state
    const actives = state.playerOrder.filter((id) => state.statuses[id] === 'active')
    // Напускане на произволен участник с право (по всяко време, вкл. пауза и раздаване).
    if (rng() < (n === 2 ? 0.004 : 0.006)) {
      const who = actives[Math.floor(rng() * actives.length)]!
      control[who] = 'bot'
      if (pending === who) pending = null
      tally.leaves += 1
      after(table.leave(who))
      continue
    }
    // Връщане на временно заместен извън собствения ход.
    const replacedIdle = actives.filter((id) => control[id] === 'bot' && !onTurn(state, id))
    if (replacedIdle.length > 0 && rng() < 0.08) {
      const who = replacedIdle[Math.floor(rng() * replacedIdle.length)]!
      control[who] = 'human'
      tally.resumes += 1
      after(table.resume(who))
      continue
    }
    if (state.phase === 'round-pause') { after((table.nextRound(), [])); continue }
    if (state.timing!.kind === 'deal') { table.dealDone(); after([]); continue }
    const mover = table.mover
    const due = getDominoNextDueAction(state)!
    if (due.kind === 'bot-act') {
      const timing = turnTiming(state)
      // Закъсняло връщане в собствения ход (след човешкия срок) → отложено.
      if (state.statuses[mover] === 'active' && pending === null && rng() < 0.2) {
        const at = timing.deadlineAt + 1 + Math.floor(rng() * 40)
        const events = table.resume(mover, at)
        eq(events.map((event) => event.type), ['resume-deferred'], 'the oracle expects a deferred resume after the deadline')
        pending = mover
        tally.deferred += 1
        after(events)
        continue
      }
      const events = table.botAct()
      tally.botActs += 1
      if (pending === mover) {
        if (phaseOf(table) !== 'finished') control[mover] = 'human'
        else if (table.state.result!.winnerId === mover) tally.deferredWins += 1
        pending = null
      }
      after(events)
      continue
    }
    if (rng() < 0.07) {
      control[mover] = 'bot'
      everReplaced.add(mover)
      tally.timeouts += 1
      after(table.timeout())
      continue
    }
    after(table.human())
  }
  const final = table.state
  ok(final.phase === 'finished' && final.result !== null, `seed=${seed}: the match ends with exactly one winner`)
  const result = final.result!
  ok(final.statuses[result.winnerId] === 'active', 'a winner never left')
  eq(table.finishes, 1, 'the match was finalized exactly once')
  const expected = control[result.winnerId] === 'bot'
  if (pending === result.winnerId) tally.deferredWins += 1
  expectFinal(table, finishedEvents, { winnerId: result.winnerId, reason: result.reason, winnerControlledByBot: expected }, `n=${n} seed=${seed}`)
  if (result.reason === 'target') tally[expected ? 'botTarget' : 'humanTarget'] += 1
  else tally[expected ? 'botLast' : 'humanLast'] += 1
  if (!expected && everReplaced.has(result.winnerId)) tally.resumedWinners += 1
  // След края — без ефект.
  assertFrozen(final, `seed=${seed}`)
  return canon(final)
}

check('[10] 1000 детерминирани мача (500 с двама, 500 с четирима) с timeout, bot-act, връщания, отложени връщания и напускания срещу независим оракул на вида на победата', () => {
  const total: Tally = { humanTarget: 0, botTarget: 0, humanLast: 0, botLast: 0, deferredWins: 0, resumedWinners: 0, leaves: 0, timeouts: 0, botActs: 0, resumes: 0, deferred: 0, transitions: 0 }
  for (const n of [2, 4] as const) {
    const tally: Tally = { humanTarget: 0, botTarget: 0, humanLast: 0, botLast: 0, deferredWins: 0, resumedWinners: 0, leaves: 0, timeouts: 0, botActs: 0, resumes: 0, deferred: 0, transitions: 0 }
    const finals: string[] = []
    for (let index = 1; index <= 500; index += 1) finals.push(simulate(n, 50_000 + n * 1000 + index, tally))
    for (const index of [7, 250]) eq(simulate(n, 50_000 + n * 1000 + index, { ...tally }), finals[index - 1]!, `n=${n}: deterministic`)
    console.log(`        ${n} играчи: 500 мача; човешки победи по цел ${tally.humanTarget}; бот победи по цел ${tally.botTarget}; човешки last-remaining ${tally.humanLast}; бот last-remaining ${tally.botLast}; победи с отложено връщане ${tally.deferredWins}; човешки победи след замествания ${tally.resumedWinners} (timeout ${tally.timeouts}, bot-act ${tally.botActs}, връщания ${tally.resumes}, отложени ${tally.deferred}, напускания ${tally.leaves}, преходи ${tally.transitions})`)
    eq(tally.humanTarget + tally.botTarget + tally.humanLast + tally.botLast, 500)
    for (const key of Object.keys(total) as (keyof Tally)[]) total[key] += tally[key]
  }
  console.log(`        общо: 1000 мача; по цел — човек ${total.humanTarget}, бот ${total.botTarget}; last-remaining — човек ${total.humanLast}, бот ${total.botLast}; с отложено връщане ${total.deferredWins}`)
  ok(total.humanTarget > 50 && total.botTarget > 50 && total.humanLast > 30 && total.botLast > 10 && total.deferredWins > 5 && total.resumedWinners > 20, `coverage: ${JSON.stringify(total)}`)
})

// ── [11] Изолация и документация ────────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

check('[11] видът на победата се определя на едно място (createDominoMatchResult) при финализирането; документацията описва Етап 3Е', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const files = readdirSync(engineDir).filter((file) => file.endsWith('.ts'))
  // Всяко записване на резултат минава през единствената фабрика; стойността на полето се изчислява само там (останалото е копиране).
  for (const file of files) {
    const code = stripComments(readFileSync(join(engineDir, file), 'utf8'))
    for (const line of code.split('\n').filter((text) => /\.result\s*=(?!=)/.test(text))) ok(/createDominoMatchResult\(|cloneDominoMatchResult\(|= null|state\.result === null/.test(line), `${file}: the result is set only by the factory: ${line.trim()}`)
    for (const line of code.split('\n').filter((text) => /winnerControlledByBot:(?!\s*boolean)/.test(text.replace(/'[^']*'/g, "''")))) {
      ok(/winnerControlledByBot: state\.control\[winnerId\] === 'bot'|winnerControlledByBot: (result|event|state\.result)\.winnerControlledByBot/.test(line), `${file}: the value is computed once and then copied: ${line.trim()}`)
    }
  }
  const factory = stripComments(readFileSync(join(engineDir, 'dominoMatch.ts'), 'utf8'))
  ok(/winnerControlledByBot: state\.control\[winnerId\] === 'bot'/.test(factory), 'the factory uses the control at finalization')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3Е', 'winnerControlledByBot', 'createDominoMatchResult', 'check:domino-engine-stage3f', 'победа чрез бот', 'човешка победа', 'момента на финализиране', 'отложено връщане', 'last-remaining', 'Без +1 статистическа победа']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3F (check:domino-engine-stage3f): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

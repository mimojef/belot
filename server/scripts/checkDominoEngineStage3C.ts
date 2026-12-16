/**
 * checkDominoEngineStage3C — Етап 3В на Домино: временно заместване от бот и връщане на реалния играч (изкуствен часовник; без таймери).
 *
 *   [1]  Начално управление: всички 'active' + 'human' (поколение 0); мач не може да започне с ботове
 *   [2]  Първи timeout при всичките 5 времена: преждевременен отказ; незабавно поемане; ботът довършва хода в същия преход
 *   [3]  Довършване на хода срещу независим оракул: директно поставяне, теглене (едно и няколко), timeout по средата на теглене, изчерпване на
 *        купчината, автоматичен пас, блокиране, край на рунда от бота, връщане на реда към същото място (нов ход — не се играе)
 *   [4]  Инжектирана стратегия: получава само изгледа на мястото; невалидни решения и изключения → детерминиран резервен ход; грешки на двигателя не се крият
 *   [5]  Връщане извън собствения ход и в собствения ход преди срока: без нов срок; следващият ход — нормално време; в раздаване и пауза
 *   [6]  Връщане при вече изтекъл срок (закъснял runtime; от Етап 3Г — отложено): без закъснял човешки ход; ботът довършва хода; човекът управлява следващия
 *   [7]  Повторено и неправилно връщане: без ефект; напуснал/елиминиран няма право; подател, мач, поколение
 *   [8]  Многократни замествания и връщания: без лимит, без елиминиране и без брояч на отсъствие
 *   [9]  Човешка команда под бот и бот команда под човек; управлението не се сменя с поле в клиентска команда; разделени канали
 *   [10] Остарели и повторени timeout и бот команди (поколение, ход, рунд, мач)
 *   [11] Напускане на временно заместен: без рестарт, без ново раздаване, без повторно действие на бота; последен останал
 *   [12] Конкуренция — и двата реда: напускане / timeout, връщане / бот, човешки ход / timeout, връщане / напускане, връщане / timeout
 *   [13] Победа на временно заместен: рунд (точките се начисляват), мач по цел (управлението замръзва), последен останал
 *   [14] Управлението се запазва между рундовете; връщане в паузата
 *   [15] JSON; повредени състояния: целеви повреди с точния код и матрица от единични промени
 *   [16] Защитени изгледи и липса на течове (заместеният вижда ръката си без действия; близнаци; проекция на събитията)
 *   [17] Детерминирани симулации на цели мачове с timeout, замествания, връщания, напускания и стратегии срещу независим модел
 *   [18] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3c (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_TURN_SECONDS_OPTIONS,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  applyDominoTrustedBotCommand,
  chooseDominoFallbackBotDecision,
  completeDominoTurnByBot,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  createDominoTrustedBotCommand,
  findDominoMatchViolations,
  getDominoBotTurn,
  getDominoNextDueAction,
  projectDominoMatchEvents,
  startDominoMatch,
  type DominoBotDecision,
  type DominoBotStrategy,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchStartInput,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'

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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Accepted = Extract<DominoMatchCommandResult, { status: 'accepted' }>
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
const idsFor = (n: number): string[] => PLAYER_IDS.slice(0, n)
const UNLIMITED = DOMINO_MAX_TARGET_SCORE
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
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

function countingRandom(seed: number): { source: DominoRandomSource; calls: () => number } {
  const inner = seeded(seed)
  let calls = 0
  return { source: { nextInt(maxExclusive: number): number { calls += 1; return inner.nextInt(maxExclusive) } }, calls: () => calls }
}

function accepted(result: DominoMatchCommandResult, message = 'command'): Accepted {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  return result
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as Obj)) deepFreeze(inner)
  }
  return value
}

// ── Помощници (само публичният интерфейс на каналите) ───────────────────────

function gameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const options = computeDominoTurnOptions(round)
  const base = { matchId: state.matchId, playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (options.kind === 'root') return { type: 'place', ...base, tile: pick(options.tiles, rng) }
  if (options.kind === 'place') { const move = pick(options.moves, rng); return { type: 'place', ...base, tile: move.tile, end: move.end } }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: pick(options.slotIds, rng) }
  throw new Error('the round is finished')
}

function decisionOf(command: Obj): DominoBotDecision {
  if (command.type === 'draw') return { action: 'draw', slotId: command.slotId as string }
  return command.end === undefined ? { action: 'place', tile: command.tile as number } : { action: 'place', tile: command.tile as number, end: command.end as 'left' | 'right' }
}

const client = (state: DominoMatchState, command: unknown, now: number, actorId?: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId: actorId ?? ((command as Obj).playerId as string), now })
const system = (state: DominoMatchState, command: unknown, now: number, extra: { random?: DominoRandomSource; botStrategy?: DominoBotStrategy } = {}): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, { now, ...extra })
const trusted = (state: DominoMatchState, rng: () => number) => createDominoTrustedBotCommand(state, decisionOf(gameCommand(state, rng)))
const botApply = (state: DominoMatchState, command: unknown, now: number): DominoMatchCommandResult => applyDominoTrustedBotCommand(state, command, { now })
const epochOnTurn = (state: DominoMatchState): number => (state.round.currentPlayerId === null ? 0 : state.controlEpoch[state.round.currentPlayerId]!)
const timeoutOf = (state: DominoMatchState, overrides: Obj = {}): Obj => ({ type: 'turn-timeout', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, controlEpoch: epochOnTurn(state), ...overrides })
const leaveOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'leave', matchId: state.matchId, playerId })
const resumeOf = (state: DominoMatchState, playerId: string, overrides: Obj = {}): Obj => ({ type: 'resume', matchId: state.matchId, playerId, controlEpoch: state.controlEpoch[playerId]!, ...overrides })
const deadlineOf = (state: DominoMatchState): number => { const timing = state.timing; if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected'); return timing.deadlineAt }
/** Етап 3Г: срокът на бота за хода (0, ако ходът е под човек). */
const botAt = (state: DominoMatchState): number => (state.timing !== null && state.timing.kind === 'turn' && state.timing.botActionAt !== null ? state.timing.botActionAt : 0)
const startOf = (state: DominoMatchState): number => { const timing = state.timing; if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected'); return timing.startedAt }
const valid = (state: unknown, message: string): void => { const violations = findDominoMatchViolations(json(state)); if (violations.length > 0) throw new Error(`${message}: ${canon(violations)}`) }

type StartOptions = Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> & { matchId?: string }

/** Маса с изкуствен часовник: всяко действие е в посочен момент; системните команди — по срока. */
class Table {
  state: DominoMatchState
  readonly rng: () => number
  readonly random: DominoRandomSource
  constructor(n: 2 | 4, seed: number, options: StartOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    this.state = startDominoMatch({ matchId: options.matchId ?? `m-${n}-${seed}`, playerIds: idsFor(n), random: this.random, seedSource: seeded(seed + 7777), now: T0, targetScore: UNLIMITED, ...options })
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
  /** Ход на мястото на ход след `delay` ms: човек — клиентски вход; място под бот — доверен канал. */
  play(delay = 1): DominoMatchEvent[] {
    // Етап 3Г: ботът действа не по-рано от срока си за хода.
    const at = Math.max(this.now + delay, botAt(this.state))
    if (getDominoBotTurn(this.state) !== null) return this.take(botApply(this.state, trusted(this.state, this.rng), at), 'bot')
    return this.take(client(this.state, gameCommand(this.state, this.rng), at), 'play')
  }
  timeout(extra = 0, botStrategy?: DominoBotStrategy): DominoMatchEvent[] {
    const at = Math.max(this.now, deadlineOf(this.state) + extra)
    return this.take(system(this.state, timeoutOf(this.state), at, botStrategy === undefined ? {} : { botStrategy }), 'timeout')
  }
  resume(playerId: string, delay = 1): DominoMatchEvent[] { return this.take(client(this.state, resumeOf(this.state, playerId), this.now + delay, playerId), `resume ${playerId}`) }
  leave(playerId: string, delay = 1): DominoMatchEvent[] { return this.take(client(this.state, leaveOf(this.state, playerId), this.now + delay, playerId), `leave ${playerId}`) }
  nextRound(): void {
    const timing = this.state.timing!
    if (timing.kind !== 'pause') throw new Error('not in a pause')
    this.take(system(this.state, createDominoStartNextRoundCommand(this.state), timing.endsAt, { random: this.random }), 'start')
  }
  /** Напредва (ходове, раздаване, нов рунд — без timeout), докато условието стане вярно. */
  until(predicate: (state: DominoMatchState) => boolean, limit = 5000): boolean {
    for (let guard = 0; guard < limit; guard += 1) {
      if (predicate(this.state)) return true
      const state = this.state
      if (state.phase === 'finished') return false
      if (state.phase === 'round-pause') this.nextRound()
      else if (state.timing!.kind === 'deal') this.dealDone()
      else this.play(3)
    }
    return false
  }
}

const onTurn = (state: DominoMatchState, playerId: string): boolean => state.phase === 'round-active' && state.timing !== null && state.timing.kind === 'turn' && state.round.currentPlayerId === playerId

/** Временно заместеният е отново на ход, а ботът още не е действал. */
function replacedOnTurn(n: 2 | 4, seed: number, options: StartOptions = {}): { table: Table; mover: string } {
  const table = new Table(n, seed, options)
  table.dealDone()
  const mover = table.state.round.currentPlayerId!
  table.timeout()
  if (!table.until((state) => onTurn(state, mover))) throw new Error(`seed ${seed}: the replaced player is not on turn again`)
  if (table.state.control[mover] !== 'bot') throw new Error('expected a seat under the bot')
  return { table, mover }
}

// ── Независим оракул за резервния ход ──────────────────────────────────────

const TILE_PAIRS: Array<[number, number]> = []
for (let low = 0; low <= 6; low += 1) for (let high = low; high <= 6; high += 1) TILE_PAIRS.push([low, high])

type FallbackOutcome = { draws: string[]; placed: { tile: number; end: string } | null; passed: boolean }

/** Какво прави резервният ход (без стратегия): тегли от първата позиция до ход, поставя първия ход по реда на ръката ('left' преди 'right'), иначе пас. */
function oracleFallback(round: DominoRoundState, playerId: string): FallbackOutcome {
  const hand = [...round.hands[playerId]!]
  const boneyard = round.boneyard.map((slot) => ({ slotId: slot.slotId, tile: slot.tile }))
  const ends = round.chain.ends
  if (ends === null) return { draws: [], placed: { tile: round.mandatoryTile ?? hand[0]!, end: 'root' }, passed: false }
  const draws: string[] = []
  for (;;) {
    for (const tile of hand) {
      const [a, b] = TILE_PAIRS[tile]!
      if (a === ends.left || b === ends.left) return { draws, placed: { tile, end: 'left' }, passed: false }
      if (a === ends.right || b === ends.right) return { draws, placed: { tile, end: 'right' }, passed: false }
    }
    if (boneyard.length === 0) return { draws, placed: null, passed: true }
    const slot = boneyard.shift()!
    draws.push(slot.slotId)
    hand.push(slot.tile)
  }
}

/** Действията на мястото в изтеклия ход според събитията на прехода. */
function moverActions(events: readonly DominoMatchEvent[], mover: string, turnSeq: number): FallbackOutcome {
  const draws: string[] = []
  let placed: { tile: number; end: string } | null = null
  let passed = false
  for (const event of events) {
    if (event.type === 'tile-drawn' && event.playerId === mover && placed === null && !passed) draws.push(event.slotId)
    if (event.type === 'tile-placed' && event.playerId === mover && placed === null && !passed) placed = { tile: event.tile, end: event.end }
    if (event.type === 'turn-passed' && event.playerId === mover && event.turnSeq === turnSeq) passed = true
  }
  return { draws, placed, passed }
}

type Takeover = { before: DominoMatchState; result: Accepted; mover: string; categories: string[] }

/** Класифицира поемането: какво е направил ботът в изтеклия ход и какво е последвало в същия преход. */
function classify(before: DominoMatchState, result: Accepted): string[] {
  const mover = before.round.currentPlayerId!
  const turnSeq = before.round.turnSeq
  const actions = moverActions(result.events, mover, turnSeq)
  const after = result.state
  const categories: string[] = []
  if (before.round.chain.ends === null) categories.push('root')
  if (actions.placed !== null && actions.draws.length === 0) categories.push('direct-place')
  if (actions.placed !== null && actions.draws.length === 1) categories.push('one-draw')
  if (actions.draws.length >= 2) categories.push('multi-draw')
  if (actions.passed && actions.draws.length > 0) categories.push('exhaust-pass')
  if (before.round.step > 0) categories.push('mid-draw')
  if (result.events.some((event) => event.type === 'round-ended' && event.reason === 'blocked')) categories.push('blocked')
  if (result.events.some((event) => event.type === 'round-ended' && event.reason === 'domino' && event.winnerId === mover)) categories.push('domino')
  if (after.phase === 'round-active' && after.round.currentPlayerId === mover && after.round.turnSeq > turnSeq) categories.push('returns')
  if (result.events.some((event) => event.type === 'match-finished' && event.winnerId === mover)) categories.push('match-win')
  return categories
}

/** Събира поемания при всяко човешко място на ход в много мачове (поемането се изчислява встрани; мачът продължава с човешки ходове). */
function collectTakeovers(n: 2 | 4, seeds: number, options: StartOptions, onTakeover: (takeover: Takeover) => void): void {
  for (let seed = 1; seed <= seeds; seed += 1) {
    const table = new Table(n, 900 + seed, { turnSeconds: DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!, targetScore: 60, ...options })
    for (let guard = 0; guard < 1500 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') { table.nextRound(); continue }
      if (state.timing!.kind === 'deal') { table.dealDone(); continue }
      const mover = state.round.currentPlayerId!
      const result = accepted(system(state, timeoutOf(state), deadlineOf(state) + (guard % 3) * 700), 'takeover')
      onTakeover({ before: state, result, mover, categories: classify(state, result) })
      // Понякога човекът тегли веднъж и после времето изтича (timeout по средата на теглене).
      if (computeDominoTurnOptions(state.round).kind === 'draw' && state.round.boneyard.length >= 2 && table.rng() < 0.6) {
        const drew = accepted(client(state, gameCommand(state, table.rng), state.updatedAt + 50), 'draw')
        if (drew.state.phase === 'round-active' && drew.state.round.turnSeq === state.round.turnSeq) {
          const mid = accepted(system(drew.state, timeoutOf(drew.state), deadlineOf(drew.state)), 'mid-draw takeover')
          onTakeover({ before: drew.state, result: mid, mover, categories: classify(drew.state, mid) })
        }
      }
      table.play(5)
    }
  }
}

// ── [1] Начално управление ──────────────────────────────────────────────────

check('[1] начално управление: всички active + human (поколение 0); мач не може да започне с ботове', () => {
  for (const n of [2, 4] as const) {
    const state = startDominoMatch({ matchId: `s-${n}`, playerIds: idsFor(n), random: seeded(n), now: T0 })
    eq(state.statuses, Object.fromEntries(idsFor(n).map((id) => [id, 'active'])))
    eq(state.control, Object.fromEntries(idsFor(n).map((id) => [id, 'human'])), 'everybody starts under human control')
    eq(state.controlEpoch, Object.fromEntries(idsFor(n).map((id) => [id, 0])))
    eq(findDominoMatchViolations(state), [])
    for (const viewer of [...idsFor(n), null]) {
      eq(createDominoMatchView(state, viewer).players.map((player) => [player.status, player.control, player.controlEpoch, player.canResume]), idsFor(n).map(() => ['active', 'human', 0, false]))
    }
    eq(getDominoBotTurn(state), null, 'no bot at the start')
    const table = new Table(n, 3)
    table.dealDone()
    eq(getDominoBotTurn(table.state), null, 'no bot on the first turn')
    eq(getDominoNextDueAction(table.state)!.kind, 'turn-timeout', 'the first turn is a human turn')
  }
  // Входът няма поле за ботове: всяко непознато поле е отказ.
  for (const extra of [{ control: { ann: 'bot', bob: 'human' } }, { controlEpoch: { ann: 1, bob: 0 } }, { bots: ['ann'] }, { botPlayers: 1 }, { statuses: { ann: 'leaving' } }, { botStrategy: () => null }]) {
    throwsEngine(() => startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: T0, random: seeded(1), ...extra } as never), 'invalid-input', `a start with ${Object.keys(extra)[0]!}`)
  }
  // Състояние без полетата на управлението (от Етап 3Б) е повредено.
  const old = json(startDominoMatch({ matchId: 'o', playerIds: idsFor(2), random: seeded(2), now: T0 })) as Loose
  delete old.control
  delete old.controlEpoch
  ok(findDominoMatchViolations(old).some((violation) => violation.code === 'match-structure'), 'a Stage 3B state without control is rejected')
})

// ── [2] Първи timeout ──────────────────────────────────────────────────────

check('[2] първи timeout при всичките 5 времена: преждевременен отказ; незабавно поемане (без 1–2 s); ботът довършва хода в същия преход', () => {
  let compared = 0
  for (const turnSeconds of [5, 10, 15, 20, 30] as const) {
    for (const n of [2, 4] as const) {
      for (const seed of [1, 2, 3]) {
        const table = new Table(n, 100 + turnSeconds * 7 + seed, { turnSeconds })
        table.dealDone()
        if (seed > 1) table.until((state) => state.round.chain.ends !== null && state.phase === 'round-active' && state.timing!.kind === 'turn')
        const state = table.state
        const mover = state.round.currentPlayerId!
        const deadline = deadlineOf(state)
        eq(deadline - startOf(state), turnSeconds * 1000)
        const before = canon(state)
        const counter = countingRandom(seed)
        for (const at of [state.updatedAt, deadline - 1]) eq(rejected(system(state, timeoutOf(state), at, { random: counter.source })).reason, 'too-early', `${turnSeconds} s: before the deadline`)
        eq(canon(state), before, 'a premature timeout changes nothing')
        for (const extra of [0, 4321]) {
          const result = accepted(system(state, timeoutOf(state), deadline + extra, { random: counter.source }), `${turnSeconds} s timeout`)
          const after = result.state
          valid(after, 'after the takeover')
          eq(counter.calls(), 0, 'a takeover never shuffles')
          eq(result.events.slice(0, 2), [
            { type: 'turn-expired', roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: mover },
            { type: 'control-changed', playerId: mover, control: 'bot', reason: 'turn-timeout' },
          ], 'the takeover is announced first')
          eq([after.statuses[mover], after.control[mover], after.controlEpoch[mover]], ['active', 'bot', 1], 'still active, now under the bot')
          eq(after.updatedAt, deadline + extra, 'at once, without a reaction delay')
          // Ботът довърши хода в същия преход: няма публикувано състояние „заместен, но ходът не е довършен“.
          ok(after.phase !== 'round-active' || after.round.turnSeq > state.round.turnSeq, 'the expired turn is finished in the same transition')
          ok(result.events.slice(2).some((event) => (event.type === 'tile-placed' || event.type === 'turn-passed') && event.playerId === mover), 'the bot acted for the seat')
          if (after.phase === 'round-active') {
            // Етап 3Г: ако редът се върне на заместения, новият ход е на бота — с нов срок 1000–2000 ms от началото на хода.
            const nextTiming = after.timing as { botActionAt: number | null }
            const nextBot = after.control[after.round.currentPlayerId!] === 'bot'
            eq(after.timing, { kind: 'turn', roundNo: after.round.roundNo, turnSeq: after.round.turnSeq, startedAt: deadline + extra, deadlineAt: deadline + extra + turnSeconds * 1000, botActionAt: nextBot ? nextTiming.botActionAt : null, resumeRequestedAt: null }, 'the next turn starts at the takeover with the normal time')
            if (nextBot) ok(nextTiming.botActionAt! - (deadline + extra) >= 1000 && nextTiming.botActionAt! - (deadline + extra) <= 2000, 'a later bot turn is delayed by 1000–2000 ms')
          }
          eq(moverActions(result.events, mover, state.round.turnSeq), oracleFallback(state.round, mover), 'the bot played the fallback move (independent oracle)')
          compared += 1
          // Човекът вече не може да действа в този ход.
          const late = rejected(client(after, gameCommand(state, makeRng(1)), deadline + extra)).reason
          ok(['bot-controlled', 'round-pause', 'match-finished'].includes(late), `no human action after the takeover (${late})`)
        }
      }
    }
  }
  ok(compared >= 60, `${compared} first takeovers`)
})

// ── [3] Довършване на хода ─────────────────────────────────────────────────

check('[3] довършване на хода срещу независим оракул: теглене, по средата на теглене, изчерпване, пас, блокиране, край на рунда, връщане на реда (нов ход не се играе)', () => {
  const found = new Map<string, Takeover>()
  let compared = 0
  let maxActions = 0
  const inspect = (takeover: Takeover): void => {
    const { before, result, mover } = takeover
    const after = result.state
    valid(after, 'takeover')
    eq(moverActions(result.events, mover, before.round.turnSeq), oracleFallback(before.round, mover), 'the fallback move matches the oracle')
    compared += 1
    const actions = result.events.filter((event) => (event.type === 'tile-drawn' || event.type === 'tile-placed') && event.playerId === mover).length
    maxActions = Math.max(maxActions, actions)
    ok(actions <= before.round.boneyard.length + 1, 'at most boneyard + 1 actions in one turn')
    // Само текущият ход: след хода на мястото няма друго негово действие в този преход.
    const turnStartIndex = result.events.findIndex((event, index) => index > 1 && event.type === 'turn-started')
    if (turnStartIndex >= 0) ok(result.events.slice(turnStartIndex).every((event) => !((event.type === 'tile-placed' || event.type === 'tile-drawn') && event.playerId === mover)), 'no action of the seat after its turn ended')
    if (before.round.step > 0) eq(result.events.filter((event) => event.type === 'tile-drawn' && event.playerId === mover).length + before.round.step <= before.round.step + before.round.boneyard.length, true)
    for (const category of takeover.categories) if (!found.has(category)) found.set(category, takeover)
  }
  collectTakeovers(2, 70, {}, inspect)
  collectTakeovers(4, 30, {}, inspect)
  collectTakeovers(2, 40, { targetScore: 12 }, inspect)
  for (const category of ['root', 'direct-place', 'one-draw', 'multi-draw', 'mid-draw', 'exhaust-pass', 'blocked', 'domino', 'returns', 'match-win']) ok(found.has(category), `a takeover of kind ${category} was found`)
  // По средата на теглене: ботът продължава от текущата стъпка със същия turnSeq и същия срок.
  const mid = found.get('mid-draw')!
  ok(mid.before.round.step > 0 && mid.before.round.lastAccepted!.action === 'draw', 'the human had drawn before the deadline')
  // Изчерпване и автоматичен пас: ботът изтегли всичко и пасува; пасът не е timeout.
  const exhaust = found.get('exhaust-pass')!
  eq(exhaust.result.state.round.boneyard.length, 0, 'the boneyard is used up')
  eq(exhaust.result.events.filter((event) => event.type === 'control-changed').length, 1, 'the pass is not another takeover')
  // Блокиране: рундът минава в паузата (или край) с точкуване.
  const blocked = found.get('blocked')!
  ok(blocked.result.state.phase !== 'round-active' && blocked.result.state.lastRound!.endReason === 'blocked', 'a blocked round is scored')
  // Край на рунда от бота: победителят е временно заместеният и точките са начислени (не „departed-winner“).
  const domino = found.get('domino')!
  eq(domino.result.state.lastRoundAward!.reason, 'winner', 'the replaced player wins the round')
  eq(domino.result.state.lastRoundAward!.playerId, domino.mover)
  eq(domino.result.state.scores[domino.mover], domino.before.scores[domino.mover]! + domino.result.state.lastRound!.result.awardedPoints, 'the points are credited')
  // Връщане на реда: след пасове редът е отново на мястото — НОВ ход, който не се играе в този преход.
  const returns = found.get('returns')!
  eq(returns.result.state.round.currentPlayerId, returns.mover)
  ok(returns.result.state.round.turnSeq > returns.before.round.turnSeq, 'a new turn')
  eq(returns.result.state.round.step, 0, 'nothing done in the new turn')
  eq(getDominoBotTurn(returns.result.state)!.playerId, returns.mover, 'the new turn waits for the bot action (Stage 3G)')
  const returnsDue = getDominoNextDueAction(returns.result.state)!
  eq([returnsDue.kind, returnsDue.dueAt], ['bot-act', botAt(returns.result.state)], 'and has no human timeout: only the delayed bot action')
  ok(returnsDue.dueAt - startOf(returns.result.state) >= 1000 && returnsDue.dueAt - startOf(returns.result.state) <= 2000, 'delayed by 1000–2000 ms')
  eq(returns.result.events.filter((event) => event.type === 'tile-placed' && event.playerId === returns.mover).length, 1, 'exactly one placement by the seat')
  console.log(`        поемания срещу оракула: ${compared}; най-много действия в един ход: ${maxActions}; видове: ${[...found.keys()].join(', ')}`)
})

// ── [4] Инжектирана стратегия и резервен ход ───────────────────────────────

check('[4] инжектирана стратегия: само изгледът на мястото; невалидни решения и изключения → резервен ход; грешките на двигателя не се крият', () => {
  // Състояния за поемане: различни видове (теглене, поставяне, първа плочка).
  const samples: Takeover[] = []
  collectTakeovers(2, 12, {}, (takeover) => { if (samples.length < 120 && takeover.categories.length > 0) samples.push(takeover) })
  collectTakeovers(4, 4, {}, (takeover) => { if (samples.length < 160) samples.push(takeover) })
  const firstMove = (view: DominoRoundView): DominoBotDecision => chooseDominoFallbackBotDecision(view)
  const handOf = (view: DominoRoundView): number[] => view.own!.hand
  const bad: Array<[string, DominoBotStrategy]> = [
    ['throws', () => { throw new Error('boom') }],
    ['throws an engine error', () => { throw new DominoEngineError('invariant-violation', 'fake') }],
    ['undefined', () => undefined], ['null', () => null], ['number', () => 5], ['string', () => 'place'], ['array', () => [{ action: 'place', tile: 0 }]],
    ['empty object', () => ({})], ['pass', () => ({ action: 'pass' })],
    ['extra player field', (view) => ({ ...firstMove(view), playerId: 'bob' })],
    ['extra identity field', (view) => ({ ...firstMove(view), turnSeq: 999, roundNo: 1 })],
    ['extra trusted field', (view) => ({ ...firstMove(view), trusted: true })],
    ['tile not in hand', (view) => ({ action: 'place', tile: [...Array(28).keys()].find((tile) => !handOf(view).includes(tile))! })],
    ['tile id out of range', () => ({ action: 'place', tile: 28 })],
    ['illegal tile in hand', (view) => { const legal = new Set(view.own!.actions.moves.map((move) => move.tile)); const tile = handOf(view).find((t) => !legal.has(t)); return { action: 'place', tile: tile ?? 99 } }],
    ['invalid end', (view) => ({ action: 'place', tile: handOf(view)[0]!, end: 'middle' })],
    ['end on the first tile', (view) => ({ action: 'place', tile: handOf(view)[0]!, end: 'left' })],
    ['draw with a move or unknown slot', () => ({ action: 'draw', slotId: '0123456789abcdef' })],
    ['malformed slot', () => ({ action: 'draw', slotId: 'xyz' })],
    ['throwing getter', () => ({ action: 'place', get tile(): number { throw new Error('getter') } })],
    ['hostile proxy', () => new Proxy({}, { ownKeys(): never { throw new Error('proxy') } })],
    ['class instance', () => new (class { action = 'place'; tile = 0 })()],
    ['promise', async () => ({ action: 'place', tile: 0 })],
    ['frozen garbage', () => Object.freeze({ action: 'place', tile: -1 })],
  ]
  let comparisons = 0
  for (const sample of samples) {
    const state = sample.before
    const at = deadlineOf(state)
    const reference = canon(accepted(system(state, timeoutOf(state), at)))
    for (const [name, strategy] of bad) {
      const result = accepted(system(state, timeoutOf(state), at, { botStrategy: strategy }), name)
      eq(canon(result), reference, `${name}: the fallback move is played`)
      comparisons += 1
    }
    // Стратегия, която променя изгледа: състоянието не се засяга (изгледът е копие).
    const vandal: DominoBotStrategy = (view) => { const decision = firstMove(view); view.own!.hand.length = 0; view.chain.tiles.length = 0; (view.players as Loose[]).length = 0; return decision }
    eq(canon(accepted(system(state, timeoutOf(state), at, { botStrategy: vandal }))), reference, 'a strategy that changes its view changes nothing')
  }
  // Валидна стратегия: решението ѝ се играе (последният позволен ход / последната позиция); получава само изгледа на мястото.
  let differed = 0
  let calls = 0
  const lastDecision = (view: DominoRoundView): DominoBotDecision => {
    const moves = view.own!.actions.moves
    if (moves.length > 0) { const move = moves[moves.length - 1]!; return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end } }
    const slots = view.own!.actions.draw!.slotIds
    return { action: 'draw', slotId: slots[slots.length - 1]! }
  }
  for (const sample of samples) {
    const state = sample.before
    const mover = sample.mover
    const seen: Array<{ receiver: unknown; args: unknown[]; decision: DominoBotDecision }> = []
    const last: DominoBotStrategy = function (this: unknown, ...args: unknown[]) {
      const decision = lastDecision(args[0] as DominoRoundView)
      seen.push({ receiver: this, args, decision: json(decision) })
      return decision
    }
    const result = accepted(system(state, timeoutOf(state), deadlineOf(state), { botStrategy: last }))
    valid(result.state, 'strategy result')
    calls += seen.length
    ok(seen.length >= 1 && seen.length <= state.round.boneyard.length + 1, 'the strategy is asked at most boneyard + 1 times')
    // Действията на мястото в прехода са точно решенията на стратегията (теглене, теглене, …, поставяне — или пас след изчерпване).
    const own = result.events.filter((event) => (event.type === 'tile-drawn' || event.type === 'tile-placed') && event.playerId === mover)
    eq(own.length, seen.length, 'every decision of the strategy was played')
    // Изгледът при k-тото питане: ръката отпреди хода плюс първите k изтеглени плочки; купчината — по-малка с k.
    const drawnTiles = own.filter((event) => event.type === 'tile-drawn').map((event) => (event as { tile: number }).tile)
    seen.forEach(({ receiver, args, decision }, index) => {
      ok(receiver === undefined, 'no receiver')
      eq(args.length, 1, 'the strategy gets exactly one argument')
      const view = args[0] as DominoRoundView
      eq(Object.keys(view).sort(), ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer'], 'only the protected view of the seat')
      eq(view.viewer, { playerId: mover, role: 'player' })
      ok(view.players.every((player) => Object.keys(player).sort().join() === 'handCount,playerId'), 'only counts of the other hands')
      eq(view.boneyardCount, state.round.boneyard.length - index, 'a fresh view after each draw')
      eq(view.own!.hand, [...state.round.hands[mover]!, ...drawnTiles.slice(0, index)], 'its own hand at that moment')
      eq(view.turn, { roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: state.round.step + index })
      const played = own[index]!
      if (decision.action === 'draw') eq([played.type, (played as { slotId: string }).slotId], ['tile-drawn', decision.slotId], 'the chosen slot was drawn')
      else eq([played.type, (played as { tile: number }).tile], ['tile-placed', decision.tile], 'the chosen tile was placed')
      if (canon(chooseDominoFallbackBotDecision(view)) !== canon(decision)) differed += 1
    })
  }
  ok(differed > 20, `${differed} decisions of the strategy differed from the fallback and were played`)
  // Невалидна стратегия в средата: сървърна грешка.
  const s = samples[0]!.before
  for (const badStrategy of [5, 'x', {}, null, [], true]) throwsEngine(() => system(s, timeoutOf(s), deadlineOf(s), { botStrategy: badStrategy as never }), 'invalid-input', `env.botStrategy ${String(badStrategy)}`)
  // Резервният ход: детерминиран, от изгледа; без действия → грешка на двигателя.
  const view = getDominoBotTurn(replacedOnTurn(2, 41).table.state)!.view
  eq(canon(chooseDominoFallbackBotDecision(view)), canon(chooseDominoFallbackBotDecision(json(view))), 'deterministic')
  throwsEngine(() => chooseDominoFallbackBotDecision(createDominoRoundView(samples[0]!.before.round, null)), 'invariant-violation', 'a spectator view has no move')
  throwsEngine(() => chooseDominoFallbackBotDecision({ ...view, own: { hand: view.own!.hand, actions: { moves: [], draw: null } } }), 'invariant-violation', 'no action')
  // completeDominoTurnByBot: само за мястото на ход; входът не се променя; грешките на двигателя излизат навън.
  const frozen = deepFreeze(json(s.round))
  const mover = frozen.currentPlayerId!
  const other = frozen.playerOrder.find((id) => id !== mover)!
  throwsEngine(() => completeDominoTurnByBot(frozen, other), 'invariant-violation', 'not the seat on turn')
  const done = completeDominoTurnByBot(frozen, mover)
  ok(done.actions >= 1 && done.fallbacks === 0, 'without a strategy no fallback is counted')
  eq(completeDominoTurnByBot(frozen, mover, () => null).fallbacks, done.actions, 'every refused decision is counted')
  const corrupt = json(s.round) as Loose
  corrupt.hands[mover] = [...corrupt.hands[mover], corrupt.hands[mover][0]]
  throwsEngine(() => completeDominoTurnByBot(corrupt, mover, () => { throw new Error('strategy') }), 'invariant-violation', 'an engine invariant error is not hidden behind the fallback')
  throwsEngine(() => system({ ...s, phase: 'round-pause' } as DominoMatchState, timeoutOf(s), deadlineOf(s), { botStrategy: () => null }), 'invariant-violation', 'a corrupt match is not hidden either')
  console.log(`        сравнения с резервния ход: ${comparisons}; извиквания на валидна стратегия: ${calls}`)
})

// ── [5] Връщане без нов срок ────────────────────────────────────────────────

check('[5] връщане извън собствения ход и в собствения ход преди срока: без нов срок; следващият ход — нормално време; в раздаване и пауза', () => {
  for (const turnSeconds of [5, 15, 30] as const) {
    // Извън собствения ход (4 играчи).
    const table = new Table(4, 200 + turnSeconds, { turnSeconds })
    table.dealDone()
    const mover = table.state.round.currentPlayerId!
    table.timeout()
    if (!table.until((state) => state.phase === 'round-active' && state.timing!.kind === 'turn' && state.round.currentPlayerId !== mover)) throw new Error('no other turn')
    const before = table.state
    const events = table.resume(mover, 7)
    eq(events, [{ type: 'control-changed', playerId: mover, control: 'human', reason: 'resume' }])
    eq([table.state.control[mover], table.state.controlEpoch[mover], table.state.statuses[mover]], ['human', 2, 'active'])
    eq(table.state.timing, before.timing, 'the current turn of somebody else keeps its deadline')
    eq(canon(table.state.round), canon(before.round), 'the round is untouched')
    if (!table.until((state) => onTurn(state, mover))) throw new Error('mover not on turn')
    eq(deadlineOf(table.state) - startOf(table.state), turnSeconds * 1000, 'the next own turn has the normal time')
    eq(getDominoNextDueAction(table.state)!.playerId, mover, 'a human turn with a timeout')
    eq(getDominoBotTurn(table.state), null, 'not played by the bot any more')
    accepted(client(table.state, gameCommand(table.state, makeRng(1)), deadlineOf(table.state) - 1), 'a human move in the last millisecond')
    // В собствения ход преди срока: същите startedAt / deadlineAt.
    const { table: own, mover: who } = replacedOnTurn(2, 210 + turnSeconds, { turnSeconds })
    const timing = own.state.timing
    const ownBefore = own.state
    own.resume(who, 100)
    eq(own.state.timing, { ...(timing as object), botActionAt: null } as typeof timing, 'resume keeps the deadline: no new time (Stage 3G: the bot action is cancelled)')
    eq(own.state.control[who], 'human')
    eq(rejected(client(own.state, gameCommand(own.state, makeRng(2)), deadlineOf(own.state))).reason, 'turn-expired', 'exactly at the old deadline the turn is over')
    accepted(client(own.state, gameCommand(own.state, makeRng(2)), deadlineOf(own.state) - 1), 'in time')
    const retaken = accepted(system(own.state, timeoutOf(own.state), deadlineOf(own.state)))
    eq([retaken.state.control[who], retaken.state.controlEpoch[who]], ['bot', 3], 'a new expiry is a new takeover')
    // Ботът вече е действал (теглене) в същия ход, после връщане: същият срок, човекът продължава.
    if (computeDominoTurnOptions(ownBefore.round).kind === 'draw') {
      const drawn = accepted(botApply(ownBefore, trusted(ownBefore, makeRng(3)), Math.max(ownBefore.updatedAt + 1500, botAt(ownBefore))))
      if (drawn.state.round.turnSeq === ownBefore.round.turnSeq) {
        const back = accepted(client(drawn.state, resumeOf(drawn.state, who), drawn.state.updatedAt + 1, who))
        eq(back.state.timing, { ...(ownBefore.timing as object), botActionAt: null } as typeof ownBefore.timing, 'a partial bot turn and a resume keep the deadline')
      }
    }
  }
  // В раздаването и в паузата: управлението се сменя, сроковете — не.
  const table = new Table(2, 230)
  table.dealDone()
  const mover = table.state.round.currentPlayerId!
  table.timeout()
  table.until((state) => state.phase === 'round-pause')
  const pause = table.state
  table.resume(mover, 3)
  eq([table.state.timing, table.state.control[mover]], [pause.timing, 'human'], 'resume in the pause keeps the pause')
  const dealing = new Table(4, 231)
  dealing.dealDone()
  const first = dealing.state.round.currentPlayerId!
  dealing.timeout()
  dealing.until((state) => state.phase === 'round-active' && state.timing!.kind === 'deal')
  if (dealing.state.timing!.kind === 'deal' && dealing.state.control[first] === 'bot') {
    const deal = dealing.state.timing
    dealing.resume(first, 1)
    eq(dealing.state.timing, deal, 'resume during the deal keeps the deal')
  }
})

// ── [6] Закъсняло връщане ───────────────────────────────────────────────────

check('[6] връщане при вече изтекъл срок (закъснял runtime): без закъснял човешки ход и без нов срок; ботът довършва хода; човекът управлява следващия', () => {
  // Етап 3Г: закъснялото връщане е ОТЛОЖЕНО — управлението остава у бота до довършването на хода, заявката е записана,
  // действието на бота е дължимо веднага (без нов срок и без 1–2 s), после човекът поема (ако мачът продължава).
  let cases = 0
  for (let seed = 1; seed <= 24; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const { table, mover } = replacedOnTurn(n, 300 + seed, { turnSeconds: DOMINO_TURN_SECONDS_OPTIONS[seed % 5]! })
    const state = table.state
    const deadline = deadlineOf(state)
    // Точно в срока — вече е късно; в последната милисекунда — навреме (виж [5]).
    const lateBy = seed % 3 === 0 ? 0 : 1 + seed * 137
    const resumed = accepted(client(state, resumeOf(state, mover), deadline + lateBy, mover))
    eq(resumed.events, [{ type: 'resume-deferred', playerId: mover, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq }])
    const pending = resumed.state
    valid(pending, 'late resume')
    const timing = pending.timing!
    eq(timing, { ...(state.timing as object), resumeRequestedAt: deadline + lateBy } as typeof timing, 'no new deadline: only the request is recorded')
    eq([pending.control[mover], pending.controlEpoch[mover]], ['bot', 1], 'the bot keeps the control until the turn is finished')
    eq(getDominoBotTurn(pending)!.playerId, mover, 'the bot still plays the seat')
    eq(rejected(client(pending, resumeOf(pending, mover), deadline + lateBy + 1, mover)).reason, 'resume-pending', 'a repeated request has no effect')
    for (const at of [deadline + lateBy, deadline + lateBy + 1, deadline + lateBy + 60_000]) eq(rejected(client(pending, gameCommand(pending, makeRng(seed)), at)).reason, 'bot-controlled', 'no late human move')
    const due = getDominoNextDueAction(pending)!
    eq([due.kind, due.dueAt, due.playerId], ['bot-act', botAt(state), mover], 'the completion by the bot is due at once (its deadline has passed)')
    ok(due.dueAt < deadline, 'the bot deadline of a replaced seat is before the human deadline')
    eq(createDominoMatchView(pending, mover).round.own!.actions, { moves: [], draw: null }, 'no actions in the view of an expired turn')
    eq(createDominoMatchView(pending, mover).timing, { kind: 'bot-turn', roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: mover, startedAt: startOf(state), resumeBefore: deadline, resumePending: true }, 'the player knows that the resume is deferred')
    const done = accepted(system(pending, due.command, deadline + lateBy))
    valid(done.state, 'completion')
    ok(!done.events.some((event) => event.type === 'turn-expired' || (event.type === 'control-changed' && event.control === 'bot')), 'no new takeover')
    if (done.state.phase === 'finished') {
      eq([done.state.control[mover], done.state.controlEpoch[mover]], ['bot', 1], 'the control at finalization is kept')
    } else {
      eq(done.events.filter((event) => event.type === 'control-changed'), [{ type: 'control-changed', playerId: mover, control: 'human', reason: 'resume' }], 'the human gets the control after the turn')
      eq([done.state.control[mover], done.state.controlEpoch[mover]], ['human', 2], 'the human controls the next turn')
    }
    eq(moverActions(done.events, mover, state.round.turnSeq), oracleFallback(state.round, mover), 'the bot finished the expired turn')
    eq(rejected(system(done.state, due.command, deadline + lateBy + 5)).reason, done.state.phase === 'round-active' ? 'stale-command' : done.state.phase === 'round-pause' ? 'round-pause' : 'match-finished', 'a repeated completion')
    // Следващият собствен ход: човешки, с нормално време.
    table.state = done.state
    if (table.until((s) => onTurn(s, mover), 2000)) {
      eq(table.state.control[mover], 'human')
      eq(deadlineOf(table.state) - startOf(table.state), table.state.config.turnSeconds * 1000, 'the normal time on the next turn')
      eq(getDominoNextDueAction(table.state)!.kind, 'turn-timeout')
      cases += 1
    }
    // Връщане в последната милисекунда преди срока: навреме — веднага човешко управление, без заявка.
    const inTime = accepted(client(state, resumeOf(state, mover), deadline - 1, mover)).state
    eq([(inTime.timing as { resumeRequestedAt: number | null }).resumeRequestedAt, inTime.control[mover]], [null, 'human'], 'one millisecond before the deadline is in time')
    // Отложено връщане, после напускане: заявката се отменя, мястото се довършва от бота по същия срок и остава под бот.
    const left = accepted(client(pending, leaveOf(pending, mover), deadline + lateBy + 2, mover)).state
    valid(left, 'leave after a late resume')
    eq([left.statuses[mover] === 'leaving' || left.phase === 'finished', left.control[mover], left.controlEpoch[mover]], [true, 'bot', 1])
    if (left.phase === 'round-active') {
      eq(getDominoBotTurn(left)!.playerId, mover)
      eq((left.timing as { resumeRequestedAt: number | null }).resumeRequestedAt, null, 'the departure cancels the request')
      const afterLeave = accepted(system(left, due.command, deadline + lateBy + 3)).state
      eq(afterLeave.control[mover], 'bot', 'no human control after the departure')
    }
  }
  ok(cases >= 10, `${cases} next own turns after a late resume`)
})

// ── [7] Повторено и неправилно връщане ──────────────────────────────────────

check('[7] повторено и неправилно връщане: без ефект; напуснал или елиминиран няма право; подател, мач, поколение, форма', () => {
  const { table, mover } = replacedOnTurn(4, 400)
  const state = table.state
  const other = state.playerOrder.find((id) => id !== mover)!
  const before = canon(state)
  const at = state.updatedAt + 5
  const expectReason = (command: unknown, reason: string, actorId: string, message: string): void => {
    eq(rejected(client(state, command, at, actorId)).reason, reason, message)
    eq(canon(state), before, `${message}: nothing changed`)
  }
  expectReason(resumeOf(state, mover, { controlEpoch: 0 }), 'stale-command', mover, 'an earlier generation')
  expectReason(resumeOf(state, mover, { controlEpoch: 2 }), 'future-command', mover, 'a later generation')
  expectReason(resumeOf(state, mover, { matchId: 'other' }), 'wrong-match', mover, 'another match')
  expectReason(resumeOf(state, mover), 'actor-mismatch', other, 'somebody else cannot bring the player back')
  expectReason(resumeOf(state, other), 'human-controlled', other, 'a player under human control')
  expectReason({ type: 'resume', matchId: state.matchId, playerId: 'zed', controlEpoch: 0 }, 'unknown-player', 'zed', 'an unknown player')
  expectReason({ type: 'resume', matchId: state.matchId, playerId: '__proto__', controlEpoch: 0 }, 'unknown-player', '__proto__', 'a prototype name')
  for (const bad of [
    { type: 'resume', matchId: state.matchId, playerId: mover },
    { ...resumeOf(state, mover), control: 'human' },
    { ...resumeOf(state, mover), turnSeq: state.round.turnSeq },
    { ...resumeOf(state, mover), deadlineAt: 0 },
    resumeOf(state, mover, { controlEpoch: -1 }), resumeOf(state, mover, { controlEpoch: 1.5 }), resumeOf(state, mover, { controlEpoch: '1' }), resumeOf(state, mover, { controlEpoch: null }),
    resumeOf(state, mover, { controlEpoch: 2 ** 53 }), resumeOf(state, mover, { playerId: '' }), resumeOf(state, mover, { matchId: '' }),
    Object.create({ ...resumeOf(state, mover) }),
  ]) expectReason(bad, 'malformed-command', mover, `malformed ${canon(bad).slice(0, 60)}`)
  // Връщането е само клиентска команда.
  eq(rejected(system(state, resumeOf(state, mover), at)).reason, 'malformed-command', 'not through the system entry')
  // Прието; повторено — без ефект.
  const back = accepted(client(state, resumeOf(state, mover), at, mover)).state
  eq(rejected(client(back, resumeOf(state, mover), at + 1, mover)).reason, 'stale-command', 'the same resume again')
  eq(rejected(client(back, resumeOf(back, mover), at + 1, mover)).reason, 'human-controlled', 'a resume under human control')
  // Напуснал и елиминиран: без право на връщане.
  const left = accepted(client(state, leaveOf(state, mover), at, mover)).state
  eq(rejected(client(left, resumeOf(left, mover), at + 1, mover)).reason, 'player-left', 'a leaver cannot resume')
  eq(rejected(client(left, resumeOf(left, mover, { controlEpoch: 0 }), at + 1, mover)).reason, 'player-left')
  const pauseTable = new Table(4, 401)
  pauseTable.until((s) => s.phase === 'round-pause')
  pauseTable.leave('cid')
  eq(rejected(client(pauseTable.state, resumeOf(pauseTable.state, 'cid'), pauseTable.now + 1, 'cid')).reason, 'player-left', 'an eliminated player cannot resume')
  // След края на мача.
  const two = replacedOnTurn(2, 402)
  const winner = two.mover
  const loser = two.table.state.playerOrder.find((id) => id !== winner)!
  two.table.leave(loser)
  eq(two.table.state.result, { winnerId: winner, reason: 'last-remaining' })
  eq(rejected(client(two.table.state, resumeOf(two.table.state, winner), two.table.now + 1, winner)).reason, 'match-finished', 'the control is frozen after the end')
})

// ── [8] Без лимит ───────────────────────────────────────────────────────────

check('[8] многократни замествания и връщания: без лимит, без елиминиране, без брояч на отсъствие', () => {
  const table = new Table(2, 500, { turnSeconds: 5 })
  table.dealDone()
  const ann = 'ann'
  let takeovers = 0
  let resumes = 0
  for (let guard = 0; guard < 20_000 && takeovers < 60; guard += 1) {
    const state = table.state
    if (state.phase === 'round-pause') { if (state.control[ann] === 'bot') { table.resume(ann); resumes += 1 } else table.nextRound(); continue }
    if (state.timing!.kind === 'deal') { table.dealDone(); continue }
    if (state.round.currentPlayerId === ann) {
      if (state.control[ann] === 'human') { table.timeout(); takeovers += 1 } else { table.resume(ann); resumes += 1 }
      continue
    }
    table.play(2)
  }
  eq(takeovers, 60, '60 takeovers')
  ok(resumes >= 59, `${resumes} resumes`)
  eq(table.state.statuses[ann], 'active', 'never eliminated for being absent')
  eq(table.state.controlEpoch[ann], takeovers + resumes, 'one generation per change')
  eq(table.state.phase !== 'finished' || table.state.result!.reason === 'target', true)
  ok(!JSON.stringify(table.state).includes('absence') && !JSON.stringify(table.state).includes('budget'), 'no absence budget or counter')
})

// ── [9] Каналите ───────────────────────────────────────────────────────────

check('[9] човешка команда под бот и бот команда под човек; управлението не се сменя с поле в клиентска команда; разделени канали', () => {
  const { table, mover } = replacedOnTurn(4, 600)
  const state = table.state
  const at = state.updatedAt + 3
  const move = gameCommand(state, makeRng(1))
  eq(rejected(client(state, move, at)).reason, 'bot-controlled', 'a human move under the bot')
  // Извън собствения ход също.
  const other = state.playerOrder.find((id) => id !== mover)!
  const otherMove = { ...move, playerId: other }
  eq(rejected(client(state, otherMove, at, other)).reason, 'not-your-turn', 'a human seat out of turn')
  // Полета, които опитват да сменят управлението, са неправилна форма.
  for (const extra of [{ control: 'human' }, { controlEpoch: 1 }, { bot: true }, { trusted: true }, { resume: true }]) eq(rejected(client(state, { ...move, ...extra }, at)).reason, 'malformed-command', `a game command with ${Object.keys(extra)[0]!}`)
  for (const extra of [{ control: 'bot' }, { controlEpoch: 0 }]) eq(rejected(client(state, { ...leaveOf(state, mover), ...extra }, at, mover)).reason, 'malformed-command', `leave with ${Object.keys(extra)[0]!}`)
  // Доверената команда, пусната през клиентския вход, не носи привилегия.
  const command = trusted(state, makeRng(2))
  eq(rejected(client(state, command, at, mover)).reason, 'bot-controlled', 'a trusted object through the client entry')
  eq(rejected(system(state, command, at)).reason, 'malformed-command', 'a trusted object through the system entry')
  // Системните команди не минават през клиента и през бота.
  eq(rejected(client(state, timeoutOf(state), deadlineOf(state), mover)).reason, 'malformed-command')
  eq(rejected(botApply(state, timeoutOf(state), deadlineOf(state))).reason, 'untrusted-command')
  eq(rejected(botApply(state, resumeOf(state, mover), at)).reason, 'untrusted-command', 'resume is not a bot command')
  // Бот команда под човек: създадена докато мястото е под бот; след връщане — отказана.
  const back = accepted(client(state, resumeOf(state, mover), at, mover)).state
  eq(rejected(botApply(back, command, at + 1)).reason, 'not-bot-seat', 'a trusted command under human control')
  throwsEngine(() => createDominoTrustedBotCommand(back, decisionOf(gameCommand(back, makeRng(3)))), 'invalid-input', 'no trusted command for a human seat')
  // Човекът играе нормално след връщането; ботът на напуснал — също.
  accepted(client(back, gameCommand(back, makeRng(4)), at + 2), 'the human plays again')
  ok(getDominoBotTurn(state) !== null && getDominoBotTurn(state)!.playerId === mover, 'the bot channel plays a temporarily replaced seat')
  // Етап 3Г: доверената команда спазва срока на бота.
  if (at < botAt(state)) eq(rejected(botApply(state, command, at)).reason, 'too-early', 'the trusted command before the bot deadline')
  accepted(botApply(state, command, Math.max(at, botAt(state))), 'the trusted command of the replaced seat')
})

// ── [10] Остарели команди ──────────────────────────────────────────────────

check('[10] остарели и повторени timeout и бот команди (поколение, ход, рунд, мач)', () => {
  // Остарял timeout след смяна на управлението (напускане на човек на ход).
  const table = new Table(4, 700)
  table.dealDone()
  const state = table.state
  const mover = state.round.currentPlayerId!
  const scheduled = timeoutOf(state)
  const left = accepted(client(state, leaveOf(state, mover), state.updatedAt + 1, mover)).state
  eq(rejected(system(left, scheduled, deadlineOf(state))).reason, 'stale-command', 'a timeout scheduled before a change of control')
  eq(rejected(system(left, timeoutOf(left), deadlineOf(state))).reason, 'not-human-turn', 'and none for the leaver')
  // Поколения: по-старо и по-ново; друг мач; друг ход; друг рунд.
  const four = new Table(4, 701)
  four.dealDone()
  const first = four.state.round.currentPlayerId!
  four.timeout()
  four.until((s) => s.phase === 'round-active' && s.timing!.kind === 'turn' && s.round.currentPlayerId !== first)
  four.resume(first)
  four.until((s) => onTurn(s, first))
  const own = four.state
  eq(own.controlEpoch[first], 2)
  eq(rejected(system(own, timeoutOf(own, { controlEpoch: 0 }), deadlineOf(own))).reason, 'stale-command', 'an earlier generation')
  eq(rejected(system(own, timeoutOf(own, { controlEpoch: 1 }), deadlineOf(own))).reason, 'stale-command')
  eq(rejected(system(own, timeoutOf(own, { controlEpoch: 3 }), deadlineOf(own))).reason, 'future-command', 'a later generation')
  eq(rejected(system(own, timeoutOf(own, { matchId: 'other' }), deadlineOf(own))).reason, 'wrong-match')
  eq(rejected(system(own, timeoutOf(own, { turnSeq: own.round.turnSeq - 1 }), deadlineOf(own))).reason, 'stale-command', 'an earlier turn')
  eq(rejected(system(own, timeoutOf(own, { turnSeq: own.round.turnSeq + 1 }), deadlineOf(own))).reason, 'future-command')
  for (const bad of [{ controlEpoch: -1 }, { controlEpoch: 1.5 }, { controlEpoch: '2' }, { controlEpoch: null }, { controlEpoch: undefined }]) {
    const command = timeoutOf(own, bad)
    if (bad.controlEpoch === undefined) delete command.controlEpoch
    eq(rejected(system(own, command, deadlineOf(own))).reason, 'malformed-command', `timeout with controlEpoch ${String(bad.controlEpoch)}`)
  }
  const taken = accepted(system(own, timeoutOf(own), deadlineOf(own))).state
  eq(rejected(system(taken, timeoutOf(own), deadlineOf(own) + 1)).reason, taken.phase === 'round-active' ? 'stale-command' : taken.phase === 'round-pause' ? 'round-pause' : 'match-finished', 'a repeated timeout')
  // Друг рунд.
  const rounds = new Table(2, 702)
  rounds.until((s) => s.phase === 'round-active' && s.round.roundNo === 2 && s.timing!.kind === 'turn')
  eq(rejected(system(rounds.state, timeoutOf(rounds.state, { roundNo: 1 }), deadlineOf(rounds.state))).reason, 'stale-command', 'a timeout of the previous round')
  // Бот команда: повторена; от предишно поколение на същия ход и стъпка; от по-късно поколение; след напускане на заместен (без смяна).
  const { table: replaced, mover: seat } = replacedOnTurn(4, 703)
  const s1 = replaced.state
  const command1 = trusted(s1, makeRng(1))
  const onceAt = Math.max(s1.updatedAt + 1500, botAt(s1))
  const once = accepted(botApply(s1, command1, onceAt)).state
  const repeated = rejected(botApply(once, command1, onceAt + 100)).reason
  ok(once.phase === 'round-active' ? ['duplicate-command', 'stale-command'].includes(repeated) : repeated === (once.phase === 'round-pause' ? 'round-pause' : 'match-finished'), `a repeated bot command (${repeated})`)
  const s2 = accepted(client(s1, resumeOf(s1, seat), s1.updatedAt + 10, seat)).state
  const s3 = accepted(client(s2, leaveOf(s2, seat), s1.updatedAt + 20, seat)).state
  eq([s3.control[seat], s3.controlEpoch[seat], s3.round.turnSeq, s3.round.step], ['bot', 3, s1.round.turnSeq, s1.round.step], 'the same seat, turn and step under the bot again')
  eq(rejected(botApply(s3, command1, s1.updatedAt + 30)).reason, 'stale-command', 'a bot command of an earlier control of the seat')
  const command3 = trusted(s3, makeRng(1))
  eq(rejected(botApply(s1, command3, s1.updatedAt + 30)).reason, 'future-command', 'a bot command of a later control')
  // Етап 3Г: човек, напуснал в собствения ход — ботът е насрочен 1000–2000 ms от напускането.
  eq(botAt(s3) - (s1.updatedAt + 20) >= 1000 && botAt(s3) - (s1.updatedAt + 20) <= 2000, true, 'the bot of a leaver is delayed from the departure')
  eq(rejected(botApply(s3, command3, s1.updatedAt + 30)).reason, 'too-early', 'the current command before the bot deadline')
  accepted(botApply(s3, command3, botAt(s3)), 'the current command')
  // Напускане на временно заместен: управлението не се сменя и чакащото действие на бота остава валидно (без повторение).
  const leftReplaced = accepted(client(s1, leaveOf(s1, seat), s1.updatedAt + 10, seat)).state
  eq([leftReplaced.statuses[seat], leftReplaced.control[seat], leftReplaced.controlEpoch[seat]], ['leaving', 'bot', 1])
  eq(botAt(leftReplaced), botAt(s1), 'the departure of a replaced seat keeps the bot deadline')
  const applied = accepted(botApply(leftReplaced, command1, onceAt)).state
  eq(canon(applied.round), canon(once.round), 'the pending action is applied once, exactly as before the departure')
  // Друг мач с еднакво състояние.
  const twin = replacedOnTurn(4, 703, { matchId: 'twin' })
  eq(rejected(botApply(twin.table.state, command1, s1.updatedAt + 1500)).reason, 'wrong-match', 'a bot command of another match')
  eq(rejected(system(twin.table.state, timeoutOf(s1), s1.updatedAt + 99_999)).reason, 'wrong-match')
})

// ── [11] Напускане на временно заместен ────────────────────────────────────

check('[11] напускане на временно заместен: без рестарт на хода, без ново раздаване, без повторно действие на бота; последен останал', () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const { table, mover } = replacedOnTurn(4, 800 + seed)
    const state = table.state
    const counter = countingRandom(seed)
    const result = accepted(client(state, leaveOf(state, mover), state.updatedAt + 5, mover))
    eq(counter.calls(), 0)
    eq(result.events, [{ type: 'player-left', playerId: mover, status: 'leaving', nextStarterId: null }], 'no bot action because of the status change')
    eq(result.state.timing, state.timing, 'the turn is not restarted')
    eq(canon(result.state.round), canon(state.round), 'no new deal')
    eq([result.state.control[mover], result.state.controlEpoch[mover]], ['bot', 1], 'the control does not change')
    eq(createDominoMatchView(result.state, mover).players.find((player) => player.playerId === mover)!.canResume, false)
    eq(createDominoMatchView(result.state, mover).round.own, null, 'the leaver sees as a spectator')
  }
  // В паузата: веднага елиминиран; без връщане.
  const pause = new Table(4, 820)
  pause.dealDone()
  const first = pause.state.round.currentPlayerId!
  pause.timeout()
  pause.until((s) => s.phase === 'round-pause')
  pause.leave(first)
  eq([pause.state.statuses[first], pause.state.control[first]], ['eliminated', 'bot'])
  // Последен останал: временно заместеният е допустим победител; управлението му замръзва.
  const two = replacedOnTurn(2, 821)
  const other = two.table.state.playerOrder.find((id) => id !== two.mover)!
  two.table.leave(other)
  eq([two.table.state.phase, two.table.state.result], ['finished', { winnerId: two.mover, reason: 'last-remaining' }])
  eq(two.table.state.control[two.mover], 'bot', 'the control at the end is kept')
  // Заместеният напуска, остава един: другият печели.
  const three = replacedOnTurn(2, 822)
  three.table.leave(three.mover)
  eq(three.table.state.result!.winnerId, three.table.state.playerOrder.find((id) => id !== three.mover))
})

// ── [12] Конкуренция ────────────────────────────────────────────────────────

check('[12] конкуренция — и двата реда: напускане / timeout, връщане / бот, човешки ход / timeout, връщане / напускане, връщане / timeout', () => {
  let pairs = 0
  for (let seed = 1; seed <= 12; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    // (а) напускане срещу timeout на човешки ход в срока.
    const a = new Table(n, 900 + seed)
    a.dealDone()
    if (seed > 6) a.until((s) => s.round.chain.ends !== null && s.phase === 'round-active' && s.timing!.kind === 'turn')
    const s = a.state
    const mover = s.round.currentPlayerId!
    const d = deadlineOf(s)
    const leaveFirst = accepted(client(s, leaveOf(s, mover), d, mover)).state
    eq(rejected(system(leaveFirst, timeoutOf(s), d)).reason, leaveFirst.phase === 'finished' ? 'match-finished' : 'stale-command', '(a) leave → timeout')
    const timeoutFirst = accepted(system(s, timeoutOf(s), d)).state
    const leaveAfter = client(timeoutFirst, leaveOf(timeoutFirst, mover), d, mover)
    if (timeoutFirst.phase === 'finished') eq(rejected(leaveAfter).reason, 'match-finished')
    else {
      const after = accepted(leaveAfter).state
      valid(after, '(a) timeout → leave')
      eq(after.controlEpoch[mover], 1, 'the departure of a replaced seat keeps the generation')
      ok(after.statuses[mover] !== 'active', 'left')
    }
    pairs += 1
    // (в) човешки ход срещу timeout: преди срока ходът печели; на срока — timeout.
    const move = gameCommand(s, makeRng(seed))
    const moveFirst = accepted(client(s, move, d - 1)).state
    const t1 = system(moveFirst, timeoutOf(s), d)
    if (moveFirst.phase === 'round-active' && moveFirst.round.turnSeq === s.round.turnSeq) {
      // Теглене не дава ново време: същият ход изтича в същия срок и ботът го довършва от текущата стъпка.
      const mid = accepted(t1).state
      valid(mid, '(c) draw → timeout')
      eq(mid.control[mover], 'bot')
    } else eq(rejected(t1).reason, moveFirst.phase === 'round-active' ? 'stale-command' : moveFirst.phase === 'round-pause' ? 'round-pause' : 'match-finished', '(c) move → timeout')
    eq(rejected(client(s, move, d)).reason, 'turn-expired', '(c) at the deadline the move is late whatever the order')
    const t2 = rejected(client(timeoutFirst, move, d)).reason
    ok(['bot-controlled', 'round-pause', 'match-finished'].includes(t2), `(c) timeout → move: ${t2}`)
    pairs += 1
  }
  for (let seed = 1; seed <= 12; seed += 1) {
    const { table, mover } = replacedOnTurn(seed % 2 === 0 ? 4 : 2, 950 + seed)
    const s = table.state
    // Етап 3Г: в момента на действието на бота (срокът му е преди човешкия срок).
    const at = Math.max(s.updatedAt + 1000, botAt(s))
    const command = trusted(s, makeRng(seed))
    const botAct = getDominoNextDueAction(s)!.command
    // (б) връщане срещу действие на бота: преди него — действието е остаряло (поколение); след него — връщане върху новото състояние.
    const resumeFirst = accepted(client(s, resumeOf(s, mover), at, mover)).state
    eq(rejected(botApply(resumeFirst, command, at)).reason, 'not-bot-seat', '(b) resume → bot')
    eq(rejected(system(resumeFirst, botAct, at)).reason, 'stale-command', '(b) resume → bot-act: the scheduled bot action is stale')
    const botFirst = accepted(botApply(s, command, at)).state
    const resumeAfter = client(botFirst, resumeOf(botFirst, mover), at, mover)
    if (botFirst.phase === 'finished') eq(rejected(resumeAfter).reason, 'match-finished')
    else { const back = accepted(resumeAfter).state; valid(back, '(b) bot → resume'); eq(back.control[mover], 'human') }
    pairs += 1
    // (г) връщане срещу напускане.
    const r1 = accepted(client(s, resumeOf(s, mover), at, mover)).state
    const r1Leave = accepted(client(r1, leaveOf(r1, mover), at, mover)).state
    valid(r1Leave, '(d) resume → leave')
    eq([r1Leave.control[mover], r1Leave.controlEpoch[mover]], ['bot', 3])
    const l1 = accepted(client(s, leaveOf(s, mover), at, mover)).state
    eq(rejected(client(l1, resumeOf(s, mover), at, mover)).reason, l1.phase === 'finished' ? 'match-finished' : 'player-left', '(d) leave → resume')
    pairs += 1
    // (д) връщане срещу действие на бота след човешкия срок (закъснял runtime; Етап 3Г — отложено връщане).
    const d = deadlineOf(s)
    const lateResume = accepted(client(s, resumeOf(s, mover), d + 50, mover)).state
    eq(rejected(system(s, timeoutOf(s), d + 50)).reason, 'not-human-turn', '(e) no timeout for a seat under the bot')
    const completion = accepted(system(lateResume, botAct, d + 50)).state
    eq(completion.control[mover], completion.phase === 'finished' ? 'bot' : 'human', '(e) resume → bot-act: the bot finishes, then the human controls the seat')
    const actFirst = accepted(system(s, botAct, d + 50)).state
    const thenResume = client(actFirst, resumeOf(actFirst, mover), d + 50, mover)
    if (actFirst.phase === 'finished') {
      eq(rejected(thenResume).reason, 'match-finished')
      eq(canon(actFirst), canon(completion), '(e) both orders reach the same state')
    } else eq(canon(accepted(thenResume).state), canon(completion), '(e) both orders reach the same state')
    pairs += 1
  }
  ok(pairs >= 60, `${pairs} concurrent pairs in both orders`)
})

// ── [13] Победа на временно заместен ───────────────────────────────────────

check('[13] победа на временно заместен: рунд (точките се начисляват), мач по цел (управлението замръзва), последен останал', () => {
  let roundWins = 0
  let matchWins = 0
  for (let seed = 1; seed <= 120 && (roundWins < 5 || matchWins < 3); seed += 1) {
    const table = new Table(2, 1000 + seed, { targetScore: 20 })
    table.dealDone()
    const ann = table.state.round.currentPlayerId!
    table.timeout()
    // Мястото остава под бот; довереният канал играе ходовете му до края на мача.
    for (let guard = 0; guard < 4000 && table.state.phase !== 'finished'; guard += 1) {
      const before = table.state
      if (before.phase === 'round-pause') { table.nextRound(); continue }
      if (before.timing!.kind === 'deal') { table.dealDone(); continue }
      const events = table.play(4)
      const scored = events.find((event) => event.type === 'round-scored')
      if (scored !== undefined && scored.type === 'round-scored' && scored.summary.result.kind === 'winner' && scored.summary.result.winnerId === ann) {
        eq(scored.award, { playerId: ann, points: scored.summary.result.awardedPoints, reason: 'winner' }, 'a round won by the bot of an active player is credited')
        eq(table.state.scores[ann], before.scores[ann]! + scored.summary.result.awardedPoints)
        roundWins += 1
      }
    }
    if (table.state.result !== null && table.state.result.winnerId === ann && table.state.result.reason === 'target') {
      eq(table.state.control[ann], 'bot', 'the control at the end is kept (winnerControlledByBot is Stage 3E)')
      eq(createDominoMatchView(table.state, ann).players.find((player) => player.playerId === ann)!.canResume, false)
      eq(rejected(client(table.state, resumeOf(table.state, ann), table.now + 1, ann)).reason, 'match-finished')
      eq(table.state.statuses[ann], 'active')
      matchWins += 1
    }
  }
  ok(roundWins >= 5 && matchWins >= 3, `${roundWins} rounds and ${matchWins} matches won under the bot`)
})

// ── [14] Между рундовете ───────────────────────────────────────────────────

check('[14] управлението се запазва между рундовете; връщане в паузата', () => {
  for (let seed = 1; seed <= 8; seed += 1) {
    const table = new Table(4, 1100 + seed)
    table.dealDone()
    const first = table.state.round.currentPlayerId!
    table.timeout()
    table.until((s) => s.phase === 'round-pause')
    const control = canon([table.state.control, table.state.controlEpoch])
    table.nextRound()
    eq(canon([table.state.control, table.state.controlEpoch]), control, 'the control survives the new deal')
    table.dealDone()
    if (table.until((s) => onTurn(s, first), 400)) {
      eq(getDominoBotTurn(table.state)!.playerId, first, 'the bot plays the seat in the next round')
      eq(getDominoNextDueAction(table.state)!.kind, 'bot-act', 'without a human timeout: only the bot action (Stage 3G)')
    }
    // Връщане в паузата → следващият рунд с човека.
    const again = new Table(2, 1120 + seed)
    again.dealDone()
    const p = again.state.round.currentPlayerId!
    again.timeout()
    again.until((s) => s.phase === 'round-pause')
    again.resume(p)
    again.nextRound()
    again.dealDone()
    eq(again.state.control[p], 'human')
    if (again.until((s) => onTurn(s, p), 400)) eq(getDominoNextDueAction(again.state)!.playerId, p, 'a human turn again')
  }
})

// ── [15] JSON и повредени състояния ────────────────────────────────────────

function* mutations(state: Obj, roots: readonly string[]): Generator<{ path: string; mutated: Obj }> {
  const paths: Array<Array<string | number>> = []
  const walk = (value: unknown, path: Array<string | number>): void => {
    paths.push(path)
    if (Array.isArray(value)) value.forEach((inner, index) => walk(inner, [...path, index]))
    else if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) walk((value as Obj)[key], [...path, key])
  }
  walk(state, [])
  const get = (root: unknown, path: Array<string | number>): unknown => path.reduce<unknown>((cursor, key) => (cursor as Obj)[key as string], root)
  for (const path of paths) {
    if (path.length === 0 || !roots.includes(path[0] as string)) continue
    const parentPath = path.slice(0, -1)
    const key = path[path.length - 1]!
    const original = get(state, path)
    const variants: unknown[] = []
    if (typeof original === 'number') variants.push(original + 1, original - 1, original + 2, original - 2, 0, -1, 2 ** 53, original + 0.5, String(original), null)
    else if (typeof original === 'string') variants.push('', 'human', 'bot', 'active', 'leaving', 'eliminated', 'turn', 'x', 5, null)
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

check('[15] JSON; повредени състояния: целеви повреди с точния код и матрица от единични промени', () => {
  const samples: Array<[string, DominoMatchState]> = []
  const base = new Table(4, 1200)
  base.dealDone()
  samples.push(['start', base.state])
  const first = base.state.round.currentPlayerId!
  base.timeout(); samples.push(['takeover', base.state])
  const replaced = replacedOnTurn(4, 1201)
  samples.push(['replaced-on-turn', replaced.table.state])
  const late = accepted(client(replaced.table.state, resumeOf(replaced.table.state, replaced.mover), deadlineOf(replaced.table.state) + 7, replaced.mover)).state
  samples.push(['late-resume', late])
  base.until((s) => s.phase === 'round-active' && s.timing!.kind === 'turn' && s.round.currentPlayerId !== first)
  base.resume(first); samples.push(['resumed', base.state])
  const left = accepted(client(replaced.table.state, leaveOf(replaced.table.state, replaced.mover), replaced.table.now + 1, replaced.mover)).state
  samples.push(['replaced-left', left])
  base.until((s) => s.phase === 'round-pause'); samples.push(['pause', base.state])
  base.leave('dan'); samples.push(['eliminated', base.state])
  const end = replacedOnTurn(2, 1202)
  end.table.leave(end.table.state.playerOrder.find((id) => id !== end.mover)!)
  samples.push(['finished', end.table.state])
  // JSON: точни стойности и същото продължаване.
  for (const [name, state] of samples) {
    const restored = json(state)
    eq(canon(restored), canon(state), `${name}: JSON`)
    eq(findDominoMatchViolations(restored), [], `${name}: valid after JSON`)
    const due = getDominoNextDueAction(state)
    if (due !== null) eq(canon(system(restored, due.command, Math.max(due.dueAt, state.updatedAt), { random: seeded(1) })), canon(system(state, due.command, Math.max(due.dueAt, state.updatedAt), { random: seeded(1) })), `${name}: the same continuation`)
    const bot = getDominoBotTurn(state)
    if (bot !== null) {
      const decision = chooseDominoFallbackBotDecision(bot.view)
      const botNow = Math.max(state.updatedAt + 1, botAt(state))
      eq(canon(botApply(restored, createDominoTrustedBotCommand(restored, decision), botNow)), canon(botApply(state, createDominoTrustedBotCommand(state, decision), botNow)), `${name}: the same bot continuation`)
    }
  }
  // Целеви повреди.
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => { const copy = json(state) as Loose; edit(copy); return copy }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }
  const start = samples[0]![1]
  const takeover = samples[1]![1]
  const rep = samples[2]![1]
  const mover = replaced.mover
  expectCode(mutate(start, (s) => { s.control.ann = 'robot' }), 'match-players', 'an unknown control')
  expectCode(mutate(start, (s) => { delete s.control.ann }), 'match-players', 'a missing control')
  expectCode(mutate(start, (s) => { s.control.zed = 'human' }), 'match-players', 'an extra control')
  expectCode(mutate(start, (s) => { delete s.control }), 'match-structure', 'no control field')
  expectCode(mutate(start, (s) => { delete s.controlEpoch }), 'match-structure', 'no controlEpoch field')
  for (const bad of [-1, 1.5, '0', null, 2 ** 53]) expectCode(mutate(start, (s) => { s.controlEpoch.ann = bad }), 'match-players', `controlEpoch ${String(bad)}`)
  expectCode(mutate(start, (s) => { s.control.ann = 'bot' }), 'match-players', 'a bot without a change of control')
  expectCode(mutate(start, (s) => { s.controlEpoch.ann = 1 }), 'match-players', 'an odd generation under a human')
  expectCode(mutate(rep, (s) => { s.controlEpoch[mover] = 2 }), 'match-players', 'an even generation under the bot')
  expectCode(mutate(start, (s) => { s.statuses.ann = 'leaving' }), 'match-players', 'a leaver under human control')
  expectCode(mutate(samples[7]![1], (s) => { s.control.dan = 'human'; s.controlEpoch.dan = 2 }), 'match-players', 'an eliminated player under human control')
  expectCode(mutate(rep, (s) => { s.timing.botActionAt = null }), 'match-timing', 'a seat under the bot without a bot deadline')
  expectCode(mutate(samples[4]![1], (s) => { s.timing.botActionAt = s.timing.startedAt + 1500 }), 'match-timing', 'a bot deadline for a human seat')
  expectCode(mutate(samples[5]![1], (s) => { s.timing.resumeRequestedAt = s.updatedAt }), 'match-timing', 'a deferred resume of a leaver')
  expectCode(mutate(takeover, (s) => { s.control = [] }), 'match-players', 'control as an array')
  // Всички входове отказват повредено управление.
  const corrupt = mutate(rep, (s) => { s.controlEpoch[mover] = 2 }) as DominoMatchState
  throwsEngine(() => getDominoBotTurn(corrupt), 'invariant-violation', 'bot turn')
  throwsEngine(() => getDominoNextDueAction(corrupt), 'invariant-violation', 'due action')
  throwsEngine(() => createDominoMatchView(corrupt, mover), 'invariant-violation', 'view')
  throwsEngine(() => client(corrupt, resumeOf(rep, mover), rep.updatedAt + 1, mover), 'invariant-violation', 'client entry')
  throwsEngine(() => system(corrupt, timeoutOf(rep), rep.updatedAt + 1), 'invariant-violation', 'system entry')
  throwsEngine(() => botApply(corrupt, trusted(rep, makeRng(1)), rep.updatedAt + 1), 'invariant-violation', 'bot entry')
  // Матрица: управление, поколение, статуси и записът на изтичане.
  const onTurnStatus = (state: DominoMatchState): string | null => (state.phase === 'round-active' && state.round.currentPlayerId !== null ? state.statuses[state.round.currentPlayerId]! : null)
  const allowed: Array<{ name: string; test: (path: string, state: DominoMatchState, mutated: Obj) => boolean }> = [
    { name: 'controlEpoch.* със същата четност (броят на смените не се извежда)', test: (path) => /^controlEpoch\.[^.]+ -> \d+$/.test(path) },
    { name: 'statuses.* към друг съгласуван статус (кой е напуснал се пази само там)', test: (path) => /^statuses\.[^.]+ -> "(active|leaving|eliminated)"$/.test(path) },
    {
      name: 'timing.resumeRequestedAt — null или в [deadlineAt, updatedAt] при отложено връщане (заявката е факт, Етап 3Г)',
      test: (path, state, mutated) => {
        if (!/^timing\.resumeRequestedAt -> /.test(path) || state.timing === null || state.timing.kind !== 'turn' || state.timing.resumeRequestedAt === null) return false
        const value = ((mutated as Loose).timing as { resumeRequestedAt: unknown }).resumeRequestedAt
        return value === null || (typeof value === 'number' && value >= state.timing.deadlineAt && value <= state.updatedAt)
      },
    },
    {
      name: 'timing.botActionAt на напуснал в собствения ход — моментът на напускането е само в [startedAt, updatedAt] (Етап 3Г)',
      test: (path, state, mutated) => {
        if (!/^timing\.botActionAt -> /.test(path) || state.timing === null || state.timing.kind !== 'turn' || onTurnStatus(state) !== 'leaving') return false
        const value = ((mutated as Loose).timing as { botActionAt: unknown }).botActionAt
        return typeof value === 'number' && value >= state.timing.startedAt + 1000 && value <= state.updatedAt + 2000
      },
    },
  ]
  let total = 0
  let caught = 0
  const unexplained: string[] = []
  const used = new Set<string>()
  for (const [name, state] of samples) {
    eq(findDominoMatchViolations(state), [], `${name}: valid`)
    for (const { path, mutated } of mutations(json(state) as unknown as Obj, ['control', 'controlEpoch', 'statuses', 'timing'])) {
      total += 1
      if (findDominoMatchViolations(mutated).length > 0) { caught += 1; continue }
      const rule = allowed.find((entry) => entry.test(path, state, mutated))
      if (rule === undefined) unexplained.push(`${name}: ${path}`)
      else used.add(rule.name)
      if (/^controlEpoch\./.test(path)) {
        const id = path.split('.')[1]!.split(' ')[0]!
        const value = (mutated as Loose).controlEpoch[id] as number
        eq(value % 2, state.controlEpoch[id]! % 2, 'only the same parity passes')
      }
    }
  }
  if (unexplained.length > 0) throw new Error(`${unexplained.length} mutations passed: ${unexplained.slice(0, 12).join(' | ')}`)
  ok(caught / total > 0.8, `${caught} of ${total} caught`)
  console.log(`        мутации на управлението, поколението, статусите и времето: ${total}, хванати ${caught}; неизвеждаеми: ${[...used].join('; ')}`)
})

// ── [16] Защитени изгледи ──────────────────────────────────────────────────

check('[16] защитени изгледи и липса на течове: заместеният вижда ръката си без действия; наблюдатели и напуснали — еднакво; близнаци; проекция на събитията', () => {
  const { table, mover } = replacedOnTurn(4, 1300)
  const state = table.state
  const view = createDominoMatchView(state, mover)
  eq(view.round.own!.hand, state.round.hands[mover], 'the replaced player keeps access to the own hand')
  eq(view.round.own!.actions, { moves: [], draw: null }, 'no human actions while the bot plays')
  eq(view.players.find((player) => player.playerId === mover), { playerId: mover, status: 'active', control: 'bot', controlEpoch: 1, canResume: true, resumePending: false, score: state.scores[mover]! })
  ok(!JSON.stringify(view).includes('slotId'), 'no slot ids for the replaced player')
  for (const other of state.playerOrder.filter((id) => id !== mover)) {
    const otherView = createDominoMatchView(state, other)
    eq(otherView.round.own!.hand, state.round.hands[other])
    eq(otherView.players, view.players, 'the public player data is the same for everybody')
  }
  // Наблюдател, непознат и напуснал: един и същ публичен изглед.
  const left = accepted(client(state, leaveOf(state, 'dan' === mover ? 'cid' : 'dan'), state.updatedAt + 1, 'dan' === mover ? 'cid' : 'dan')).state
  const leaver = 'dan' === mover ? 'cid' : 'dan'
  eq(canon(createDominoMatchView(left, leaver)), canon(createDominoMatchView(left, null)), 'a leaver sees as a spectator')
  eq(canon(createDominoMatchView(left, 'stranger')), canon(createDominoMatchView(left, null)))
  // Близнаци: разменени плочки между две чужди ръце — изгледът на заместения и решенията на бота са еднакви.
  const twinState = json(state) as Loose
  const others = state.playerOrder.filter((id) => id !== mover)
  const [x, y] = [others[0]!, others[1]!]
  const tmp = twinState.round.hands[x][0]
  twinState.round.hands[x][0] = twinState.round.hands[y][0]
  twinState.round.hands[y][0] = tmp
  eq(findDominoMatchViolations(twinState), [], 'the twin is a valid state')
  eq(canon(createDominoMatchView(twinState, mover)), canon(createDominoMatchView(state, mover)), 'the same view of the replaced player')
  eq(canon(createDominoMatchView(twinState, null)), canon(createDominoMatchView(state, null)), 'the same public view')
  const views: string[][] = [[], []]
  const spy = (index: number): DominoBotStrategy => (v) => { views[index]!.push(canon(v)); return null }
  // Поемане на човешки ход в близнаци (следващ ход на човек).
  const human = new Table(4, 1301)
  human.dealDone()
  human.until((s) => s.round.chain.ends !== null && s.phase === 'round-active' && s.timing!.kind === 'turn')
  const h = human.state
  const hm = h.round.currentPlayerId!
  const hTwin = json(h) as Loose
  const [p, q] = h.playerOrder.filter((id) => id !== hm)
  const t = hTwin.round.hands[p!][0]
  hTwin.round.hands[p!][0] = hTwin.round.hands[q!][0]
  hTwin.round.hands[q!][0] = t
  eq(findDominoMatchViolations(hTwin), [])
  const r1 = accepted(system(h, timeoutOf(h), deadlineOf(h), { botStrategy: spy(0) }))
  const r2 = accepted(system(hTwin, timeoutOf(h), deadlineOf(h), { botStrategy: spy(1) }))
  eq(views[0], views[1], 'the strategy sees the same views in the twins')
  eq(canon(moverActions(r1.events, hm, h.round.turnSeq)), canon(moverActions(r2.events, hm, h.round.turnSeq)), 'and the bot does the same')
  // Проекция на събитията при поемане с теглене: само заместеният вижда изтеглената плочка.
  let projected = 0
  collectTakeovers(2, 6, {}, (takeover) => {
    if (!takeover.categories.includes('multi-draw') && !takeover.categories.includes('one-draw')) return
    const { result, mover: who } = takeover
    let threw = false
    try { JSON.stringify(result.events) } catch { threw = true }
    ok(threw, 'raw events cannot be serialised')
    const own = projectDominoMatchEvents(result.events, who, result.state)
    const others2 = result.state.playerOrder.filter((id) => id !== who)
    for (const event of own) if (event.type === 'tile-drawn' && event.playerId === who) ok(typeof event.tile === 'number' && typeof event.slotId === 'string', 'the replaced player sees the own drawn tiles')
    for (const viewer of [...others2, null, 'stranger']) {
      const seen = projectDominoMatchEvents(result.events, viewer, result.state)
      for (const event of seen) if (event.type === 'tile-drawn') ok(event.tile === undefined && event.slotId === undefined, 'others do not see the drawn tile')
      eq(seen.filter((event) => event.type === 'control-changed'), [{ type: 'control-changed', playerId: who, control: 'bot', reason: 'turn-timeout' }], 'the takeover is public')
      JSON.stringify(seen)
    }
    projected += 1
  })
  ok(projected >= 10, `${projected} takeovers with draws projected`)
})

// ── [17] Симулации ─────────────────────────────────────────────────────────

type SimStats = { transitions: number; takeovers: number; completions: number; resumes: number; lateResumes: number; leaves: number; botMoves: number; replacedRoundWins: number; strategyCalls: number; maxBytes: number; endedBy: string; maxEpoch: number }

function simulate(n: 2 | 4, seed: number): SimStats {
  const rng = makeRng(seed * 13 + n)
  const random = seeded(seed)
  const turnSeconds = DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!
  const strategyKind = seed % 3 // 0 — без стратегия; 1 — случаен позволен ход; 2 — понякога неправилно решение
  const stat: SimStats = { transitions: 0, takeovers: 0, completions: 0, resumes: 0, lateResumes: 0, leaves: 0, botMoves: 0, replacedRoundWins: 0, strategyCalls: 0, maxBytes: 0, endedBy: '', maxEpoch: 0 }
  const strategy: DominoBotStrategy | undefined = strategyKind === 0 ? undefined : (view) => {
    stat.strategyCalls += 1
    if (strategyKind === 2 && rng() < 0.3) return pick([null, { action: 'pass' }, { action: 'place', tile: 99 }, { action: 'draw', slotId: '0000000000000000' }], rng)
    const moves = view.own!.actions.moves
    if (moves.length > 0) { const move = pick(moves, rng); return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end } }
    return { action: 'draw', slotId: pick(view.own!.actions.draw!.slotIds, rng) }
  }
  let state = startDominoMatch({ matchId: `sim-${n}-${seed}`, playerIds: idsFor(n), random, seedSource: seeded(seed + 7777), now: T0 + seed, turnSeconds, dealMs: 300 + Math.floor(rng() * 900), roundPauseMs: 1000 + Math.floor(rng() * 4000), targetScore: n === 2 ? 50 : 100 })
  let now = state.updatedAt
  // Независим модел на управлението (Етап 3Г: и отложеното връщане — заявката чака края на хода).
  const model = Object.fromEntries(idsFor(n).map((id) => [id, { status: 'active', control: 'human', epoch: 0 }]))
  let pendingResume: string | null = null
  const fail = (message: string): never => { throw new Error(`n=${n} seed=${seed}: ${message}`) }
  const take = (result: DominoMatchCommandResult, at: number, label: string, actor: string | null): void => {
    if (result.status !== 'accepted') fail(`${label} rejected: ${result.reason}`)
    const previous = state
    const outcome = result as Accepted
    state = outcome.state
    now = at
    stat.transitions += 1
    if (findDominoMatchViolations(json(state)).length > 0) fail(`invariants after ${label}: ${canon(findDominoMatchViolations(json(state)))}`)
    // Модел.
    if (label === 'takeover') { model[actor!]!.control = 'bot'; model[actor!]!.epoch += 1 }
    if (label === 'resume') { model[actor!]!.control = 'human'; model[actor!]!.epoch += 1 }
    if (label === 'late-resume') pendingResume = actor
    // Край на хода: отложеното връщане дава управлението на човека, освен ако мачът е приключил.
    const turnEnded = state.phase !== 'round-active' || state.round.roundNo !== previous.round.roundNo || state.round.turnSeq !== previous.round.turnSeq
    if (pendingResume !== null && turnEnded) {
      if (state.phase !== 'finished' && label !== 'leave') { model[pendingResume]!.control = 'human'; model[pendingResume]!.epoch += 1; stat.completions += 1 }
      pendingResume = null
    }
    if (label === 'leave') {
      const seat = model[actor!]!
      if (actor === pendingResume) pendingResume = null
      if (seat.control === 'human') { seat.control = 'bot'; seat.epoch += 1 }
      seat.status = previous.phase === 'round-active' ? 'leaving' : 'eliminated'
      const active = Object.values(model).filter((entry) => entry.status === 'active').length
      if (active === 1) for (const entry of Object.values(model)) if (entry.status !== 'active') entry.status = 'eliminated'
    }
    for (const event of outcome.events) if (event.type === 'player-eliminated') model[event.playerId]!.status = 'eliminated'
    for (const id of idsFor(n)) {
      const expected = model[id]!
      if (state.statuses[id] !== expected.status || state.control[id] !== expected.control || state.controlEpoch[id] !== expected.epoch) {
        fail(`model differs for ${id} after ${label}: ${canon([state.statuses[id], state.control[id], state.controlEpoch[id]])} vs ${canon(expected)}`)
      }
    }
    // Точкуване: победител с право (временно заместен или не) получава точките; бот на напуснал — нищо.
    for (const event of outcome.events) {
      if (event.type !== 'round-scored' || event.summary.result.kind !== 'winner') continue
      const winner = event.summary.result.winnerId
      const expected = previous.statuses[winner] === 'active' ? 'winner' : 'departed-winner'
      if (event.award.reason !== expected) fail(`award ${event.award.reason} instead of ${expected}`)
      if (expected === 'winner' && previous.control[winner] === 'bot' || (label === 'takeover' && winner === actor)) stat.replacedRoundWins += 1
    }
    // Без междинно състояние: поемането винаги довършва хода.
    if (label === 'takeover' && state.phase === 'round-active' && state.round.turnSeq === previous.round.turnSeq) fail('a takeover left the expired turn unfinished')
    stat.maxBytes = Math.max(stat.maxBytes, bytesOf(state))
    stat.maxEpoch = Math.max(stat.maxEpoch, ...Object.values(state.controlEpoch))
  }
  for (let guard = 0; guard < 100_000 && state.phase !== 'finished'; guard += 1) {
    const timing = state.timing!
    if (timing.kind === 'deal' || timing.kind === 'pause') {
      // Понякога заместен се връща в паузата или в раздаването.
      const replacedIds = idsFor(n).filter((id) => state.statuses[id] === 'active' && state.control[id] === 'bot')
      if (replacedIds.length > 0 && rng() < 0.3) {
        const id = pick(replacedIds, rng)
        take(client(state, resumeOf(state, id), now + 1, id), now + 1, 'resume', id)
        stat.resumes += 1
        continue
      }
      const due = getDominoNextDueAction(state)!
      const at = Math.max(now, due.dueAt) + Math.floor(rng() * 300)
      take(system(state, due.command, at, { random }), at, timing.kind === 'deal' ? 'deal-end' : 'start', null)
      continue
    }
    const mover = state.round.currentPlayerId!
    const due = getDominoNextDueAction(state)
    const bot = getDominoBotTurn(state)
    if (bot !== null) {
      const roll = rng()
      const pending = timing.resumeRequestedAt !== null
      if (due === null || due.kind !== 'bot-act' || due.dueAt !== timing.botActionAt) fail('the due action of a bot seat is its bot action')
      if (pending && rng() < 0.2) {
        const again = client(state, resumeOf(state, mover), now, mover)
        if (again.status !== 'rejected' || again.reason !== 'resume-pending') fail('a repeated request must be refused')
      }
      if (state.statuses[mover] === 'active' && !pending && roll < 0.35 && timing.deadlineAt > now + 1) {
        const at = now + 1 + Math.floor(rng() * (timing.deadlineAt - now - 1))
        take(client(state, resumeOf(state, mover), at, mover), at, 'resume', mover)
        stat.resumes += 1
        continue
      }
      if (state.statuses[mover] === 'active' && !pending && roll < 0.45) {
        const at = Math.max(now, timing.deadlineAt) + Math.floor(rng() * 2000)
        take(client(state, resumeOf(state, mover), at, mover), at, 'late-resume', mover)
        stat.lateResumes += 1
        continue
      }
      if (state.statuses[mover] === 'active' && roll < 0.47) {
        take(client(state, leaveOf(state, mover), now + 1, mover), now + 1, 'leave', mover)
        stat.leaves += 1
        continue
      }
      // Етап 3Г: ботът действа от срока си — понякога целия ход през системното `bot-act`, понякога по едно действие през доверения канал.
      const at = Math.max(now, due!.dueAt) + Math.floor(rng() * 300)
      if (rng() < 0.5) {
        take(system(state, due!.command, at, strategy === undefined ? {} : { botStrategy: strategy }), at, 'bot-act', mover)
        if (state.phase === 'round-active' && state.round.turnSeq === (due!.turnSeq as number) && state.round.roundNo === due!.roundNo) fail('bot-act left the turn unfinished')
      } else {
        const decision = strategy === undefined ? chooseDominoFallbackBotDecision(bot.view) : decisionOrFallback(strategy, bot.view)
        take(botApply(state, createDominoTrustedBotCommand(state, decision), at), at, 'bot', mover)
      }
      stat.botMoves += 1
      continue
    }
    if (due === null || due.kind !== 'turn-timeout') fail('a human turn must have a timeout')
    const roll = rng()
    if (roll < 0.12 || now >= timing.deadlineAt - 1) {
      const at = Math.max(now, timing.deadlineAt) + Math.floor(rng() * 1500)
      if (rng() < 0.5) { const lateMove = client(state, gameCommand(state, rng), at); if (lateMove.status !== 'rejected' || lateMove.reason !== 'turn-expired') fail('a late move must be refused') }
      take(system(state, due!.command, at, strategy === undefined ? {} : { botStrategy: strategy }), at, 'takeover', mover)
      stat.takeovers += 1
      continue
    }
    if (roll < 0.13) {
      take(client(state, leaveOf(state, mover), now + 1, mover), now + 1, 'leave', mover)
      stat.leaves += 1
      continue
    }
    // Друг заместен понякога се връща, докато чужд ход тече.
    const replacedIds = idsFor(n).filter((id) => id !== mover && state.statuses[id] === 'active' && state.control[id] === 'bot')
    if (replacedIds.length > 0 && roll < 0.2) {
      const id = pick(replacedIds, rng)
      take(client(state, resumeOf(state, id), now + 1, id), now + 1, 'resume', id)
      stat.resumes += 1
      continue
    }
    const at = Math.min(timing.deadlineAt - 1, Math.max(now, timing.startedAt + 1 + Math.floor(rng() * (turnSeconds * 1000 - 2))))
    take(client(state, gameCommand(state, rng), at), at, 'move', mover)
  }
  if (state.phase !== 'finished') fail('the match did not finish')
  stat.endedBy = state.result!.reason
  return stat
}

/** За доверения канал (по време — Етап 3Г) тестът сам избира: решението на стратегията, ако е точно позволено в изгледа, иначе резервният ход. */
function decisionOrFallback(strategy: DominoBotStrategy, view: DominoRoundView): DominoBotDecision {
  const raw = strategy(view) as Partial<{ action: string; tile: number; end: string; slotId: string }> | null
  if (raw !== null && typeof raw === 'object') {
    if (raw.action === 'place' && view.own!.actions.moves.some((move) => move.tile === raw.tile && (move.end === 'root' ? raw.end === undefined : raw.end === move.end))) return raw as DominoBotDecision
    if (raw.action === 'draw' && view.own!.actions.draw !== null && view.own!.actions.draw.slotIds.includes(raw.slotId!)) return raw as DominoBotDecision
  }
  return chooseDominoFallbackBotDecision(view)
}

check('[17] детерминирани симулации на цели мачове (изкуствен часовник) с timeout, замествания, връщания, напускания и стратегии срещу независим модел; инварианти след всеки преход', () => {
  const all: SimStats[] = []
  for (const n of [2, 4] as const) {
    const results: SimStats[] = []
    for (let seed = 1; seed <= 300; seed += 1) results.push(simulate(n, seed))
    const sum = (key: keyof SimStats): number => results.reduce((total, r) => total + (r[key] as number), 0)
    ok(sum('takeovers') > 300 && sum('resumes') > 300 && sum('lateResumes') > 50 && sum('completions') > 50 && sum('botMoves') > 300 && sum('replacedRoundWins') > 20, `n=${n}: coverage`)
    console.log(`        ${n} играчи: мачове ${results.length}, преходи ${sum('transitions')}, поемания ${sum('takeovers')}, връщания ${sum('resumes')}, закъснели връщания ${sum('lateResumes')} (довършвания ${sum('completions')}), напускания ${sum('leaves')}, ходове на бота ${sum('botMoves')}, рундове, спечелени от място под бот ${sum('replacedRoundWins')}, извиквания на стратегия ${sum('strategyCalls')}; най-голямо поколение ${Math.max(...results.map((r) => r.maxEpoch))}; край по цел ${results.filter((r) => r.endedBy === 'target').length}, последен останал ${results.filter((r) => r.endedBy === 'last-remaining').length}; най-голямо състояние ${Math.max(...results.map((r) => r.maxBytes))} байта`)
    all.push(...results)
  }
  eq(all.length, 600)
  console.log(`        общо: ${all.length} мача, ${all.reduce((s, r) => s + r.transitions, 0)} приети прехода, най-голямо състояние ${Math.max(...all.map((r) => r.maxBytes))} байта`)
})

// ── [18] Изолация и документация ───────────────────────────────────────────

check('[18] модулите на 3В са чиста логика (без часовник, таймери, мрежа, база, други игри); документацията описва Етап 3В', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const present = readdirSync(engineDir)
  ok(present.includes('dominoMatchControl.ts'), 'dominoMatchControl.ts exists')
  for (const file of ['dominoMatchControl.ts', 'dominoMatchCommands.ts', 'dominoMatch.ts', 'dominoMatchView.ts', 'dominoMatchBot.ts', 'dominoMatchPlayers.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js') && present.includes(`${specifier.slice(2, -3)}.ts`)), `${file}: only local imports`)
    ok(!/\b(Date|performance|setTimeout|setInterval|setImmediate|process|console|WebSocket|sqlite|require|Math\.random)\b/.test(source.replace(/\/\/.*$/gm, '')), `${file}: no clock, timers, environment or I/O`)
  }
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3В', 'dominoMatchControl.ts', 'controlEpoch', 'control-changed', 'resume', 'bot-controlled', 'human-controlled', 'botStrategy', 'check:domino-engine-stage3c', 'закъсняло връщане', 'резервен ход', 'completeDominoTurnByBot']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3C: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

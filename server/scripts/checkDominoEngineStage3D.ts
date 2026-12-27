/**
 * checkDominoEngineStage3D — Етап 3Г на Домино: планиране на действията на ботовете и отложено връщане (изкуствен часовник; без таймери).
 * (Скриптът е „3d“ — четвъртият подетап на Етап 3; в документацията — „Етап 3Г“.)
 *
 *   [1]  Семето на мача: криптографски производствен източник, отделен от разбъркването; фиксирано за мача; скрито (изгледи, събития, команди)
 *   [2]  Детерминираното закъснение: независим SHA-256 оракул; границите 1000–2000 ms (всички 1001 стойности); без некриптографска случайност
 *   [3]  Първото поемане е незабавно (всичките 5 времена); следващите ходове на бота — със закъснение от началото на хода
 *   [4]  bot-act: преждевременен, точен, закъснял, повторен; следващият ход започва в момента на действието
 *   [5]  bot-act: идентичност (мач, рунд, ход, място, поколение, срок), фаза (край, раздаване, пауза), място под човек, форма, канали — без ефект
 *   [6]  Целият ход в един преход срещу независим оракул: няколко тегления, изчерпване, автоматични пасове, последователни ходове на ботове,
 *        връщане към същия бот (нов ход — нов срок); следващият ход на бот не се играе в същия преход
 *   [7]  Стратегията идва само от доверената системна среда; резервният ход остава
 *   [8]  Връщане срещу bot-act — и двата реда: преди бота и преди срока, след срока на бота, след действието на бота
 *   [9]  Отложено връщане: заявка, дължимо веднага, повторена заявка, довършване, победа на бота (рунд и мач), последен останал, напускане отменя
 *   [10] Без удължаване: смяна на статус, напускане на заместен, връщане/напускане на други, частично действие; човек напуска в своя ход → срок от момента
 *   [11] Раздаване, пауза, нов рунд: без действие на бота; бот след deal-end — от този момент; управлението между рундовете; елиминирани и пасове
 *   [12] Точно едно дължимо действие във всяка активна фаза; нищо след края; срокът се чете от състоянието
 *   [13] JSON и повредени състояния (семе, срок на бота, заявка за връщане) — точният код; всички входове отказват
 *   [14] Защитени изгледи: ход на човек / ход на бот / раздаване / пауза / край; заместеният знае дали връщането е незабавно; без течове
 *   [15] Детерминирани симулации на цели мачове (2 и 4 играчи) срещу независим модел на сроковете и управлението; инварианти след всеки преход
 *   [16] Измервания (локални, НЕ доказателство за VPS): timeout, bot-act, най-тежкият ход на бота, следващото действие, проверка на състоянието
 *   [17] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3d (от папка server)
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_BOT_DELAY_MAX_MS,
  DOMINO_BOT_DELAY_MIN_MS,
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_TURN_SECONDS_OPTIONS,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  chooseDominoFallbackBotDecision,
  computeDominoTurnOptions,
  createDominoMatchSeed,
  createDominoMatchView,
  deriveDominoBotDelayMs,
  findDominoMatchViolations,
  getDominoNextDueAction,
  isDominoMatchSeed,
  listDominoMatchPlayers,
  projectDominoMatchEvents,
  startDominoMatch,
  type DominoBotStrategy,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchStartInput,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundState,
  type DominoTurnTiming,
} from '../src/games/domino/engine/index.js'
import * as engineApi from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'

/** Независим оракул: срокът на хода е общите 30 s, докато играчът трябва да тегли (отделен срок за задължително теглене), иначе — времето за ход на масата. */
const windowOf = (state: DominoMatchState): number => (computeDominoTurnOptions(state.round).kind === 'draw' ? 30_000 : state.config.turnSeconds * 1000)
import { FALLBACK_STRATEGY, getTestBotTurn, randomViewStrategy } from './dominoTestBot.js' // Етап 3Д: ботът играе само през bot-act / turn-timeout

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

// ── Независими оракули ──────────────────────────────────────────────────────

/** Закъснението на бота по документираната формула (собствено SHA-256; не вика двигателя). */
function oracleDelay(seed: string, roundNo: number, turnSeq: number, playerId: string): number {
  const digest = createHash('sha256').update(JSON.stringify(['domino-bot-delay', seed, roundNo, turnSeq, playerId])).digest()
  return 1000 + (digest.readUIntBE(0, 6) % 1001)
}

/** Срокът на бота за текущия ход, отброен от `base` (оракул). */
const oracleBotAt = (state: DominoMatchState, base: number): number => base + oracleDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, state.round.currentPlayerId!)

const TILE_PAIRS: Array<[number, number]> = []
for (let low = 0; low <= 6; low += 1) for (let high = low; high <= 6; high += 1) TILE_PAIRS.push([low, high])

type FallbackOutcome = { draws: string[]; placed: { tile: number; end: string } | null; passed: boolean }

/** Резервният ход (без стратегия): тегли от първата позиция до ход, поставя първия ход по реда на ръката ('left' преди 'right'), иначе пас. */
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

/** Действията на мястото в хода `turnSeq` според събитията на прехода. */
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

// ── Помощници (само публичният интерфейс на каналите) ───────────────────────

function gameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const view = getTestBotTurn(state)?.view
  const options = view !== undefined ? view.own!.actions : null
  const base = { matchId: state.matchId, playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  const actions = options ?? createDominoMatchView(state, round.currentPlayerId).round.own!.actions
  if (actions.moves.length > 0) {
    const move = pick(actions.moves, rng)
    return move.end === 'root' ? { type: 'place', ...base, tile: move.tile } : { type: 'place', ...base, tile: move.tile, end: move.end }
  }
  if (actions.draw !== null) return { type: 'draw', ...base, slotId: pick(actions.draw.slotIds, rng) }
  throw new Error('no action')
}

const client = (state: DominoMatchState, command: unknown, now: number, actorId?: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId: actorId ?? ((command as Obj).playerId as string), now })
/**
 * Системният вход на тестовете на 3Г. От Етап 3Д двигателят ползва ПРОДУКТОВАТА стратегия по подразбиране, а оракулите на тези проверки описват РЕЗЕРВНИЯ ход
 * („първият позволен ход“) — затова без изрична стратегия тук се подава `FALLBACK_STRATEGY`. Продуктовата стратегия е в check:domino-engine-stage3e.
 */
const system = (state: DominoMatchState, command: unknown, now: number, extra: { random?: DominoRandomSource; botStrategy?: DominoBotStrategy } = {}): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, { now, ...extra, botStrategy: 'botStrategy' in extra ? extra.botStrategy : FALLBACK_STRATEGY })
const epochOnTurn = (state: DominoMatchState): number => (state.round.currentPlayerId === null ? 0 : state.controlEpoch[state.round.currentPlayerId]!)
const timeoutOf = (state: DominoMatchState, overrides: Obj = {}): Obj => ({ type: 'turn-timeout', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, controlEpoch: epochOnTurn(state), ...overrides })
const leaveOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'leave', matchId: state.matchId, playerId })
const resumeOf = (state: DominoMatchState, playerId: string, overrides: Obj = {}): Obj => ({ type: 'resume', matchId: state.matchId, playerId, controlEpoch: state.controlEpoch[playerId]!, ...overrides })
const turnTiming = (state: DominoMatchState): DominoTurnTiming => { const timing = state.timing; if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected'); return timing }
const botAt = (state: DominoMatchState): number => turnTiming(state).botActionAt!
/** bot-act за текущия ход, построен от записаните данни (както го построява getDominoNextDueAction). */
const botActOf = (state: DominoMatchState, overrides: Obj = {}): Obj => {
  const timing = turnTiming(state)
  return { type: 'bot-act', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: state.round.currentPlayerId!, controlEpoch: epochOnTurn(state), botActionAt: timing.botActionAt ?? timing.startedAt + 1500, ...overrides }
}
const valid = (state: unknown, message: string): void => { const violations = findDominoMatchViolations(json(state)); if (violations.length > 0) throw new Error(`${message}: ${canon(violations)}`) }
const phaseReason = (state: DominoMatchState): string => (state.phase === 'round-active' ? 'stale-command' : state.phase === 'round-pause' ? 'round-pause' : 'match-finished')

type StartOptions = Partial<Omit<DominoMatchStartInput, 'matchId' | 'playerIds'>> & { matchId?: string }

/** Маса с изкуствен часовник: системните команди — по срока; ботът — по своя срок (bot-act). */
class Table {
  state: DominoMatchState
  readonly rng: () => number
  readonly random: DominoRandomSource
  constructor(n: 2 | 4, seed: number, options: StartOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    this.state = startDominoMatch({ matchId: options.matchId ?? `g-${n}-${seed}`, playerIds: idsFor(n), random: this.random, seedSource: seeded(seed + 4242), now: T0, targetScore: UNLIMITED, ...options })
  }
  get now(): number { return this.state.updatedAt }
  take(result: DominoMatchCommandResult, label: string): Accepted {
    const outcome = accepted(result, label)
    valid(outcome.state, label)
    this.state = outcome.state
    return outcome
  }
  dealDone(): void {
    const timing = this.state.timing
    if (timing !== null && timing.kind === 'deal') this.take(system(this.state, { type: 'deal-end', matchId: this.state.matchId, roundNo: this.state.round.roundNo }, timing.endsAt), 'deal-end')
  }
  /** Ход на мястото на ход: човек — клиентски вход след `delay`; място под бот — bot-act точно в срока му. */
  play(delay = 1): Accepted {
    const due = getDominoNextDueAction(this.state)!
    if (due.kind === 'bot-act') return this.take(system(this.state, due.command, Math.max(this.now, due.dueAt)), 'bot-act')
    return this.take(client(this.state, gameCommand(this.state, this.rng), this.now + delay), 'play')
  }
  timeout(extra = 0): Accepted { return this.take(system(this.state, timeoutOf(this.state), Math.max(this.now, turnTiming(this.state).deadlineAt + extra)), 'timeout') }
  resume(playerId: string, delay = 1): Accepted { return this.take(client(this.state, resumeOf(this.state, playerId), this.now + delay, playerId), `resume ${playerId}`) }
  leave(playerId: string, delay = 1): Accepted { return this.take(client(this.state, leaveOf(this.state, playerId), this.now + delay, playerId), `leave ${playerId}`) }
  nextRound(): void {
    const due = getDominoNextDueAction(this.state)!
    if (due.kind !== 'start-next-round') throw new Error('not in a pause')
    this.take(system(this.state, due.command, due.dueAt, { random: this.random }), 'start')
  }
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

/** Временно заместеният е отново на ход (нов ход под бот), а ботът още не е действал. */
function replacedOnTurn(n: 2 | 4, seed: number, options: StartOptions = {}): { table: Table; mover: string } {
  const table = new Table(n, seed, options)
  table.dealDone()
  const mover = table.state.round.currentPlayerId!
  table.timeout()
  if (!table.until((state) => onTurn(state, mover))) throw new Error(`seed ${seed}: the replaced player is not on turn again`)
  if (table.state.control[mover] !== 'bot') throw new Error('expected a seat under the bot')
  return { table, mover }
}

/** Отложено връщане: заместеният иска управлението в собствения ход `lateBy` ms след човешкия срок. */
function deferred(n: 2 | 4, seed: number, lateBy = 25, options: StartOptions = {}): { table: Table; mover: string; before: DominoMatchState } {
  const { table, mover } = replacedOnTurn(n, seed, options)
  const before = table.state
  table.take(client(before, resumeOf(before, mover), turnTiming(before).deadlineAt + lateBy, mover), 'late resume')
  return { table, mover, before }
}

// ── [1] Семето на мача ──────────────────────────────────────────────────────

check('[1] семето на мача: криптографски производствен източник, отделно от разбъркването, фиксирано за мача, скрито от изгледи, събития и команди', () => {
  // Производствено: без seedSource — криптографско; различно между мачове дори при еднакво разбъркване.
  const seeds = new Set<string>()
  for (let index = 0; index < 60; index += 1) {
    const state = startDominoMatch({ matchId: `p-${index}`, playerIds: idsFor(2), random: seeded(7), now: T0 })
    ok(isDominoMatchSeed(state.botSeed), 'a seed of 32 hex digits')
    seeds.add(state.botSeed)
  }
  eq(seeds.size, 60, 'every match draws its own seed from the crypto source')
  // Отделен източник: семето не измества разбъркването; еднакъв seedSource → еднакво семе.
  const a = startDominoMatch({ matchId: 'a', playerIds: idsFor(4), random: seeded(3), seedSource: seeded(11), now: T0 })
  const b = startDominoMatch({ matchId: 'a', playerIds: idsFor(4), random: seeded(3), seedSource: seeded(12), now: T0 })
  const c = startDominoMatch({ matchId: 'a', playerIds: idsFor(4), random: seeded(3), seedSource: seeded(11), now: T0 })
  eq(canon(a.round), canon(b.round), 'the deal does not depend on the seed source')
  ok(a.botSeed !== b.botSeed, 'different seed sources — different seeds')
  eq(canon(a), canon(c), 'the same inputs — the same match')
  // Невалиден източник — грешка на сървъра.
  for (const bad of [null, 5, 'x', {}, { nextInt: 5 }]) throwsEngine(() => startDominoMatch({ matchId: 'x', playerIds: idsFor(2), now: T0, seedSource: bad as never }), 'invalid-input', `seedSource ${String(bad)}`)
  throwsEngine(() => createDominoMatchSeed(undefined as never), 'invalid-input', 'createDominoMatchSeed needs a source')
  eq(createDominoMatchSeed(seeded(5)), createDominoMatchSeed(seeded(5)), 'deterministic from its source')
  // Семето е фиксирано за мача: не се сменя в преходите, в новите рундове и след JSON.
  const table = new Table(4, 15)
  const seed = table.state.botSeed
  const leaver = table.state.playerOrder[1]!
  table.leave(leaver)
  table.until((s) => s.roundNo === 3 || s.phase === 'finished')
  eq(table.state.botSeed, seed, 'the seed does not change')
  eq(json(table.state).botSeed, seed, 'the seed survives JSON')
  // Скрито: нито в изгледите (всички зрители), нито в събитията (проекция за всички), нито в командите и дължимите действия.
  const { table: rep, mover } = replacedOnTurn(4, 16)
  const secret = rep.state.botSeed
  for (const viewer of [...rep.state.playerOrder, null, 'stranger']) ok(!JSON.stringify(createDominoMatchView(rep.state, viewer)).includes(secret), `no seed in the view of ${String(viewer)}`)
  ok(!JSON.stringify(getDominoNextDueAction(rep.state)).includes(secret), 'no seed in the due action')
  const acted = accepted(system(rep.state, getDominoNextDueAction(rep.state)!.command, botAt(rep.state)))
  for (const viewer of [...rep.state.playerOrder, null]) ok(!JSON.stringify(projectDominoMatchEvents(acted.events, viewer, acted.state)).includes(secret), 'no seed in the events')
  ok(!JSON.stringify(listDominoMatchPlayers(rep.state)).includes(secret), 'no seed in the player list')
  ok(!JSON.stringify(getTestBotTurn(rep.state)!.view).includes(secret), 'no seed in the protected view the bot strategy gets')
  ok(!JSON.stringify(chooseDominoFallbackBotDecision(getTestBotTurn(rep.state)!.view)).includes(secret), 'no seed in the decision of the bot')
  ok(mover !== '', 'replaced seat found')
})

// ── [2] Детерминираното закъснение ──────────────────────────────────────────

check('[2] детерминираното закъснение: независим SHA-256 оракул; границите 1000–2000 ms; всички 1001 стойности; зависи от семе, рунд, ход и участник', () => {
  eq([DOMINO_BOT_DELAY_MIN_MS, DOMINO_BOT_DELAY_MAX_MS], [1000, 2000])
  const seen = new Set<number>()
  const rng = makeRng(99)
  let compared = 0
  for (let index = 0; index < 150_000; index += 1) {
    const seed = index % 50 === 0 ? createDominoMatchSeed(seeded(index)) : 'f'.repeat(16) + (index % 997).toString(16).padStart(16, '0')
    const roundNo = 1 + Math.floor(rng() * 40)
    const turnSeq = 1 + Math.floor(rng() * 5000)
    const playerId = pick(PLAYER_IDS, rng) + (index % 7 === 0 ? '-x' : '')
    const delay = deriveDominoBotDelayMs(seed, roundNo, turnSeq, playerId)
    if (index % 10 === 0) { eq(delay, oracleDelay(seed, roundNo, turnSeq, playerId), 'the delay matches the independent oracle'); compared += 1 }
    ok(Number.isSafeInteger(delay) && delay >= 1000 && delay <= 2000, 'within 1000–2000 ms')
    seen.add(delay)
  }
  eq(seen.size, 1001, 'every value of 1000–2000 occurs (both bounds included)')
  // Зависимост от всяка съставка (за фиксиран вход — различни стойности в повечето случаи).
  const base = createDominoMatchSeed(seeded(1))
  const other = createDominoMatchSeed(seeded(2))
  let differs = 0
  for (let turnSeq = 1; turnSeq <= 200; turnSeq += 1) {
    const value = deriveDominoBotDelayMs(base, 1, turnSeq, 'ann')
    if (value !== deriveDominoBotDelayMs(other, 1, turnSeq, 'ann')) differs += 1
    if (value !== deriveDominoBotDelayMs(base, 2, turnSeq, 'ann')) differs += 1
    if (value !== deriveDominoBotDelayMs(base, 1, turnSeq, 'bob')) differs += 1
    if (value !== deriveDominoBotDelayMs(base, 1, turnSeq + 1, 'ann')) differs += 1
    eq(value, deriveDominoBotDelayMs(base, 1, turnSeq, 'ann'), 'the same input — the same delay')
  }
  ok(differs > 780, `${differs} of 800 changes of one input change the delay`)
  for (const bad of ['', 'ABCDEF0123456789ABCDEF0123456789', '0'.repeat(31), '0'.repeat(33), 5, null]) throwsEngine(() => deriveDominoBotDelayMs(bad as never, 1, 1, 'ann'), 'invariant-violation', `seed ${String(bad)}`)
  // Без некриптографска случайност и без часовник в модула.
  const source = readFileSync(resolve(__dirname, '../src/games/domino/engine/dominoRandom.ts'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  ok(!/Math\.random|Date\.now|performance/.test(source), 'dominoRandom.ts: no Math.random and no clock')
  ok(compared >= 15_000, `${compared} delays compared with the oracle`)
})

// ── [3] Първо поемане и следващи ходове на бота ────────────────────────────

check('[3] първото поемане е незабавно (5 времена, 2 и 4 играчи); следващите ходове на бота са със закъснение от началото на хода', () => {
  let takeovers = 0
  let laterBotTurns = 0
  for (const turnSeconds of DOMINO_TURN_SECONDS_OPTIONS) {
    for (const n of [2, 4] as const) {
      for (let seed = 1; seed <= 6; seed += 1) {
        const table = new Table(n, 100 + turnSeconds * 10 + seed, { turnSeconds })
        table.dealDone()
        if (seed > 3) table.until((s) => s.round.chain.ends !== null && s.timing!.kind === 'turn')
        const state = table.state
        if (state.phase !== 'round-active') continue
        const mover = state.round.currentPlayerId!
        const timing = turnTiming(state)
        eq(timing.botActionAt, null, 'a human turn has no bot deadline')
        const due = getDominoNextDueAction(state)!
        eq([due.kind, due.dueAt], ['turn-timeout', timing.deadlineAt])
        eq(rejected(system(state, timeoutOf(state), timing.deadlineAt - 1)).reason, 'too-early')
        const result = accepted(system(state, timeoutOf(state), timing.deadlineAt))
        valid(result.state, 'takeover')
        eq(result.state.updatedAt, timing.deadlineAt, 'the first takeover is immediate: no 1–2 s delay')
        eq(result.events.slice(0, 2).map((event) => event.type), ['turn-expired', 'control-changed'])
        ok(result.state.phase !== 'round-active' || result.state.round.turnSeq > state.round.turnSeq, 'the expired turn is finished in the same transition')
        eq(moverActions(result.events, mover, state.round.turnSeq), oracleFallback(state.round, mover), 'the fallback move')
        takeovers += 1
        // Следващите ходове на това място: под бот, със срок startedAt + закъснение (оракул).
        table.state = result.state
        if (table.until((s) => onTurn(s, mover), 3000)) {
          const next = turnTiming(table.state)
          eq(next.botActionAt, oracleBotAt(table.state, next.startedAt), 'a later bot turn: start + the derived delay')
          ok(next.botActionAt! - next.startedAt >= 1000 && next.botActionAt! - next.startedAt <= 2000, '1000–2000 ms')
          ok(next.botActionAt! < next.deadlineAt, 'before the unused human deadline')
          const nextDue = getDominoNextDueAction(table.state)!
          eq([nextDue.kind, nextDue.dueAt, nextDue.playerId], ['bot-act', next.botActionAt, mover])
          laterBotTurns += 1
        }
      }
    }
  }
  ok(takeovers >= 55 && laterBotTurns >= 40, `${takeovers} first takeovers, ${laterBotTurns} later bot turns`)
})

// ── [4] bot-act: време ─────────────────────────────────────────────────────

check('[4] bot-act: преждевременен (без ефект), точно в срока, закъснял, повторен; следващият ход започва в момента на действието', () => {
  for (let seed = 1; seed <= 16; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const { table, mover } = replacedOnTurn(n, 200 + seed)
    const state = table.state
    const due = getDominoNextDueAction(state)!
    const at = botAt(state)
    eq(due.kind, 'bot-act')
    eq(due.command, { type: 'bot-act', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, playerId: mover, controlEpoch: state.controlEpoch[mover]!, botActionAt: at })
    const before = canon(state)
    let strategyCalls = 0
    const spy: DominoBotStrategy = (view) => { strategyCalls += 1; return chooseDominoFallbackBotDecision(view) }
    for (const early of [state.updatedAt, at - 1]) if (early >= state.updatedAt) eq(rejected(system(state, due.command, early, { botStrategy: spy })).reason, 'too-early', 'premature')
    eq([canon(state), strategyCalls], [before, 0], 'a premature bot action changes nothing and asks no strategy')
    const late = seed % 3 === 0 ? 0 : seed * 777
    const result = accepted(system(state, due.command, at + late))
    valid(result.state, 'bot-act')
    eq(result.state.updatedAt, at + late, 'the transition happens when the runtime fired')
    ok(result.state.phase !== 'round-active' || result.state.round.turnSeq > state.round.turnSeq, 'the whole turn')
    eq(moverActions(result.events, mover, state.round.turnSeq), oracleFallback(state.round, mover))
    if (result.state.phase === 'round-active') {
      const next = turnTiming(result.state)
      eq([next.startedAt, next.deadlineAt], [at + late, at + late + windowOf(result.state)], 'the next turn starts at the bot action')
    }
    eq(rejected(system(result.state, due.command, at + late + 1)).reason, phaseReason(result.state), 'a repeated bot action')
    eq(rejected(system(result.state, due.command, at + late)).reason, phaseReason(result.state), 'a repeated bot action in the same millisecond')
  }
})

// ── [5] bot-act: идентичност, фаза, форма и канали ─────────────────────────

check('[5] bot-act: идентичност, фаза, място под човек, форма и канали — отказ без ефект, без стратегия и без разбъркване', () => {
  const { table, mover } = replacedOnTurn(4, 300)
  const state = table.state
  const at = botAt(state) + 50
  const before = canon(state)
  let strategyCalls = 0
  const spy: DominoBotStrategy = (view) => { strategyCalls += 1; return chooseDominoFallbackBotDecision(view) }
  const counter = countingRandom(1)
  const expectReason = (command: unknown, reason: string, message: string): void => {
    eq(rejected(system(state, command, at, { botStrategy: spy, random: counter.source })).reason, reason, message)
  }
  const other = state.playerOrder.find((id) => id !== mover)!
  expectReason(botActOf(state, { matchId: 'other' }), 'wrong-match', 'another match')
  expectReason(botActOf(state, { roundNo: state.round.roundNo + 1 }), 'future-command', 'a later round')
  expectReason(botActOf(state, { turnSeq: state.round.turnSeq - 1 }), 'stale-command', 'an earlier turn')
  expectReason(botActOf(state, { turnSeq: state.round.turnSeq + 1 }), 'future-command', 'a later turn')
  expectReason(botActOf(state, { playerId: other }), 'not-your-turn', 'another seat')
  expectReason(botActOf(state, { playerId: 'zed' }), 'not-your-turn', 'an unknown seat')
  expectReason(botActOf(state, { controlEpoch: state.controlEpoch[mover]! - 1 }), 'stale-command', 'an earlier control')
  expectReason(botActOf(state, { controlEpoch: state.controlEpoch[mover]! + 1 }), 'future-command', 'a later control')
  expectReason(botActOf(state, { botActionAt: botAt(state) - 1 }), 'stale-command', 'another (earlier) bot deadline')
  expectReason(botActOf(state, { botActionAt: botAt(state) + 1 }), 'future-command', 'another (later) bot deadline')
  for (const bad of [
    { type: 'bot-act', matchId: state.matchId },
    { ...botActOf(state), extra: 1 },
    { ...botActOf(state), step: state.round.step },
    botActOf(state, { playerId: '' }), botActOf(state, { playerId: 5 }), botActOf(state, { controlEpoch: -1 }), botActOf(state, { controlEpoch: 1.5 }),
    botActOf(state, { botActionAt: -1 }), botActOf(state, { botActionAt: 1.5 }), botActOf(state, { botActionAt: '1' }), botActOf(state, { botActionAt: null }),
    botActOf(state, { turnSeq: 0 }), botActOf(state, { roundNo: 0 }),
  ]) expectReason(bad, 'malformed-command', `malformed ${canon(bad).slice(0, 60)}`)
  const missing = botActOf(state)
  delete missing.botActionAt
  expectReason(missing, 'malformed-command', 'without the bot deadline')
  eq([canon(state), strategyCalls, counter.calls()], [before, 0, 0], 'no rejection changes anything, asks the strategy or shuffles')
  // Каналите: само системният вход.
  eq(rejected(client(state, botActOf(state), at, mover)).reason, 'malformed-command', 'not through the client entry')
  ok(!('applyDominoTrustedBotCommand' in engineApi) && !('createDominoTrustedBotCommand' in engineApi), 'there is no trusted bot entry any more (Етап 3Д)')
  // Място под човек: след връщане (поколението се сменя → остаряло; с новото поколение → not-bot-turn).
  const back = accepted(client(state, resumeOf(state, mover), state.updatedAt + 1, mover)).state
  eq(rejected(system(back, botActOf(state), at)).reason, 'stale-command', 'the scheduled bot action after a resume')
  eq(rejected(system(back, botActOf(back), at)).reason, 'not-bot-turn', 'a bot action for a human seat')
  // Човешки ход изобщо: bot-act няма.
  const human = new Table(2, 301)
  human.dealDone()
  eq(rejected(system(human.state, botActOf(human.state), human.now + 5000)).reason, 'not-bot-turn', 'a human turn')
  // Раздаване, пауза, край.
  const dealing = new Table(4, 302)
  const dealer = dealing.state.round.currentPlayerId!
  dealing.leave(dealer, 5)
  const dealCommand = { type: 'bot-act', matchId: dealing.state.matchId, roundNo: 1, turnSeq: dealing.state.round.turnSeq, playerId: dealer, controlEpoch: 1, botActionAt: T0 + 2000 }
  eq(rejected(system(dealing.state, dealCommand, T0 + 900)).reason, 'deal-in-progress', 'no bot action during the deal')
  eq(getDominoNextDueAction(dealing.state)!.kind, 'deal-end')
  eq(getTestBotTurn(dealing.state), null, 'nor through the trusted channel')
  const paused = new Table(2, 303)
  paused.until((s) => s.phase === 'round-pause')
  const pausedCommand = { type: 'bot-act', matchId: paused.state.matchId, roundNo: paused.state.round.roundNo, turnSeq: paused.state.round.turnSeq, playerId: 'ann', controlEpoch: 1, botActionAt: paused.now }
  eq(rejected(system(paused.state, pausedCommand, paused.now + 10)).reason, 'round-pause', 'no bot action in the pause')
  const end = replacedOnTurn(2, 304)
  const endCommand = botActOf(end.table.state)
  end.table.leave(end.table.state.playerOrder.find((id) => id !== end.mover)!)
  eq(end.table.state.phase, 'finished')
  eq(rejected(system(end.table.state, endCommand, end.table.now + 10_000)).reason, 'match-finished', 'no bot action after the end')
})

// ── [6] Целият ход в един преход ───────────────────────────────────────────

check('[6] bot-act довършва целия ход в един преход срещу независим оракул: тегления, изчерпване, автоматични пасове, последователни ботове, връщане към същия бот', () => {
  const found = new Map<string, number>()
  const note = (category: string): void => { found.set(category, (found.get(category) ?? 0) + 1) }
  let compared = 0
  let maxDraws = 0
  for (let seed = 1; seed <= 90; seed += 1) {
    const n = seed % 3 === 0 ? 4 : 2
    const table = new Table(n, 400 + seed, { targetScore: n === 2 ? 40 : 60 })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 4000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      if (state.phase === 'round-pause') { table.nextRound(); continue }
      if (state.timing!.kind === 'deal') { table.dealDone(); continue }
      const due = getDominoNextDueAction(state)!
      if (due.kind === 'turn-timeout') {
        // Хората често изпускат хода → много места под бот.
        if (rng() < 0.6) table.timeout(Math.floor(rng() * 500))
        else table.take(client(state, gameCommand(state, rng), state.updatedAt + 1 + Math.floor(rng() * 1000)), 'move')
        continue
      }
      const mover = state.round.currentPlayerId!
      const at = Math.max(state.updatedAt, due.dueAt) + (rng() < 0.5 ? 0 : Math.floor(rng() * 400))
      const result = table.take(system(state, due.command, at), 'bot-act')
      const after = result.state
      // Целият ход: нов ход, пауза или край; само действия на мястото на ход.
      ok(after.phase !== 'round-active' || after.round.roundNo !== state.round.roundNo || after.round.turnSeq > state.round.turnSeq, 'the turn is finished')
      ok(result.events.every((event) => !((event.type === 'tile-drawn' || event.type === 'tile-placed') && event.playerId !== mover)), 'nobody else plays in this transition')
      const actions = moverActions(result.events, mover, state.round.turnSeq)
      eq(actions, oracleFallback(state.round, mover), 'the fallback move (independent oracle)')
      compared += 1
      maxDraws = Math.max(maxDraws, actions.draws.length)
      if (actions.draws.length >= 2) note('multi-draw')
      if (actions.draws.length >= 1 && actions.placed !== null) note('draw-then-place')
      if (actions.passed && actions.draws.length > 0) note('exhaust-pass')
      if (actions.passed && actions.draws.length === 0) note('pass')
      if (after.phase === 'round-active' && after.round.roundNo === state.round.roundNo) {
        const timing = turnTiming(after)
        eq([timing.turnSeq, timing.startedAt], [after.round.turnSeq, at], 'the deadline belongs to the player who acts next')
        if (after.round.turnSeq - state.round.turnSeq >= 2) note('auto-passes')
        const next = after.round.currentPlayerId!
        if (after.control[next] === 'bot') {
          // Следващият ход на бот: свой срок от сега; не е игран в този преход.
          eq(timing.botActionAt, oracleBotAt(after, at), 'a consecutive bot turn gets its own delay')
          eq(after.round.step, 0, 'the next bot turn is not played here')
          eq(rejected(system(after, getDominoNextDueAction(after)!.command, at)).reason, 'too-early', 'and waits for its deadline')
          note(next === mover ? 'returns-to-same-bot' : 'consecutive-bots')
        } else eq(timing.botActionAt, null, 'a human turn has no bot deadline')
      }
      if (result.events.some((event) => event.type === 'round-ended' && event.reason === 'blocked')) note('blocked')
      if (result.events.some((event) => event.type === 'round-ended' && event.reason === 'domino')) note('domino')
      if (after.phase === 'finished') note('match-end')
    }
  }
  for (const category of ['multi-draw', 'draw-then-place', 'exhaust-pass', 'auto-passes', 'consecutive-bots', 'returns-to-same-bot', 'blocked', 'domino', 'match-end']) ok(found.has(category), `a bot-act of kind ${category} was found`)
  console.log(`        bot-act срещу оракула: ${compared}; най-много тегления в един ход: ${maxDraws}; видове: ${[...found.entries()].map(([key, count]) => `${key} ${count}`).join(', ')}`)
})

// ── [7] Стратегията ────────────────────────────────────────────────────────

check('[7] стратегията идва само от доверената системна среда (bot-act); невалидна → резервен ход; невалидна среда → грешка на сървъра', () => {
  let differed = 0
  let calls = 0
  for (let seed = 1; seed <= 30; seed += 1) {
    const { table, mover } = replacedOnTurn(seed % 2 === 0 ? 4 : 2, 500 + seed)
    const state = table.state
    const due = getDominoNextDueAction(state)!
    const at = botAt(state)
    const reference = canon(accepted(system(state, due.command, at)))
    for (const garbage of [() => null, () => ({ action: 'pass' }), () => { throw new Error('boom') }, () => ({ action: 'place', tile: 99 })] as DominoBotStrategy[]) {
      eq(canon(accepted(system(state, due.command, at, { botStrategy: garbage }))), reference, 'an invalid decision → the fallback move')
    }
    const seen: string[] = []
    const last: DominoBotStrategy = (view) => {
      calls += 1
      seen.push(view.viewer.playerId!)
      const moves = view.own!.actions.moves
      if (moves.length > 0) { const move = moves[moves.length - 1]!; return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end } }
      const slots = view.own!.actions.draw!.slotIds
      return { action: 'draw', slotId: slots[slots.length - 1]! }
    }
    const result = accepted(system(state, due.command, at, { botStrategy: last }))
    valid(result.state, 'strategy')
    ok(seen.length >= 1 && seen.every((id) => id === mover), 'the strategy sees only the seat on turn')
    if (canon(result) !== reference) differed += 1
    for (const bad of [5, 'x', {}, null, []]) throwsEngine(() => system(state, due.command, at, { botStrategy: bad as never }), 'invalid-input', `env.botStrategy ${String(bad)}`)
    // Клиентът не подава стратегия: поле в командата е неправилна форма.
    eq(rejected(system(state, { ...due.command, botStrategy: 'x' }, at)).reason, 'malformed-command')
  }
  ok(differed >= 5 && calls >= 30, `${differed} matches where the strategy changed the outcome; ${calls} calls`)
})

// ── [8] Връщане срещу bot-act ──────────────────────────────────────────────

check('[8] връщане срещу bot-act — и двата реда: преди срока на бота, между срока на бота и човешкия срок, след действието на бота', () => {
  let cases = 0
  for (let seed = 1; seed <= 20; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const { table, mover } = replacedOnTurn(n, 600 + seed)
    const state = table.state
    const timing = turnTiming(state)
    const scheduled = getDominoNextDueAction(state)!.command
    // (а) Връщане преди срока на бота; (б) между срока на бота (ботът закъснява) и човешкия срок.
    for (const at of [timing.botActionAt! - 1, timing.botActionAt!, timing.deadlineAt - 1]) {
      if (at < state.updatedAt) continue
      const back = accepted(client(state, resumeOf(state, mover), at, mover))
      eq(back.events, [{ type: 'control-changed', playerId: mover, control: 'human', reason: 'resume' }])
      const after = back.state
      eq(after.timing, { ...timing, botActionAt: null }, 'the human deadline is kept; the bot action is cancelled')
      eq([after.control[mover], after.controlEpoch[mover]], ['human', state.controlEpoch[mover]! + 1])
      eq(rejected(system(after, scheduled, Math.max(at, timing.botActionAt!))).reason, 'stale-command', 'the scheduled bot action is stale (generation)')
      const due = getDominoNextDueAction(after)!
      eq([due.kind, due.dueAt], ['turn-timeout', timing.deadlineAt], 'exactly one due action: the human timeout at the same deadline')
      accepted(client(after, gameCommand(after, makeRng(seed)), timing.deadlineAt - 1), 'the human plays in the last millisecond')
      eq(rejected(client(after, gameCommand(after, makeRng(seed)), timing.deadlineAt)).reason, 'turn-expired')
      cases += 1
    }
    // (в) bot-act първо, после връщане: върху новото състояние.
    const acted = accepted(system(state, scheduled, timing.botActionAt!)).state
    eq(acted.control[mover], 'bot', 'the bot acted: the seat is still under the bot')
    const later = client(acted, resumeOf(acted, mover), timing.botActionAt! + 1, mover)
    if (acted.phase === 'finished') eq(rejected(later).reason, 'match-finished')
    else {
      const back = accepted(later).state
      eq([back.control[mover], back.controlEpoch[mover]], ['human', state.controlEpoch[mover]! + 1], 'resume after the bot action: the next turns are human')
      if (onTurn(back, mover)) eq(turnTiming(back).botActionAt, null, 'the turn returned to the seat: the new bot deadline is cancelled')
      else ok(back.timing === null || back.timing.kind !== 'turn' || canon(back.timing) === canon(acted.timing), 'the turn of somebody else is untouched')
    }
    // Повторно подаден остарял bot-act след връщане и после ново поемане — пак остарял (поколението расте).
    const back = accepted(client(state, resumeOf(state, mover), state.updatedAt + 1, mover)).state
    const retaken = accepted(system(back, timeoutOf(back), timing.deadlineAt)).state
    eq(rejected(system(retaken, scheduled, timing.deadlineAt + 1)).reason, phaseReason(retaken), 'an old bot action never applies to a later control')
  }
  ok(cases >= 50, `${cases} resume-before-bot cases`)
})

// ── [9] Отложено връщане ───────────────────────────────────────────────────

check('[9] отложено връщане: заявка без нов срок; bot-act дължимо веднага; повторена заявка; довършване; победа на бота; последен останал; напускане отменя', () => {
  let completions = 0
  let roundWins = 0
  let matchWins = 0
  for (let seed = 1; seed <= 40; seed += 1) {
    const n = seed % 2 === 0 ? 4 : 2
    const lateBy = seed % 4 === 0 ? 0 : seed * 61
    const { table, mover, before } = deferred(n, 700 + seed, lateBy)
    const state = table.state
    const timing = turnTiming(state)
    const deadline = turnTiming(before).deadlineAt
    eq(timing, { ...turnTiming(before), resumeRequestedAt: deadline + lateBy }, 'only the request is recorded: no new deadline')
    eq([state.control[mover], state.controlEpoch[mover]], ['bot', before.controlEpoch[mover]], 'the bot keeps the control')
    const due = getDominoNextDueAction(state)!
    eq([due.kind, due.dueAt], ['bot-act', turnTiming(before).botActionAt], 'the completion is due at once (no new deadline, no 1–2 s)')
    ok(due.dueAt <= state.updatedAt, 'already due')
    // Повторената заявка няма ефект; човешки ход няма; изгледът казва, че връщането е отложено.
    eq(rejected(client(state, resumeOf(state, mover), state.updatedAt + 1, mover)).reason, 'resume-pending')
    eq(rejected(client(state, resumeOf(state, mover, { controlEpoch: state.controlEpoch[mover]! + 1 }), state.updatedAt + 1, mover)).reason, 'future-command')
    eq(rejected(client(state, gameCommand(state, makeRng(seed)), state.updatedAt + 1)).reason, 'bot-controlled')
    const entry = listDominoMatchPlayers(state).find((player) => player.playerId === mover)!
    eq([entry.canResume, entry.resumePending], [false, true])
    // Довършване от бота.
    const result = accepted(system(state, due.command, state.updatedAt))
    valid(result.state, 'completion')
    const after = result.state
    eq(moverActions(result.events, mover, state.round.turnSeq), oracleFallback(state.round, mover), 'the bot finished the turn')
    ok(!result.events.some((event) => event.type === 'turn-expired' || (event.type === 'control-changed' && event.control === 'bot')), 'no new takeover')
    if (after.phase === 'finished') {
      eq([after.control[mover], after.controlEpoch[mover], after.timing], ['bot', state.controlEpoch[mover], null], 'the match ended: the control at finalization stays')
      if (after.result!.winnerId === mover) matchWins += 1
    } else {
      const changes = result.events.filter((event) => event.type === 'control-changed')
      eq(changes, [{ type: 'control-changed', playerId: mover, control: 'human', reason: 'resume' }], 'then the human controls the seat')
      eq([after.control[mover], after.controlEpoch[mover]], ['human', state.controlEpoch[mover]! + 1])
      ok(after.timing!.kind !== 'turn' || turnTiming(after).resumeRequestedAt === null, 'the request does not carry into the next turn')
      if (after.phase === 'round-pause' && after.lastRoundAward!.playerId === mover) roundWins += 1
      if (onTurn(after, mover)) eq(turnTiming(after).botActionAt, null, 'the turn returned to the seat: a human turn')
      completions += 1
    }
    // Последен останал по време на отложено връщане (двама): другият напуска → чакащият печели, управлението остава при финализирането.
    if (n === 2) {
      const other = state.playerOrder.find((id) => id !== mover)!
      const last = accepted(client(state, leaveOf(state, other), state.updatedAt + 1, other)).state
      eq([last.phase, last.result, last.control[mover], last.timing], ['finished', { winnerId: mover, reason: 'last-remaining', winnerControlledByBot: true }, 'bot', null])
      eq(getDominoNextDueAction(last), null, 'no deadline after finalization')
    }
    // Напускане отменя заявката; bot-act със същата идентичност довършва хода; управлението остава у бота.
    const left = accepted(client(state, leaveOf(state, mover), state.updatedAt + 2, mover)).state
    if (left.phase === 'round-active') {
      eq(turnTiming(left), { ...timing, resumeRequestedAt: null }, 'the departure cancels the request; the bot deadline is the same')
      const done = accepted(system(left, due.command, state.updatedAt + 3)).state
      eq(done.control[mover], 'bot', 'no human control after the departure')
      ok(!JSON.stringify(projectDominoMatchEvents(accepted(system(left, due.command, state.updatedAt + 3)).events, null, done)).includes('"resume"'), 'no resume event')
    }
    // И двата реда: заявка → bot-act и bot-act → връщане дават едно и също състояние.
    const actFirst = accepted(system(before, getDominoNextDueAction(before)!.command, deadline + lateBy)).state
    const thenResume = client(actFirst, resumeOf(actFirst, mover), deadline + lateBy, mover)
    const deferredPath = accepted(system(state, due.command, deadline + lateBy)).state
    if (actFirst.phase === 'finished') eq(canon(actFirst), canon(deferredPath), 'both orders: the same end')
    else eq(canon(accepted(thenResume).state), canon(deferredPath), 'both orders reach the same state')
  }
  ok(completions >= 20, `${completions} deferred resumes completed; ${roundWins} rounds and ${matchWins} matches won by the bot meanwhile`)
  // Победа на мача по време на отложено връщане (целенасочено търсене с ниска цел).
  let finishedAsBot = 0
  for (let seed = 1; seed <= 200 && finishedAsBot < 3; seed += 1) {
    const table = new Table(2, 800 + seed, { targetScore: 1 })
    table.dealDone()
    const mover = table.state.round.currentPlayerId!
    table.timeout()
    // При всеки следващ ход на заместения: отложено връщане (встрани) и довършване; търси се ходът, с който ботът печели мача.
    for (let guard = 0; guard < 300 && table.state.phase === 'round-active'; guard += 1) {
      const s = table.state
      if (onTurn(s, mover) && s.control[mover] === 'bot') {
        const pending = accepted(client(s, resumeOf(s, mover), turnTiming(s).deadlineAt + 5, mover)).state
        const end = accepted(system(pending, getDominoNextDueAction(pending)!.command, pending.updatedAt)).state
        if (end.phase === 'finished' && end.result!.winnerId === mover) {
          eq([end.control[mover], end.controlEpoch[mover], end.result!.reason], ['bot', s.controlEpoch[mover], 'target'], 'the bot won the match during the deferred resume: the control stays bot')
          eq(createDominoMatchView(end, mover).players.find((player) => player.playerId === mover)!.resumePending, false, 'no pending request after the end')
          eq(getDominoNextDueAction(end), null)
          finishedAsBot += 1
          break
        }
      }
      if (s.timing!.kind === 'deal') table.dealDone()
      else table.play(3)
    }
  }
  ok(finishedAsBot >= 1, `${finishedAsBot} matches won by the bot during a deferred resume`)
})

// ── [10] Без удължаване ────────────────────────────────────────────────────

check('[10] без удължаване на срока на бота при смяна на статус и действия на други; човек, напуснал в своя ход → срок от момента на напускането', () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const { table, mover } = replacedOnTurn(4, 900 + seed)
    const state = table.state
    const at = botAt(state)
    const others = state.playerOrder.filter((id) => id !== mover)
    // Заместеният напуска в своя ход: срокът на бота е същият.
    const left = accepted(client(state, leaveOf(state, mover), state.updatedAt + 3, mover)).state
    eq(botAt(left), at, 'the departure of a replaced seat keeps the bot deadline')
    eq(getDominoNextDueAction(left)!.dueAt, at)
    // Друг играч напуска или се връща (извън своя ход): срокът на бота е същият.
    const otherLeft = accepted(client(state, leaveOf(state, others[0]!), state.updatedAt + 4, others[0]!)).state
    eq(otherLeft.phase === 'round-active' ? botAt(otherLeft) : at, at, 'the departure of somebody else keeps it')
    // Целият ход на бота (теглене до ход и поставяне) е един преход (Етап 3Д): следващият ход на бот получава свой срок 1–2 s от този момент.
    const done = accepted(system(state, botActOf(state), at, { botStrategy: randomViewStrategy(makeRng(seed)) })).state
    ok(done.phase !== 'round-active' || done.round.turnSeq > state.round.turnSeq, 'a bot turn is never left half-done')
    if (done.phase === 'round-active' && done.timing !== null && done.timing.kind === 'turn' && done.timing.botActionAt !== null) {
      const delay = done.timing.botActionAt - at
      ok(delay >= DOMINO_BOT_DELAY_MIN_MS && delay <= DOMINO_BOT_DELAY_MAX_MS, 'the next bot turn has its own delay')
    }
  }
  // Човек, напуснал в своя ход: срокът на бота е от момента на напускането (1000–2000 ms), човешкият срок не се пипа.
  for (let seed = 1; seed <= 20; seed += 1) {
    const table = new Table(4, 950 + seed)
    table.dealDone()
    const state = table.state
    const mover = state.round.currentPlayerId!
    const leaveAt = state.updatedAt + 1 + seed * 97
    const left = accepted(client(state, leaveOf(state, mover), leaveAt, mover)).state
    eq(turnTiming(left), { ...turnTiming(state), botActionAt: oracleBotAt(left, leaveAt) }, 'a bot deadline from the departure')
    eq(rejected(system(left, botActOf(left), leaveAt + 999)).reason, 'too-early', 'the bot reacts 1–2 s after the departure')
    accepted(system(left, botActOf(left), botAt(left)), 'the bot acts at its deadline')
    // Човек напуска извън своя ход: срок на бота няма, докато не дойде редът му.
    const off = state.playerOrder.find((id) => id !== mover)!
    const offLeft = accepted(client(state, leaveOf(state, off), leaveAt, off)).state
    eq(turnTiming(offLeft), turnTiming(state), 'the turn of somebody else keeps its deadlines')
  }
})

// ── [11] Раздаване, пауза, нов рунд ────────────────────────────────────────

check('[11] раздаване, пауза, нов рунд: без действие на бота; бот след deal-end — от този момент; управлението между рундовете; елиминирани и пасове', () => {
  let botStarts = 0
  for (let seed = 1; seed <= 30; seed += 1) {
    const table = new Table(4, 1000 + seed)
    const starter = table.state.round.currentPlayerId!
    // Първият ход след раздаването е на напуснал: срок на бота от deal-end.
    table.leave(starter, 100)
    eq(getDominoNextDueAction(table.state)!.kind, 'deal-end', 'during the deal only deal-end is due')
    const dealEndAt = (table.state.timing as { endsAt: number }).endsAt + (seed % 3) * 250
    const ended = accepted(system(table.state, { type: 'deal-end', matchId: table.state.matchId, roundNo: 1 }, dealEndAt))
    const timing = turnTiming(ended.state)
    eq(timing.botActionAt, oracleBotAt(ended.state, dealEndAt), 'a bot after deal-end is scheduled from that moment')
    eq(ended.events, [{ type: 'deal-ended', roundNo: 1, turnSeq: ended.state.round.turnSeq, playerId: starter, deadlineAt: null }], 'the public event shows no human deadline for a bot turn')
    botStarts += 1
  }
  // Управлението се пази между рундовете; в паузата няма действие на бота; в новия рунд — нов срок от deal-end.
  let carried = 0
  for (let seed = 1; seed <= 12; seed += 1) {
    const table = new Table(4, 1100 + seed)
    table.dealDone()
    const first = table.state.round.currentPlayerId!
    table.timeout()
    const leaver = table.state.playerOrder.find((id) => id !== first)!
    table.leave(leaver)
    table.until((s) => s.phase === 'round-pause')
    if (table.state.phase !== 'round-pause') continue
    eq(getDominoNextDueAction(table.state)!.kind, 'start-next-round', 'only the start is due in the pause')
    eq(table.state.statuses[leaver], 'eliminated')
    table.nextRound()
    eq(table.state.control[first], 'bot', 'the control survives the new round')
    ok(!table.state.round.playerOrder.includes(leaver), 'an eliminated player is not in the round (never a bot deadline)')
    table.dealDone()
    // Всеки ход в новия рунд: срок на бота точно за местата под бот, никога за елиминиран.
    for (let guard = 0; guard < 400 && (table.state as DominoMatchState).phase === 'round-active' && table.state.roundNo === 2; guard += 1) {
      const s = table.state
      const t = turnTiming(s)
      const player = s.round.currentPlayerId!
      ok(player !== leaver, 'no turn for an eliminated player')
      eq(t.botActionAt === null, s.control[player] === 'human', 'a bot deadline exactly for seats under the bot')
      if (t.botActionAt !== null && s.controlEpoch[player]! % 2 === 1 && s.statuses[player] === 'active') eq(t.botActionAt, oracleBotAt(s, t.startedAt))
      table.play(5)
    }
    carried += 1
  }
  ok(botStarts === 30 && carried >= 8, `${botStarts} bot starts after the deal, ${carried} rounds carried`)
})

// ── [12] Точно едно дължимо действие ───────────────────────────────────────

check('[12] точно едно дължимо действие във всяка активна фаза (deal-end / turn-timeout / bot-act / start-next-round), нищо след края; срокът е записаният', () => {
  const counts: Record<string, number> = {}
  for (let seed = 1; seed <= 24; seed += 1) {
    const table = new Table(seed % 2 === 0 ? 4 : 2, 1200 + seed, { targetScore: 60 })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      const due = getDominoNextDueAction(state)
      if (due === null) throw new Error('an active phase without a due action')
      counts[due.kind] = (counts[due.kind] ?? 0) + 1
      const timing = state.timing!
      const expected = timing.kind === 'deal' ? ['deal-end', timing.endsAt] : timing.kind === 'pause' ? ['start-next-round', timing.endsAt]
        : timing.botActionAt !== null ? ['bot-act', timing.botActionAt] : ['turn-timeout', timing.deadlineAt]
      eq([due.kind, due.dueAt], expected, 'the due action is read from the state')
      if (timing.kind === 'turn') eq(due.kind === 'bot-act', state.control[state.round.currentPlayerId!] === 'bot', 'bot-act exactly for a seat under the bot')
      if (state.phase === 'round-pause') table.nextRound()
      else if (timing.kind === 'deal') table.dealDone()
      else if (due.kind === 'turn-timeout' && rng() < 0.15) table.timeout()
      else if (due.kind === 'bot-act' && state.statuses[state.round.currentPlayerId!] === 'active' && timing.kind === 'turn' && timing.resumeRequestedAt === null && rng() < 0.2) table.resume(state.round.currentPlayerId!)
      else table.play(3)
    }
    if (table.state.phase === 'finished') { eq([getDominoNextDueAction(table.state), table.state.timing], [null, null], 'nothing after the end'); counts.finished = (counts.finished ?? 0) + 1 }
  }
  for (const kind of ['deal-end', 'turn-timeout', 'bot-act', 'start-next-round', 'finished']) ok((counts[kind] ?? 0) > 0, `${kind} seen`)
  // Срокът не се преизчислява: getDominoNextDueAction не вика производната функция.
  const source = readFileSync(resolve(__dirname, '../src/games/domino/engine/dominoMatchCommands.ts'), 'utf8')
  const from = source.indexOf('export function getDominoNextDueAction')
  const body = source.slice(from, from + source.slice(from).search(/\r?\n\}\r?\n/))
  ok(body.length > 100 && !/deriveDominoBotDelayMs|botActionAtFrom|botSeed/.test(body), 'getDominoNextDueAction reads the stored deadline')
  console.log(`        дължими действия: ${Object.entries(counts).map(([key, count]) => `${key} ${count}`).join(', ')}`)
})

// ── [13] JSON и повредени състояния ────────────────────────────────────────

check('[13] JSON: семето, срокът на бота и заявката се пазят точно; повредени състояния → точният код; всички входове отказват', () => {
  const replaced = replacedOnTurn(4, 1300)
  const pending = deferred(4, 1300).table.state
  const leaverState = accepted(client(replaced.table.state, leaveOf(replaced.table.state, replaced.mover), replaced.table.now + 1, replaced.mover)).state
  const humanTable = new Table(2, 1301)
  humanTable.dealDone()
  const human = humanTable.state
  for (const [name, state] of [['replaced', replaced.table.state], ['pending', pending], ['leaver', leaverState], ['human', human]] as const) {
    const restored = json(state)
    eq(canon(restored), canon(state), `${name}: JSON`)
    eq(findDominoMatchViolations(restored), [], `${name}: valid after JSON`)
    const due = getDominoNextDueAction(state)!
    eq(canon(getDominoNextDueAction(restored)), canon(due), `${name}: the same due action`)
    const at = Math.max(due.dueAt, state.updatedAt)
    eq(canon(system(restored, due.command, at)), canon(system(state, due.command, at)), `${name}: the same continuation`)
  }
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => { const copy = json(state) as Loose; edit(copy); return copy }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }
  const rep = replaced.table.state
  for (const bad of [undefined, null, 5, '', 'ABCDEF0123456789ABCDEF0123456789', '0'.repeat(31), '0'.repeat(33), 'g'.repeat(32)]) {
    expectCode(mutate(human, (s) => { if (bad === undefined) delete s.botSeed; else s.botSeed = bad }), 'match-structure', `botSeed ${String(bad)}`)
  }
  // Друго валидно семе при ход на бот: срокът вече не е изводим → match-timing (ако закъснението се различава — проверено с оракула).
  const otherSeed = createDominoMatchSeed(seeded(31337))
  if (oracleDelay(otherSeed, rep.round.roundNo, rep.round.turnSeq, replaced.mover) !== oracleDelay(rep.botSeed, rep.round.roundNo, rep.round.turnSeq, replaced.mover)) {
    expectCode(mutate(rep, (s) => { s.botSeed = otherSeed }), 'match-timing', 'another seed changes the derived deadline')
  }
  expectCode(mutate(rep, (s) => { s.timing.botActionAt += 1 }), 'match-timing', 'a bot deadline one ms later')
  expectCode(mutate(rep, (s) => { s.timing.botActionAt -= 1 }), 'match-timing', 'a bot deadline one ms earlier')
  expectCode(mutate(rep, (s) => { s.timing.botActionAt = null }), 'match-timing', 'a seat under the bot without a bot deadline')
  expectCode(mutate(rep, (s) => { s.timing.botActionAt = 'x' }), 'match-timing', 'a bot deadline of the wrong type')
  expectCode(mutate(human, (s) => { s.timing.botActionAt = s.timing.startedAt + 1500 }), 'match-timing', 'a bot deadline for a human seat')
  expectCode(mutate(human, (s) => { s.timing.resumeRequestedAt = s.timing.deadlineAt; s.updatedAt = s.timing.deadlineAt }), 'match-timing', 'a request for a human seat')
  expectCode(mutate(leaverState, (s) => { s.timing.resumeRequestedAt = s.timing.deadlineAt; s.updatedAt = s.timing.deadlineAt }), 'match-timing', 'a request of a leaver')
  expectCode(mutate(leaverState, (s) => { s.timing.botActionAt = s.timing.startedAt + 999 }), 'match-timing', 'a leaver deadline before start + delay')
  expectCode(mutate(leaverState, (s) => { s.timing.botActionAt = s.updatedAt + 2001 }), 'match-timing', 'a leaver deadline after the last transition + delay')
  expectCode(mutate(pending, (s) => { s.timing.resumeRequestedAt = s.timing.deadlineAt - 1 }), 'match-timing', 'a request before the human deadline')
  expectCode(mutate(pending, (s) => { s.timing.resumeRequestedAt = s.updatedAt + 1 }), 'match-timing', 'a request after the last transition')
  expectCode(mutate(pending, (s) => { s.timing.resumeRequestedAt = 'x' }), 'match-timing', 'a request of the wrong type')
  expectCode(mutate(pending, (s) => { delete s.timing.resumeRequestedAt }), 'match-timing', 'a missing request field')
  expectCode(mutate(pending, (s) => { s.timing.expiredAt = null }), 'match-timing', 'the removed field of Stage 3B is not accepted')
  expectCode(mutate(pending, (s) => { s.control[replaced.mover] = 'human'; s.controlEpoch[replaced.mover] += 1 }), 'match-timing', 'a request under human control')
  // Всички входове отказват повредено състояние.
  const corrupt = mutate(rep, (s) => { s.timing.botActionAt += 1 }) as DominoMatchState
  throwsEngine(() => getDominoNextDueAction(corrupt), 'invariant-violation', 'due action')
  throwsEngine(() => system(corrupt, botActOf(rep), botAt(rep) + 1), 'invariant-violation', 'system entry (bot-act)')
  throwsEngine(() => client(corrupt, resumeOf(rep, replaced.mover), rep.updatedAt + 1, replaced.mover), 'invariant-violation', 'client entry (resume)')
  throwsEngine(() => createDominoMatchView(corrupt, replaced.mover), 'invariant-violation', 'view')
  throwsEngine(() => getTestBotTurn(corrupt), 'invariant-violation', 'bot turn')
})

// ── [14] Защитени изгледи ──────────────────────────────────────────────────

check('[14] изгледи: ход на човек / ход на бот / раздаване / пауза / край; неизползваният човешки срок не е срок на бота; без течове', () => {
  const table = new Table(4, 1400, { turnSeconds: 10, dealMs: 1500 })
  const views: Array<[string, DominoMatchState]> = [['deal', table.state]]
  table.dealDone()
  views.push(['human-turn', table.state])
  const replaced = replacedOnTurn(4, 1401, { turnSeconds: 10 })
  views.push(['bot-turn (replaced)', replaced.table.state])
  const pending = deferred(4, 1401, 40, { turnSeconds: 10 })
  views.push(['bot-turn (deferred)', pending.table.state])
  views.push(['bot-turn (leaver)', accepted(client(replaced.table.state, leaveOf(replaced.table.state, replaced.mover), replaced.table.now + 1, replaced.mover)).state])
  table.until((s) => s.phase === 'round-pause')
  views.push(['pause', table.state])
  const end = replacedOnTurn(2, 1402)
  end.table.leave(end.table.state.playerOrder.find((id) => id !== end.mover)!)
  views.push(['finished', end.table.state])
  const kinds: string[] = []
  for (const [name, state] of views) {
    const reference = createDominoMatchView(state, null)
    const timing = state.timing
    if (timing === null) eq(reference.timing, null, `${name}: no deadline after the end`)
    else if (timing.kind === 'turn') {
      const player = state.round.currentPlayerId!
      if (timing.botActionAt === null) eq(reference.timing, { kind: 'human-turn', roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId: player, startedAt: timing.startedAt, deadlineAt: timing.deadlineAt })
      else {
        eq(reference.timing, { kind: 'bot-turn', roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId: player, startedAt: timing.startedAt, resumeBefore: state.statuses[player] === 'active' ? timing.deadlineAt : null, resumePending: timing.resumeRequestedAt !== null })
        ok(!Object.keys(reference.timing!).includes('deadlineAt'), `${name}: the unused human deadline is not shown as a bot deadline`)
        eq(turnTiming(state).deadlineAt, timing.startedAt + 10_000, `${name}: the original human deadline is kept in the state`)
      }
    } else eq(reference.timing, { kind: timing.kind, roundNo: timing.roundNo, startedAt: timing.startedAt, endsAt: timing.endsAt })
    kinds.push(reference.timing === null ? 'finished' : reference.timing.kind)
    for (const viewer of [...state.playerOrder, 'stranger']) {
      const view = createDominoMatchView(state, viewer)
      eq(canon(view.timing), canon(reference.timing), `${name}: the same timing for ${viewer}`)
      eq(canon(view.players), canon(reference.players), `${name}: the same public player data for ${viewer}`)
      const text = JSON.stringify(view)
      ok(!['botActionAt', 'resumeRequestedAt', 'botSeed', 'updatedAt', state.botSeed].some((secret) => text.includes(secret)), `${name}: no internal field in the view of ${viewer}`)
      if (timing !== null && timing.kind === 'turn' && timing.botActionAt !== null) ok(!text.includes(String(timing.botActionAt)), `${name}: the bot deadline is not shown`)
    }
  }
  eq(kinds, ['deal', 'human-turn', 'bot-turn', 'bot-turn', 'bot-turn', 'pause', 'finished'])
  // Заместеният знае дали връщането е незабавно (преди resumeBefore) или отложено.
  const mover = replaced.mover
  const repView = createDominoMatchView(replaced.table.state, mover)
  eq(repView.players.find((player) => player.playerId === mover)!.canResume, true)
  eq(repView.players.find((player) => player.playerId === mover)!.resumePending, false)
  eq(repView.round.own!.actions, { moves: [], draw: null }, 'no human actions under the bot')
  const pendView = createDominoMatchView(pending.table.state, pending.mover)
  eq([pendView.players.find((player) => player.playerId === pending.mover)!.canResume, pendView.players.find((player) => player.playerId === pending.mover)!.resumePending], [false, true], 'the deferred resume is visible')
  // Събитието на заявката е публично и еднакво за всички.
  const resumed = accepted(client(replaced.table.state, resumeOf(replaced.table.state, mover), turnTiming(replaced.table.state).deadlineAt + 1, mover))
  eq(resumed.events, [{ type: 'resume-deferred', playerId: mover, roundNo: replaced.table.state.round.roundNo, turnSeq: replaced.table.state.round.turnSeq }])
  for (const viewer of [...replaced.table.state.playerOrder, null, 'stranger']) eq(projectDominoMatchEvents(resumed.events, viewer, resumed.state), resumed.events, 'resume-deferred is public')
})

// ── [15] Симулации срещу независим модел ────────────────────────────────────

type SimStats = {
  transitions: number; botActs: number; trustedActions: number; premature: number; staleBotActs: number; resumesBeforeBot: number; resumesAfterBotDeadline: number
  deferred: number; deferredCompleted: number; deferredEndedAsBot: number; deferredCancelled: number; repeatedRequests: number; takeovers: number; ownTurnLeaves: number
  consecutiveBots: number; maxBytes: number; endedBy: string; final: string
}

type SeatModel = { status: string; control: string; epoch: number }
type TimingModel =
  | { kind: 'none' }
  | { kind: 'deal'; startedAt: number; endsAt: number }
  | { kind: 'pause'; startedAt: number; endsAt: number }
  | { kind: 'turn'; turnSeq: number; startedAt: number; deadlineAt: number; botActionAt: number | null; resumeRequestedAt: number | null }

function simulate(n: 2 | 4, seed: number): SimStats {
  const rng = makeRng(seed * 17 + n)
  const random = seeded(seed)
  const turnSeconds = DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!
  const dealMs = 200 + Math.floor(rng() * 1200)
  const roundPauseMs = 1000 + Math.floor(rng() * 5000)
  let state = startDominoMatch({ matchId: `sim-${n}-${seed}`, playerIds: idsFor(n), random, seedSource: seeded(seed + 99), now: T0 + seed, turnSeconds, dealMs, roundPauseMs, targetScore: n === 2 ? 60 : 100 })
  let now = state.updatedAt
  const stat: SimStats = {
    transitions: 0, botActs: 0, trustedActions: 0, premature: 0, staleBotActs: 0, resumesBeforeBot: 0, resumesAfterBotDeadline: 0, deferred: 0, deferredCompleted: 0,
    deferredEndedAsBot: 0, deferredCancelled: 0, repeatedRequests: 0, takeovers: 0, ownTurnLeaves: 0, consecutiveBots: 0, maxBytes: bytesOf(state), endedBy: '', final: '',
  }
  // Независим модел: управление по място, отложено връщане, сроковете (с собствен оракул за закъснението).
  const seats: Record<string, SeatModel> = Object.fromEntries(idsFor(n).map((id) => [id, { status: 'active', control: 'human', epoch: 0 }]))
  let pending: string | null = null
  let model: TimingModel = { kind: 'deal', startedAt: now, endsAt: now + dealMs }
  const fail = (message: string): never => { throw new Error(`n=${n} seed=${seed}: ${message}`) }
  let drawModel = false // срокът на хода е общият срок за теглене (30 s), докато играчът трябва да тегли
  const newTurn = (at: number): TimingModel => {
    const player = state.round.currentPlayerId!
    drawModel = computeDominoTurnOptions(state.round).kind === 'draw'
    return { kind: 'turn', turnSeq: state.round.turnSeq, startedAt: at, deadlineAt: at + (drawModel ? 30_000 : turnSeconds * 1000), botActionAt: seats[player]!.control === 'bot' ? at + oracleDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, player) : null, resumeRequestedAt: null }
  }
  const take = (result: DominoMatchCommandResult, at: number, label: string, actor: string | null): Accepted => {
    if (result.status !== 'accepted') fail(`${label} rejected: ${result.reason}`)
    const previous = state
    const outcome = result as Accepted
    state = outcome.state
    now = at
    stat.transitions += 1
    if (state.updatedAt !== at) fail('updatedAt must be the time of the transition')
    if (findDominoMatchViolations(json(state)).length > 0) fail(`invariants after ${label}: ${canon(findDominoMatchViolations(json(state)))}`)
    // ── Модел на управлението.
    const previousModel = model
    const ownTurn = previousModel.kind === 'turn' && previous.round.currentPlayerId === actor
    if (label === 'takeover') { seats[actor!]!.control = 'bot'; seats[actor!]!.epoch += 1 }
    if (label === 'resume') {
      if (ownTurn && previousModel.kind === 'turn' && at >= previousModel.deadlineAt) pending = actor
      else { seats[actor!]!.control = 'human'; seats[actor!]!.epoch += 1 }
    }
    let wasHuman = false
    if (label === 'leave') {
      const seat = seats[actor!]!
      wasHuman = seat.control === 'human'
      if (wasHuman) { seat.control = 'bot'; seat.epoch += 1 }
      if (pending === actor) { pending = null; stat.deferredCancelled += 1 }
      seat.status = previous.phase === 'round-active' ? 'leaving' : 'eliminated'
      if (Object.values(seats).filter((entry) => entry.status === 'active').length === 1) for (const entry of Object.values(seats)) if (entry.status !== 'active') entry.status = 'eliminated'
    }
    for (const event of outcome.events) if (event.type === 'player-eliminated') seats[event.playerId]!.status = 'eliminated'
    const turnEnded = previous.phase === 'round-active' && previousModel.kind === 'turn' && label !== 'leave' && label !== 'resume'
      && (state.phase !== 'round-active' || state.round.roundNo !== previous.round.roundNo || state.round.turnSeq !== previous.round.turnSeq)
    if (pending !== null && (turnEnded || state.phase === 'finished')) {
      if (state.phase === 'finished') stat.deferredEndedAsBot += 1
      else { seats[pending]!.control = 'human'; seats[pending]!.epoch += 1; stat.deferredCompleted += 1 }
      pending = null
    }
    // ── Модел на сроковете.
    if (state.phase === 'finished') model = { kind: 'none' }
    else if (state.phase === 'round-pause') { if (previous.phase !== 'round-pause') model = { kind: 'pause', startedAt: at, endsAt: at + roundPauseMs } }
    else if (previous.phase === 'round-pause') model = { kind: 'deal', startedAt: at, endsAt: at + dealMs }
    else if (label === 'deal-end' || turnEnded) model = newTurn(at)
    else if (model.kind === 'turn' && label === 'resume' && ownTurn) model = pending === actor ? { ...model, resumeRequestedAt: at } : { ...model, botActionAt: null }
    else if (model.kind === 'turn' && label === 'leave' && ownTurn) {
      model = wasHuman ? { ...model, botActionAt: at + oracleDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, actor!) } : { ...model, resumeRequestedAt: null }
    }
    // Допустима изтеглена плочка в същия ход → пълно време за поставяне от момента на тегленето.
    if (model.kind === 'turn' && drawModel && state.phase === 'round-active' && model.turnSeq === state.round.turnSeq && computeDominoTurnOptions(state.round).kind !== 'draw') {
      model = { ...model, startedAt: at, deadlineAt: at + turnSeconds * 1000 }
      drawModel = false
    }
    // ── Сравнения.
    for (const id of idsFor(n)) {
      const expected = seats[id]!
      if (state.statuses[id] !== expected.status || state.control[id] !== expected.control || state.controlEpoch[id] !== expected.epoch) {
        fail(`control model differs for ${id} after ${label}: ${canon([state.statuses[id], state.control[id], state.controlEpoch[id]])} vs ${canon(expected)}`)
      }
    }
    const timing = state.timing
    const expectedTiming = model.kind === 'none' ? null
      : model.kind === 'deal' || model.kind === 'pause' ? { kind: model.kind, roundNo: state.round.roundNo, startedAt: model.startedAt, endsAt: model.endsAt }
        : { kind: 'turn', roundNo: state.round.roundNo, turnSeq: model.turnSeq, startedAt: model.startedAt, deadlineAt: model.deadlineAt, botActionAt: model.botActionAt, resumeRequestedAt: model.resumeRequestedAt }
    if (canon(timing) !== canon(expectedTiming)) fail(`timing ${canon(timing)} differs from the model ${canon(expectedTiming)} after ${label}`)
    // Точно едно дължимо действие — от модела.
    const due = getDominoNextDueAction(state)
    const expectedDue = model.kind === 'none' ? null : model.kind === 'deal' ? ['deal-end', model.endsAt] : model.kind === 'pause' ? ['start-next-round', model.endsAt]
      : model.botActionAt !== null ? ['bot-act', model.botActionAt] : ['turn-timeout', model.deadlineAt]
    if (canon(due === null ? null : [due.kind, due.dueAt]) !== canon(expectedDue)) fail(`due action ${canon(due && [due.kind, due.dueAt])} differs from the model ${canon(expectedDue)}`)
    if (label === 'bot-act' && state.phase === 'round-active' && state.round.roundNo === previous.round.roundNo && state.round.turnSeq === previous.round.turnSeq) fail('bot-act left the turn unfinished')
    if (label === 'bot-act' && model.kind === 'turn' && model.botActionAt !== null) stat.consecutiveBots += 1
    stat.maxBytes = Math.max(stat.maxBytes, bytesOf(state))
    return outcome
  }
  for (let guard = 0; guard < 200_000 && state.phase !== 'finished'; guard += 1) {
    const timing = state.timing!
    const due = getDominoNextDueAction(state)!
    if (timing.kind === 'deal' || timing.kind === 'pause') {
      const replacedIds = idsFor(n).filter((id) => state.statuses[id] === 'active' && state.control[id] === 'bot')
      if (replacedIds.length > 0 && rng() < 0.25) { const id = pick(replacedIds, rng); take(client(state, resumeOf(state, id), now + 1, id), now + 1, 'resume', id); continue }
      if (rng() < 0.2 && due.dueAt - 1 >= now) {
        const counter = countingRandom(seed)
        const early = system(state, due.command, due.dueAt - 1, { random: counter.source })
        if (early.status !== 'rejected' || early.reason !== 'too-early' || counter.calls() !== 0) fail('a premature system command must be refused without shuffling')
        stat.premature += 1
      }
      const at = Math.max(now, due.dueAt) + Math.floor(rng() * 300)
      take(system(state, due.command, at, { random }), at, timing.kind === 'deal' ? 'deal-end' : 'start', null)
      continue
    }
    const mover = state.round.currentPlayerId!
    const roll = rng()
    if (due.kind === 'bot-act') {
      const replaced = state.statuses[mover] === 'active'
      const requested = timing.resumeRequestedAt !== null
      if (requested && roll < 0.15) {
        const again = client(state, resumeOf(state, mover), now, mover)
        if (again.status !== 'rejected' || again.reason !== 'resume-pending') fail('a repeated request must be refused')
        stat.repeatedRequests += 1
      }
      if (replaced && !requested && roll < 0.25 && timing.deadlineAt > now + 2) {
        // Навреме: понякога преди срока на бота, понякога след него (закъснял runtime) — винаги преди човешкия срок.
        const before = rng() < 0.5 && timing.botActionAt! > now + 1
        const at = before ? now + 1 + Math.floor(rng() * (timing.botActionAt! - now - 1)) : Math.max(now, timing.botActionAt!) + Math.floor(rng() * Math.max(1, timing.deadlineAt - Math.max(now, timing.botActionAt!)))
        if (at >= timing.deadlineAt) continue
        take(client(state, resumeOf(state, mover), at, mover), at, 'resume', mover)
        if (at < timing.botActionAt!) stat.resumesBeforeBot += 1
        else stat.resumesAfterBotDeadline += 1
        const stale = system(state, due.command, Math.max(now, due.dueAt))
        if (stale.status !== 'rejected' || stale.reason !== 'stale-command') fail('the scheduled bot action must be stale after a resume')
        stat.staleBotActs += 1
        continue
      }
      if (replaced && !requested && roll >= 0.25 && roll < 0.33) {
        const at = Math.max(now, timing.deadlineAt) + Math.floor(rng() * 2500)
        take(client(state, resumeOf(state, mover), at, mover), at, 'resume', mover)
        stat.deferred += 1
        continue
      }
      if (replaced && roll >= 0.33 && roll < 0.35) { const at = now + 1 + Math.floor(rng() * 500); take(client(state, leaveOf(state, mover), at, mover), at, 'leave', mover); continue }
      if (roll >= 0.35 && roll < 0.38) {
        // Друг играч напуска или се връща (не удължава срока на бота).
        const others = idsFor(n).filter((id) => id !== mover && state.statuses[id] === 'active')
        if (others.length > 0) {
          const id = pick(others, rng)
          if (state.control[id] === 'bot') { take(client(state, resumeOf(state, id), now + 1, id), now + 1, 'resume', id); continue }
          if (others.length > 1 && rng() < 0.3) { take(client(state, leaveOf(state, id), now + 1, id), now + 1, 'leave', id); continue }
        }
      }
      if (due.dueAt - 1 >= now && rng() < 0.2) {
        const early = system(state, due.command, due.dueAt - 1)
        if (early.status !== 'rejected' || early.reason !== 'too-early') fail('a premature bot action must be refused')
        stat.premature += 1
      }
      const at = Math.max(now, due.dueAt) + (rng() < 0.5 ? 0 : Math.floor(rng() * 600))
      take(system(state, due.command, at), at, 'bot-act', mover)
      stat.botActs += 1
      const repeat = system(state, due.command, at)
      if (repeat.status !== 'rejected') fail('a repeated bot action must be refused')
      continue
    }
    // Ход на човек.
    if (roll < 0.1 || now >= timing.deadlineAt - 1) {
      const at = Math.max(now, timing.deadlineAt) + Math.floor(rng() * 1500)
      take(system(state, due.command, at), at, 'takeover', mover)
      stat.takeovers += 1
      continue
    }
    if (roll < 0.115) { take(client(state, leaveOf(state, mover), now + 1, mover), now + 1, 'leave', mover); stat.ownTurnLeaves += 1; continue }
    const at = Math.min(timing.deadlineAt - 1, Math.max(now, timing.startedAt + 1 + Math.floor(rng() * (turnSeconds * 1000 - 2))))
    take(client(state, gameCommand(state, rng), at), at, 'move', mover)
  }
  if (state.phase !== 'finished') fail('the match did not finish')
  if (getDominoNextDueAction(state) !== null || state.timing !== null) fail('an active deadline after the end')
  stat.endedBy = state.result!.reason
  stat.final = canon(state)
  return stat
}

check('[15] детерминирани симулации: 300 мача с двама и 300 с четирима срещу независим модел на сроковете и управлението; инварианти след всеки преход', () => {
  const all: SimStats[] = []
  for (const n of [2, 4] as const) {
    const results: SimStats[] = []
    for (let seed = 1; seed <= 300; seed += 1) results.push(simulate(n, seed))
    const sum = (key: keyof SimStats): number => results.reduce((total, r) => total + (r[key] as number), 0)
    ok(sum('botActs') > 1000 && sum('premature') > 200 && sum('staleBotActs') > 100 && sum('resumesBeforeBot') > 30 && sum('resumesAfterBotDeadline') > 30, `n=${n}: bot actions and resumes`)
    ok(sum('deferred') > 50 && sum('deferredCompleted') > 20 && sum('deferredCancelled') > 0 && sum('repeatedRequests') > 5 && sum('consecutiveBots') > 50, `n=${n}: deferred resumes (${sum('deferred')} / ${sum('deferredCompleted')} / ${sum('deferredCancelled')} / ${sum('deferredEndedAsBot')})`)
    console.log(`        ${n} играчи: мачове ${results.length}, преходи ${sum('transitions')}, bot-act ${sum('botActs')}, поемания ${sum('takeovers')}, преждевременни ${sum('premature')}, остарели bot-act ${sum('staleBotActs')}, връщания преди бота ${sum('resumesBeforeBot')} / след срока на бота ${sum('resumesAfterBotDeadline')}, отложени ${sum('deferred')} (довършени ${sum('deferredCompleted')}, край под бот ${sum('deferredEndedAsBot')}, отменени ${sum('deferredCancelled')}), повторени заявки ${sum('repeatedRequests')}, напускания в своя ход ${sum('ownTurnLeaves')}, последователни ходове на бот ${sum('consecutiveBots')}; край по цел ${results.filter((r) => r.endedBy === 'target').length}, последен останал ${results.filter((r) => r.endedBy === 'last-remaining').length}; най-голямо състояние ${Math.max(...results.map((r) => r.maxBytes))} байта`)
    all.push(...results)
  }
  // Детерминизъм: същите входове — същият мач.
  for (const [n, seed] of [[2, 7], [4, 11], [4, 250]] as const) eq(simulate(n, seed).final, all[(n === 2 ? 0 : 300) + seed - 1]!.final, `n=${n} seed=${seed}: deterministic`)
  eq(all.length, 600)
  console.log(`        общо: ${all.length} мача, ${all.reduce((s, r) => s + r.transitions, 0)} приети прехода, най-голямо състояние ${Math.max(...all.map((r) => r.maxBytes))} байта`)
})

// ── [16] Измервания ────────────────────────────────────────────────────────

function percentiles(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
  const fmt = (ms: number): string => (ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(3)} ms`)
  return `n=${sorted.length}; p50 ${fmt(at(50))}, p95 ${fmt(at(95))}, p99 ${fmt(at(99))}, max ${fmt(sorted[sorted.length - 1]!)}`
}

check('[16] измервания (локално, НЕ доказателство за VPS): human timeout, bot-act, най-тежкият ход на бота, getDominoNextDueAction, проверка на състоянието', () => {
  // Събиране на състояния: ходове на човек и на бот от много мачове.
  const humanTurns: DominoMatchState[] = []
  const botTurns: DominoMatchState[] = []
  const all: DominoMatchState[] = []
  for (let seed = 1; seed <= 40; seed += 1) {
    const table = new Table(seed % 2 === 0 ? 4 : 2, 1600 + seed, { targetScore: 80 })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
      const state = table.state
      all.push(state)
      if (state.phase === 'round-pause') { table.nextRound(); continue }
      if (state.timing!.kind === 'deal') { table.dealDone(); continue }
      const due = getDominoNextDueAction(state)!
      if (due.kind === 'turn-timeout') {
        humanTurns.push(state)
        if (rng() < 0.06) table.timeout()
        else table.play(5)
      } else {
        botTurns.push(state)
        table.play(5)
      }
    }
  }
  const time = (fn: () => unknown): number => { const t = performance.now(); fn(); return performance.now() - t }
  // Загрявка.
  for (let i = 0; i < 300; i += 1) { const s = humanTurns[i % humanTurns.length]!; system(s, timeoutOf(s), turnTiming(s).deadlineAt) }
  const timeoutSamples = humanTurns.map((s) => time(() => system(s, timeoutOf(s), turnTiming(s).deadlineAt)))
  const botNow = (s: DominoMatchState): number => Math.max(s.updatedAt, botAt(s))
  const botSamples = botTurns.map((s) => time(() => system(s, getDominoNextDueAction(s)!.command, botNow(s))))
  // Най-тежкият ход на бота: най-много тегления (по оракула), повторен многократно.
  const heaviest = [...botTurns].map((s) => ({ s, draws: oracleFallback(s.round, s.round.currentPlayerId!).draws.length })).sort((a, b) => b.draws - a.draws).slice(0, 10)
  const heavySamples: number[] = []
  for (const { s } of heaviest) for (let i = 0; i < 200; i += 1) heavySamples.push(time(() => system(s, getDominoNextDueAction(s)!.command, botNow(s))))
  const dueSamples = all.map((s) => time(() => getDominoNextDueAction(s)))
  const validateSamples = all.map((s) => time(() => findDominoMatchViolations(s)))
  ok(timeoutSamples.length > 300 && botSamples.length > 300, `${timeoutSamples.length} timeouts, ${botSamples.length} bot actions`)
  const maxBytes = Math.max(...all.map(bytesOf))
  console.log(`        human timeout (поемане + довършване): ${percentiles(timeoutSamples)}`)
  console.log(`        bot-act (цял ход): ${percentiles(botSamples)}`)
  console.log(`        най-тежкият ход на бота (${heaviest[0]!.draws} тегления; топ 10 × 200): ${percentiles(heavySamples)}`)
  console.log(`        getDominoNextDueAction: ${percentiles(dueSamples)}`)
  console.log(`        findDominoMatchViolations: ${percentiles(validateSamples)}`)
  console.log(`        най-голямо състояние в измерванията: ${maxBytes} байта (локално измерване, не е доказателство за VPS)`)
})

// ── [17] Изолация и документация ───────────────────────────────────────────

check('[17] модулите на 3Г са чиста логика (без часовник, таймери, мрежа, база, други игри); документацията описва Етап 3Г', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const present = readdirSync(engineDir)
  for (const file of ['dominoMatchCommands.ts', 'dominoMatch.ts', 'dominoMatchTiming.ts', 'dominoMatchView.ts', 'dominoMatchControl.ts', 'dominoMatchBot.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js') && present.includes(`${specifier.slice(2, -3)}.ts`)), `${file}: only local imports`)
    ok(!/\b(Date|performance|setTimeout|setInterval|setImmediate|process|console|WebSocket|sqlite|require|Math\.random)\b/.test(source.replace(/\/\/.*$/gm, '')), `${file}: no clock, timers, environment or I/O`)
  }
  const random = readFileSync(join(engineDir, 'dominoRandom.ts'), 'utf8')
  const randomImports = [...random.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
  ok(randomImports.every((specifier) => specifier === 'node:crypto' || specifier.startsWith('./')), 'dominoRandom.ts: only node:crypto')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3Г', 'botActionAt', 'bot-act', 'resumeRequestedAt', 'resume-deferred', 'resume-pending', 'not-bot-turn', 'botSeed', 'seedSource', 'отложено връщане', 'deriveDominoBotDelayMs', 'check:domino-engine-stage3d', 'human-turn', 'bot-turn']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3G (check:domino-engine-stage3d): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

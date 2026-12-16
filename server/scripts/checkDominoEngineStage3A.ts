/**
 * checkDominoEngineStage3A — Етап 3А на Домино: сигурност и разделяне на командните канали (чиста логика; без таймери и runtime).
 *
 *   [1]  D1: системната команда, изведена от клиента от публичните данни, се отказва на клиентския вход (във всяка фаза), а системният я приема
 *   [2]  Каналите: независима таблица „канал × команда × фаза“ — клиентски, системен и доверен бот не се смесват
 *   [3]  R1: команда за мач А (place, draw, leave, start-next-round, доверена на бот) не действа върху мач Б с еднакви участници и идентичност
 *   [4]  R2: доверен actorId — никой не играе, тегли или напуска от името на друг; невалиден контекст е грешка на сървъра
 *   [5]  R3: фабриката (state, decision) извлича мача, мястото и идентичността; решението е само действието
 *   [6]  R4: тестовият източник на случайност е структурно извън двигателя и production компилацията; криптографският е единственият default
 *   [7]  Враждебни leave команди (фъз срещу независим оракул)
 *   [8]  Враждебни бот решения, бот команди и системни команди (фъз)
 *   [9]  Съобщенията за отказ са краен набор от постоянни низове (без недоверен текст)
 *   [10] Повредени snapshots при равенство и пауза (целеви повреди + матрица)
 *   [11] Еднакви защитени проекции и изгледи при различни скрити данни — и за напусналите зрители
 *   [12] Еднакъв публичен изглед за всички наблюдатели (и напуснали) — основа за изискването R5
 *   [13] Независим оракул за позволените действия в изгледите на клиента и на бота
 *   [14] Регресия: сценариите от одита (D1, R1, R2, R3) върху поправения двигател
 *   [15] Изолация и документация
 *
 * Възпроизвеждането ПРЕДИ поправката е направено върху commit 32ca4a09 (докладвано в отчета на Етап 3А): клиентът подава изведената
 * `{type:'start-next-round', roundNo:1, turnSeq:20}` → приета; команда за мач А → приета от Б; профилът на ann кара bob да напусне; фабриката приема
 * произволен playerId и идентичност; детерминираният източник се реекспортира от двигателя и работи без NODE_ENV.
 *
 * Пускане: npm run check:domino-engine-stage3a (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as engine from '../src/games/domino/engine/index.js'
import {
  DOMINO_MAX_TARGET_SCORE,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  applyDominoTrustedBotCommand,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoStartNextRoundCommand,
  createDominoTrustedBotCommand,
  findDominoMatchViolations,
  getDominoBotTurn,
  isDominoTrustedBotCommand,
  projectDominoMatchEvents,
  startDominoMatch,
  type DominoBotDecision,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchStartInput,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoTrustedBotCommand,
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

const pick = <T>(items: readonly T[], rng: () => number): T => items[Math.floor(rng() * items.length)]!

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as object)) deepFreeze(inner)
  }
  return value
}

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

function countingRandom(seed: number): { source: DominoRandomSource; calls: () => number } {
  const inner = seeded(seed)
  let calls = 0
  return { source: { nextInt(maxExclusive: number): number { calls += 1; return inner.nextInt(maxExclusive) } }, calls: () => calls }
}

/** Всички откази от всички проверки — за проверката на съобщенията ([9]). */
const rejectionMessages = new Map<string, Set<string>>()
function noteRejection(result: DominoMatchCommandResult): void {
  if (result.status !== 'rejected') return
  const set = rejectionMessages.get(result.reason) ?? new Set<string>()
  set.add(result.message)
  rejectionMessages.set(result.reason, set)
}

function accepted(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'accepted' }> {
  noteRejection(result)
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function rejected(result: DominoMatchCommandResult, message = 'command'): Extract<DominoMatchCommandResult, { status: 'rejected' }> {
  noteRejection(result)
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection, but the command was accepted`)
  ok(!('events' in result) && !('state' in result), `${message}: a rejection has neither events nor a state`)
  return result
}

// ── Независим оракул за плочките и позволените действия ─────────────────────

const PAIRS: Array<[number, number]> = []
for (let a = 0; a <= 6; a += 1) for (let b = a; b <= 6; b += 1) PAIRS.push([a, b])

/** Позволените действия само по ръката, краищата и купчината — без кода на двигателя. */
function oracleActions(hand: readonly number[], ends: { left: number; right: number } | null, mandatory: number | null, boneyardSlotIds: readonly string[]): { moves: Array<{ tile: number; end: string }>; draw: { slotIds: string[] } | null } {
  if (ends === null) return { moves: (mandatory === null ? [...hand] : [mandatory]).map((tile) => ({ tile, end: 'root' })), draw: null }
  const moves: Array<{ tile: number; end: string }> = []
  for (const tile of hand) {
    const [low, high] = PAIRS[tile]!
    if (low === ends.left || high === ends.left) moves.push({ tile, end: 'left' })
    if (low === ends.right || high === ends.right) moves.push({ tile, end: 'right' })
  }
  return { moves, draw: moves.length === 0 && boneyardSlotIds.length > 0 ? { slotIds: [...boneyardSlotIds] } : null }
}

// ── Помощници за игра (само публичният интерфейс на каналите) ───────────────

/** Следващата игрова команда на играча на ход, обвързана с мача. */
function nextGameCommand(state: DominoMatchState, rng: () => number): Obj {
  const round = state.round
  const options = computeDominoTurnOptions(round)
  const base = { matchId: state.matchId, playerId: round.currentPlayerId!, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (options.kind === 'root') return { type: 'place', ...base, tile: pick(options.tiles, rng) }
  if (options.kind === 'place') {
    const move = pick(options.moves, rng)
    return { type: 'place', ...base, tile: move.tile, end: move.end }
  }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: pick(options.slotIds, rng) }
  throw new Error('the round is finished')
}

function decisionOf(command: Obj): DominoBotDecision {
  if (command.type === 'draw') return { action: 'draw', slotId: command.slotId as string }
  return command.end === undefined ? { action: 'place', tile: command.tile as number } : { action: 'place', tile: command.tile as number, end: command.end as 'left' | 'right' }
}

const leaveOf = (state: DominoMatchState, playerId: string): Obj => ({ type: 'leave', matchId: state.matchId, playerId })
const asClient = (state: DominoMatchState, command: unknown, actorId: string): DominoMatchCommandResult => applyDominoClientCommand(state, command, { actorId, now: nextNow(state) })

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

/** Системният вход с изкуствено време: не по-рано от срока на паузата или раздаването (Етап 3Б). */
function sysApply(state: DominoMatchState, command: unknown, env: { random?: DominoRandomSource } = {}): DominoMatchCommandResult {
  return applyDominoSystemCommand(state, command, { ...env, now: systemNow(state) })
}

/** Доверен канал на бота с изкуствено време (Етап 3Б: контекстът е { now }). */
function botApply(state: DominoMatchState, command: unknown): DominoMatchCommandResult {
  // Етап 3Г: runtime подава действието на бота не по-рано от срока му за хода (`timing.botActionAt`).
  const timing = typeof state === 'object' && state !== null ? (state as { timing?: { botActionAt?: unknown } | null }).timing : null
  const due = timing !== null && timing !== undefined && typeof timing.botActionAt === 'number' ? timing.botActionAt : 0
  return applyDominoTrustedBotCommand(state, command, { now: Math.max(nextNow(state), due) })
}

/** Мач, движен само през трите канала (както ще го движи runtime). */
class Match {
  state: DominoMatchState
  readonly random: DominoRandomSource
  readonly rng: () => number
  readonly log: Array<{ events: DominoMatchEvent[]; state: DominoMatchState }> = []
  constructor(readonly n: 2 | 4, readonly seed: number, options: { matchId?: string; target?: number } = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 7919 + 17)
    this.state = startReadyMatch({ matchId: options.matchId ?? `m-${n}-${seed}`, playerIds: idsFor(n), targetScore: options.target, random: this.random })
  }
  private take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    this.state = outcome.state
    this.log.push({ events: outcome.events, state: outcome.state })
    return outcome.events
  }
  step(): DominoMatchEvent[] {
    const command = nextGameCommand(this.state, this.rng)
    if (getDominoBotTurn(this.state) !== null) return this.take(botApply(this.state, createDominoTrustedBotCommand(this.state, decisionOf(command))), 'bot step')
    return this.take(asClient(this.state, command, command.playerId as string), 'client step')
  }
  stepUntil(predicate: (state: DominoMatchState) => boolean, limit = 400): void {
    for (let guard = 0; guard < limit && this.state.phase === 'round-active' && !predicate(this.state); guard += 1) this.step()
  }
  playRound(): void { while (this.state.phase === 'round-active') this.step() }
  startNext(): DominoMatchEvent[] {
    const events = this.take(sysApply(this.state, createDominoStartNextRoundCommand(this.state), { random: this.random }), 'start next round')
    this.state = finishDeal(this.state)
    return events
  }
  leave(playerId: string): DominoMatchEvent[] { return this.take(asClient(this.state, leaveOf(this.state, playerId), playerId), `leave ${playerId}`) }
}

/** Две състояния, различни САМО по matchId. */
const sameExceptMatchId = (a: DominoMatchState, b: DominoMatchState): boolean => canon({ ...a, matchId: '' }) === canon({ ...b, matchId: '' })

// ── [1] D1 ──────────────────────────────────────────────────────────────────

check('[1] D1: системната команда, изведена от клиента от публичните данни, се отказва на клиентския вход (всяка фаза), а системният вход я приема', () => {
  let derivedExactly = 0
  for (let seed = 1; seed <= 20; seed += 1) {
    const match = new Match(2, seed, { target: UNLIMITED })
    // Клиентът вижда само проектираните събития (като наблюдател) — от тях извежда последния turnSeq на рунда.
    const seen: number[] = [match.state.round.turnSeq]
    while (match.state.phase === 'round-active') {
      const events = match.step()
      for (const event of projectDominoMatchEvents(events, null, match.state)) if (event.type === 'turn-started' || event.type === 'turn-passed') seen.push(event.turnSeq)
    }
    const pause = match.state
    const server = createDominoStartNextRoundCommand(pause)!
    const view = createDominoMatchView(pause, 'bob')
    const forged = { type: 'start-next-round', matchId: view.matchId, roundNo: view.pause!.roundNo, turnSeq: Math.max(...seen) }
    if (canon(forged) === canon(server)) derivedExactly += 1
    // Клиентски вход: отказ, без значение колко точна е идентичността (и пробване наблизо не помага).
    const before = canon(pause)
    for (let delta = -3; delta <= 3; delta += 1) {
      for (const actorId of idsFor(2)) {
        eq(rejected(asClient(pause, { ...forged, turnSeq: forged.turnSeq + delta }, actorId), 'D1 client').reason, 'malformed-command', 'the client entry refuses start-next-round')
      }
    }
    eq(rejected(asClient(pause, server, 'ann')).reason, 'malformed-command', 'even the exact server command is refused from a client')
    eq(canon(pause), before, 'nothing changed')
    // Системният вход я приема (и само той разбърква).
    const counter = countingRandom(seed)
    const started = accepted(sysApply(pause, server, { random: counter.source }))
    ok(counter.calls() > 0 && started.state.phase === 'round-active' && started.state.roundNo === 2, 'the system entry starts the next round')
    // Във всяка друга фаза клиентският вход също отказва системната команда.
    eq(rejected(asClient(started.state, { ...server, roundNo: 2 }, 'ann')).reason, 'malformed-command', 'during a round')
  }
  ok(derivedExactly >= 15, `the client could derive the exact server command in ${derivedExactly}/20 pauses (the precondition of D1)`)
  // И след края.
  const finished = new Match(2, 3, { target: 1 })
  while (finished.state.phase !== 'finished') finished.state.phase === 'round-active' ? finished.step() : finished.startNext()
  eq(rejected(asClient(finished.state, { type: 'start-next-round', matchId: finished.state.matchId, roundNo: finished.state.roundNo, turnSeq: finished.state.turnSeq }, 'ann')).reason, 'malformed-command')
})

// ── [2] Каналите (независима таблица) ───────────────────────────────────────

type Kind = 'move' | 'leave' | 'system' | 'trusted'
type Channel = 'client' | 'system' | 'bot'
type Scene = 'active' | 'bot-turn' | 'pause' | 'finished'

/** Независима таблица: очакваният резултат на всяка комбинация канал × вид команда × фаза. */
function expectedOutcome(channel: Channel, kind: Kind, scene: Scene): string {
  if (channel === 'client') {
    if (kind === 'system') return 'malformed-command'
    if (scene === 'finished') return 'match-finished'
    if (kind === 'leave') return 'accepted'
    if (scene === 'pause') return 'round-pause'
    if (scene === 'bot-turn') return 'player-left' // командата е на напусналото място — човекът не може да действа
    return 'accepted'
  }
  if (channel === 'system') {
    if (kind !== 'system') return 'malformed-command'
    if (scene === 'finished') return 'match-finished'
    if (scene === 'pause') return 'accepted'
    return 'round-in-progress'
  }
  return kind === 'trusted' ? 'accepted' : 'untrusted-command'
}

check('[2] канали: независима таблица „канал × команда × фаза“ — клиентски, системен и доверен бот не се смесват; отказът е без събития и разбъркване', () => {
  let cases = 0
  for (let seed = 1; seed <= 6; seed += 1) {
    const scenes: Array<{ scene: Scene; state: DominoMatchState }> = []
    const a = new Match(4, 50 + seed, { target: UNLIMITED })
    a.stepUntil((state) => state.round.chain.ends !== null)
    scenes.push({ scene: 'active', state: a.state })
    const b = new Match(4, 60 + seed, { target: UNLIMITED })
    b.stepUntil((state) => state.round.chain.ends !== null)
    b.leave(b.state.round.currentPlayerId!)
    scenes.push({ scene: 'bot-turn', state: b.state })
    const c = new Match(4, 70 + seed, { target: UNLIMITED })
    c.playRound()
    scenes.push({ scene: 'pause', state: c.state })
    const d = new Match(2, 80 + seed, { target: UNLIMITED })
    d.step()
    d.leave('ann')
    scenes.push({ scene: 'finished', state: d.state })
    for (const { scene, state } of scenes) {
      const round = state.round
      const identity = { matchId: state.matchId, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
      const mover = round.currentPlayerId ?? state.playerOrder[0]!
      const move: Obj = round.status === 'playing' ? nextGameCommand(state, makeRng(seed)) : { type: 'place', ...identity, playerId: mover, tile: 0 }
      const leaver = state.playerOrder.find((id) => state.statuses[id] === 'active' && id !== mover) ?? state.playerOrder[0]!
      const commands: Record<Kind, unknown> = {
        move,
        leave: leaveOf(state, leaver),
        system: createDominoStartNextRoundCommand(state) ?? { type: 'start-next-round', matchId: state.matchId, roundNo: round.roundNo, turnSeq: round.turnSeq },
        trusted: getDominoBotTurn(state) === null ? null : createDominoTrustedBotCommand(state, decisionOf(nextGameCommand(state, makeRng(seed)))),
      }
      for (const kind of ['move', 'leave', 'system', 'trusted'] as const) {
        if (commands[kind] === null) continue
        for (const channel of ['client', 'system', 'bot'] as const) {
          const counter = countingRandom(seed)
          const before = canon(state)
          const actor = kind === 'leave' ? leaver : (move.playerId as string)
          const result = channel === 'client' ? asClient(state, commands[kind], actor)
            : channel === 'system' ? sysApply(state, commands[kind], { random: counter.source })
              : botApply(state, commands[kind])
          const expected = expectedOutcome(channel, kind, scene)
          const label = `${scene}: ${kind} via ${channel}`
          if (expected === 'accepted') eq(accepted(result, label).status, 'accepted')
          else {
            eq(rejected(result, label).reason, expected, label)
            eq(counter.calls(), 0, `${label}: a refusal does not shuffle`)
          }
          eq(canon(state), before, `${label}: the input is unchanged`)
          if (channel !== 'system' || kind !== 'system') eq(counter.calls(), 0, `${label}: only the system command may shuffle`)
          cases += 1
        }
      }
    }
  }
  ok(cases >= 4 * 6 * 9, `${cases} channel cases`)
  // Доверен обект през клиентския вход: никакви привилегии (обикновена команда на напуснал).
  const m = new Match(4, 90, { target: UNLIMITED })
  m.stepUntil((state) => state.round.chain.ends !== null)
  const seat = m.state.round.currentPlayerId!
  m.leave(seat)
  const trusted = createDominoTrustedBotCommand(m.state, decisionOf(nextGameCommand(m.state, makeRng(1))))
  eq(rejected(asClient(m.state, trusted, seat)).reason, 'player-left')
  eq(rejected(asClient(m.state, trusted, 'ann' === seat ? 'bob' : 'ann')).reason, 'actor-mismatch')
  // Системният вход не приема клиентски команди дори когато са валидни.
  eq(rejected(sysApply(m.state, leaveOf(m.state, 'dan' === seat ? 'cid' : 'dan'))).reason, 'malformed-command')
})

// ── [3] R1 — обвързване с мача ──────────────────────────────────────────────

check('[3] R1: команда за мач А не действа върху мач Б с ЕДНАКВИ участници, roundNo, turnSeq и step (place, draw, leave, start-next-round, доверена)', () => {
  const twins = (n: 2 | 4, seed: number): [Match, Match] => [new Match(n, seed, { matchId: 'match-A', target: UNLIMITED }), new Match(n, seed, { matchId: 'match-B', target: UNLIMITED })]
  const refusedOnB = (a: Match, b: Match, result: DominoMatchCommandResult, label: string, counter?: { calls: () => number }): void => {
    ok(sameExceptMatchId(a.state, b.state), `${label}: the two matches are identical except for matchId`)
    eq(rejected(result, label).reason, 'wrong-match', label)
    if (counter !== undefined) eq(counter.calls(), 0, `${label}: no randomness consumed`)
  }
  // place
  {
    const [a, b] = twins(4, 3)
    const command = nextGameCommand(a.state, makeRng(1))
    const before = canon(b.state)
    refusedOnB(a, b, asClient(b.state, command, command.playerId as string), 'place of A on B')
    eq(canon(b.state), before)
    accepted(asClient(a.state, command, command.playerId as string), 'the same place on A')
  }
  // draw: двата мача се движат с еднакви ходове до състояние с теглене
  {
    const [a, b] = twins(2, 5)
    for (let guard = 0; guard < 200 && computeDominoTurnOptions(a.state.round).kind !== 'draw'; guard += 1) { a.step(); b.step() }
    eq(computeDominoTurnOptions(a.state.round).kind, 'draw', 'a draw situation was reached')
    const command = nextGameCommand(a.state, makeRng(2))
    eq(command.type, 'draw')
    refusedOnB(a, b, asClient(b.state, command, command.playerId as string), 'draw of A on B')
    accepted(asClient(a.state, command, command.playerId as string), 'the same draw on A')
  }
  // leave (без идентичност на хода — matchId е единственото обвързване)
  {
    const [a, b] = twins(4, 7)
    for (const id of idsFor(4)) refusedOnB(a, b, asClient(b.state, leaveOf(a.state, id), id), `leave of ${id} for A on B`)
    eq(Object.values(b.state.statuses), ['active', 'active', 'active', 'active'], 'nobody left B')
  }
  // start-next-round: без разбъркване, без ново раздаване
  {
    const [a, b] = twins(4, 9)
    a.playRound()
    b.playRound()
    const command = createDominoStartNextRoundCommand(a.state)!
    eq(command.matchId, 'match-A')
    const counter = countingRandom(1)
    const before = canon(b.state)
    refusedOnB(a, b, sysApply(b.state, command, { random: counter.source }), 'next round of A on B', counter)
    eq(canon(b.state), before, 'no new deal on B')
    eq(b.state.phase, 'round-pause')
    accepted(sysApply(b.state, createDominoStartNextRoundCommand(b.state)!, { random: seeded(1) }), 'B starts with its own command')
  }
  // доверена команда на бот
  {
    const [a, b] = twins(4, 11)
    for (let guard = 0; guard < 50 && a.state.round.chain.ends === null; guard += 1) { a.step(); b.step() }
    const seat = a.state.round.currentPlayerId!
    a.leave(seat)
    b.leave(seat)
    const decision = decisionOf(nextGameCommand(a.state, makeRng(3)))
    const trustedA = createDominoTrustedBotCommand(a.state, decision)
    eq(trustedA.matchId, 'match-A')
    refusedOnB(a, b, botApply(b.state, trustedA), 'trusted command of A on B')
    accepted(botApply(b.state, createDominoTrustedBotCommand(b.state, decision)), 'B accepts its own trusted command')
  }
  // Липсващ или невалиден matchId → неправилна форма (за всеки вид команда).
  const m = new Match(4, 13, { target: UNLIMITED })
  const move = nextGameCommand(m.state, makeRng(4))
  for (const bad of [undefined, null, '', '   ', 5, {}, ['m'], 'x'.repeat(129)]) {
    const withBad = (command: Obj): Obj => { const copy: Obj = { ...command }; if (bad === undefined) delete copy.matchId; else copy.matchId = bad; return copy }
    eq(rejected(asClient(m.state, withBad(move), move.playerId as string)).reason, 'malformed-command', `place with matchId ${JSON.stringify(bad)}`)
    eq(rejected(asClient(m.state, withBad(leaveOf(m.state, 'ann')), 'ann')).reason, 'malformed-command', `leave with matchId ${JSON.stringify(bad)}`)
  }
  for (const other of ['M-4-13', 'm-4-13 ', ' m-4-13', 'm-4-14', 'm']) eq(rejected(asClient(m.state, { ...move, matchId: other }, move.playerId as string)).reason, 'wrong-match', `a similar matchId "${other}"`)
})

// ── [4] R2 — подателят ──────────────────────────────────────────────────────

check('[4] R2: доверен actorId — никой не играе, тегли или напуска от името на друг; редът на проверките; невалиден контекст е грешка на сървъра', () => {
  const people = [...idsFor(4), 'zed']
  let mismatches = 0
  const scenes: DominoMatchState[] = []
  const a = new Match(4, 21, { target: UNLIMITED })
  a.stepUntil((state) => state.round.chain.ends !== null)
  scenes.push(a.state)
  const b = new Match(4, 22, { target: UNLIMITED })
  b.playRound()
  scenes.push(b.state)
  const c = new Match(4, 23, { target: UNLIMITED })
  c.stepUntil((state) => state.round.chain.ends !== null)
  c.leave(c.state.round.currentPlayerId!)
  scenes.push(c.state)
  const d = new Match(2, 24, { target: UNLIMITED })
  d.leave('bob')
  scenes.push(d.state)
  for (const state of scenes) {
    const before = canon(state)
    const playing = state.round.status === 'playing' && state.phase === 'round-active'
    for (const actor of people) {
      for (const target of people) {
        const move: Obj = playing ? { ...nextGameCommand(state, makeRng(5)), playerId: target } : { type: 'place', matchId: state.matchId, playerId: target, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: 0, tile: 0 }
        for (const command of [move, leaveOf(state, target)]) {
          const result = asClient(state, command, actor)
          if (actor !== target) {
            eq(rejected(result).reason, 'actor-mismatch', `${actor} acting as ${target}`)
            mismatches += 1
          } else ok(result.status === 'accepted' || result.reason !== 'actor-mismatch', `${actor} acting as himself is never an actor mismatch`)
        }
      }
    }
    eq(canon(state), before)
  }
  ok(mismatches >= 4 * 20 * 2, `${mismatches} forged senders refused`)
  // Изрично: профилът на ann не може да накара bob да напусне, да играе или да тегли вместо него.
  const m = new Match(2, 25, { target: UNLIMITED })
  m.stepUntil((state) => state.round.currentPlayerId === 'bob' && state.round.chain.ends !== null)
  const bobMove = nextGameCommand(m.state, makeRng(6))
  eq(rejected(asClient(m.state, leaveOf(m.state, 'bob'), 'ann')).reason, 'actor-mismatch')
  eq(rejected(asClient(m.state, bobMove, 'ann')).reason, 'actor-mismatch')
  eq(m.state.statuses.bob, 'active')
  accepted(asClient(m.state, bobMove, 'bob'), 'bob himself')
  // Редът: неправилна форма → чужд мач → чужд подател → фаза.
  eq(rejected(asClient(m.state, { type: 'leave', matchId: m.state.matchId }, 'ann')).reason, 'malformed-command', 'malformed before the sender')
  eq(rejected(asClient(m.state, { ...leaveOf(m.state, 'bob'), matchId: 'other' }, 'ann')).reason, 'wrong-match', 'another match before the sender')
  eq(rejected(asClient(d.state, leaveOf(d.state, 'ann'), 'bob')).reason, 'actor-mismatch', 'the sender before the end of the match')
  eq(rejected(asClient(d.state, leaveOf(d.state, 'bob'), 'bob')).reason, 'match-finished')
  // Напусналият не може да действа нито като себе си (player-left), нито като друг (actor-mismatch).
  const leaver = c.state.round.currentPlayerId!
  const leaverMove = nextGameCommand(c.state, makeRng(7))
  eq(rejected(asClient(c.state, leaverMove, leaver)).reason, 'player-left')
  const other = c.state.playerOrder.find((id) => id !== leaver)!
  eq(rejected(asClient(c.state, { ...leaverMove, playerId: other }, leaver)).reason, 'actor-mismatch')
  // Невалиден доверен контекст — изключение (грешка на сървъра), не отказ; състоянието не се пипа.
  for (const context of [undefined, null, 5, 'ann', [], {}, { actorId: '' }, { actorId: '  ' }, { actorId: 7 }, { actorId: null }, { actorId: 'x'.repeat(129) }, { actorId: 'ann', playerId: 'ann' }, { actorId: 'ann', random: seeded(1) }, { playerId: 'ann' }]) {
    throwsEngine(() => applyDominoClientCommand(m.state, leaveOf(m.state, 'ann'), context as never), 'invalid-input', `context ${JSON.stringify(context) ?? String(context)}`)
  }
  eq(m.state.statuses.ann, 'active')
})

// ── [5] R3 — фабриката ──────────────────────────────────────────────────────

check('[5] R3: createDominoTrustedBotCommand(state, decision) — мачът, мястото и идентичността идват от състоянието; решението е само действието', () => {
  let created = 0
  for (let seed = 1; seed <= 30; seed += 1) {
    const m = new Match(seed % 2 === 0 ? 4 : 2, 100 + seed, { target: UNLIMITED })
    if (m.n === 4) {
      m.leave('bob')
      m.stepUntil((state) => state.round.currentPlayerId === 'bob')
    } else {
      // При двама напускането завършва мача: бот на ход няма — фабриката отказва.
      throwsEngine(() => createDominoTrustedBotCommand(m.state, decisionOf(nextGameCommand(m.state, makeRng(1)))), 'invalid-input', 'no departed seat on turn')
      continue
    }
    if (m.state.phase !== 'round-active') continue
    const state = m.state
    const turn = getDominoBotTurn(state)!
    const command = nextGameCommand(state, makeRng(seed))
    const trusted = createDominoTrustedBotCommand(state, decisionOf(command))
    created += 1
    eq([trusted.matchId, trusted.playerId, trusted.roundNo, trusted.turnSeq, trusted.step], [state.matchId, turn.playerId, state.round.roundNo, state.round.turnSeq, state.round.step], 'everything but the action comes from the state')
    eq(canon(trusted), canon(command), 'the trusted command is exactly the command for the seat on turn')
    ok(Object.isFrozen(trusted) && isDominoTrustedBotCommand(trusted), 'frozen and recognised')
    // Решението не може да носи участник, мач, идентичност или канал.
    for (const extra of [{ playerId: 'ann' }, { playerId: turn.playerId }, { matchId: state.matchId }, { roundNo: 1 }, { turnSeq: state.round.turnSeq }, { step: 0 }, { type: 'place' }, { channel: 'bot' }]) {
      throwsEngine(() => createDominoTrustedBotCommand(state, { ...decisionOf(command), ...extra } as never), 'invalid-input', `a decision with ${Object.keys(extra)[0]!}`)
    }
    // Копия не са доверени; изпълнената команда не важи повторно; след хода на бота тя е остаряла.
    for (const copy of [{ ...trusted }, json(trusted), structuredClone(trusted), Object.create(trusted), new Proxy(trusted, {})]) eq(rejected(botApply(state, copy)).reason, 'untrusted-command')
    const after = accepted(botApply(state, trusted)).state
    eq(rejected(botApply(after, trusted)).reason, 'duplicate-command')
    // Когато на ход е човек — няма доверена команда.
    if (after.phase === 'round-active' && getDominoBotTurn(after) === null) throwsEngine(() => createDominoTrustedBotCommand(after, decisionOf(nextGameCommand(after, makeRng(2)))), 'invalid-input', 'a human seat')
  }
  ok(created >= 10, `${created} trusted commands were created`)
  // В пауза и след края — няма.
  const pause = new Match(4, 140, { target: UNLIMITED })
  pause.leave('cid')
  pause.playRound()
  throwsEngine(() => createDominoTrustedBotCommand(pause.state, { action: 'place', tile: 0 }), 'invalid-input', 'no bot in a pause')
  // Решения с непознати или невалидни стойности се отказват още във фабриката.
  const m = new Match(4, 141, { target: UNLIMITED })
  m.leave('ann')
  m.stepUntil((state) => state.round.currentPlayerId === 'ann')
  for (const bad of [null, undefined, 5, 'place', [], {}, { action: 'leave' }, { action: 'start-next-round' }, { action: 'place' }, { action: 'place', tile: -1 }, { action: 'place', tile: 28 }, { action: 'place', tile: 1.5 }, { action: 'place', tile: '3' }, { action: 'place', tile: 3, end: 'up' }, { action: 'place', tile: 3, end: null }, { action: 'draw' }, { action: 'draw', slotId: 'ABCDEF0123456789' }, { action: 'draw', slotId: 7 }, { action: 'draw', slotId: '0123456789abcdef', tile: 3 }]) {
    throwsEngine(() => createDominoTrustedBotCommand(m.state, bad as never), 'invalid-input', `decision ${JSON.stringify(bad) ?? String(bad)}`)
  }
})

// ── [6] R4 — тестовият източник на случайност ───────────────────────────────

check('[6] R4: детерминираният източник е структурно извън двигателя и production компилацията; криптографският е единственият default; клиентът не подава източник', () => {
  // Етап 3Г: семето на мача (за реакцията на бота) не е източник на случайност — създава се ОТ подаден източник (по подразбиране криптографския);
  // затова тези три имена са изрично допуснати, а всяко друго име със „seed“ остава забранено.
  const seedOfMatch = ['createDominoMatchSeed', 'isDominoMatchSeed', 'DOMINO_MATCH_SEED_PATTERN']
  const exported = Object.keys(engine).filter((name) => !seedOfMatch.includes(name))
  eq(seedOfMatch.filter((name) => name in engine).length, 3, 'the seed helpers of Stage 3G')
  throwsEngine(() => (engine as unknown as { createDominoMatchSeed: (random?: unknown) => string }).createDominoMatchSeed(), 'invalid-input', 'the match seed needs a source: it is not a generator on its own')
  ok(!exported.some((name) => /seed|fortests|deterministic|mulberry/i.test(name)), `the engine exports no deterministic source (random-related exports: ${exported.filter((name) => /random/i.test(name)).join(', ')})`)
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  for (const file of readdirSync(engineDir)) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    ok(!/process\.env/.test(source), `${file}: no environment switches in the engine`)
    ok(!/mulberry|ForTests|createSeeded|0x6d2b79f5/.test(source), `${file}: no deterministic generator in the engine`)
  }
  // Нищо в server/src не импортира тестовия източник или скриптовете.
  const srcDir = resolve(__dirname, '../src')
  const stack = [srcDir]
  let scanned = 0
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(path)
      else if (entry.name.endsWith('.ts')) {
        scanned += 1
        const source = readFileSync(path, 'utf8')
        // Импортите (статични, динамични, require) и кодът без коментари — коментар, който обяснява къде е тестовият източник, е позволен.
        const specifiers = [...source.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]!)
        ok(!specifiers.some((specifier) => /dominoTestRandom|(^|\/)scripts\//.test(specifier)), `${path}: must not import the test random source or the scripts`)
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
        ok(!/createSeededDominoRandomSourceForTests/.test(code), `${path}: must not use the test random source`)
      }
    }
  }
  ok(scanned > 300, 'the whole server source was scanned')
  // Production компилацията е само src/**.
  const tsconfig = JSON.parse(readFileSync(resolve(__dirname, '../tsconfig.json'), 'utf8')) as { include: string[]; compilerOptions: { rootDir: string } }
  eq(tsconfig.include, ['src/**/*.ts'])
  eq(tsconfig.compilerOptions.rootDir, './src')
  ok(readdirSync(__dirname).includes('dominoTestRandom.ts'), 'the test source lives in server/scripts')
  // Втората защита: отказ в production среда.
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    throwsEngine(() => createSeededDominoRandomSourceForTests(1), 'invalid-input', 'the test source refuses production')
    // Двигателят работи в production само с криптографския източник по подразбиране.
    // Пряко, без тестовия помощник: и семето на мача (Етап 3Г) идва от криптографския източник по подразбиране.
    const live = finishDeal(startDominoMatch({ matchId: 'prod', playerIds: idsFor(4), now: TEST_T0 }))
    eq(findDominoMatchViolations(live), [])
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
  // По подразбиране — криптографски: раздаванията без подаден източник не се повтарят.
  const deals = new Set<string>()
  for (let i = 0; i < 60; i += 1) deals.add(canon(startReadyMatch({ matchId: `d${i}`, playerIds: idsFor(2) }).round.hands))
  ok(deals.size >= 59, `${deals.size}/60 default deals are different`)
  // Етап 3Г: семето на мача по подразбиране също е криптографско (без подаден seedSource семената не се повтарят).
  const seeds = new Set<string>()
  for (let i = 0; i < 60; i += 1) seeds.add(startDominoMatch({ matchId: `s${i}`, playerIds: idsFor(2), now: TEST_T0, random: seeded(1) }).botSeed)
  eq(seeds.size, 60, 'default match seeds are different even with the same shuffle source')
  // Системният вход без източник също разбърква криптографски (две еднакви паузи → различни раздавания).
  const p1 = new Match(4, 150, { target: UNLIMITED })
  p1.playRound()
  const command = createDominoStartNextRoundCommand(p1.state)!
  const r1 = accepted(sysApply(p1.state, command)).state.round.hands
  const r2 = accepted(sysApply(p1.state, command)).state.round.hands
  ok(canon(r1) !== canon(r2), 'the default source of the system entry is not deterministic')
  // Клиентът не може да подаде източник: контекстът е само { actorId }.
  throwsEngine(() => applyDominoClientCommand(p1.state, leaveOf(p1.state, 'ann'), { actorId: 'ann', random: seeded(1) } as never), 'invalid-input', 'no random source through the client context')
})

// ── [7] Враждебни leave команди ─────────────────────────────────────────────

const MARK = 'ZQXMARK'

/** Независим оракул за клиентското напускане (само за обикновени обекти с данни). */
function oracleLeave(state: DominoMatchState, command: Obj, actorId: string): string {
  const keys = Object.keys(command).sort()
  const id = (value: unknown): boolean => typeof value === 'string' && value.length <= 128 && value.trim() !== ''
  if (canon(keys) !== canon(['matchId', 'playerId', 'type']) || command.type !== 'leave' || !id(command.matchId) || !id(command.playerId)) return 'malformed-command'
  if (command.matchId !== state.matchId) return 'wrong-match'
  if (command.playerId !== actorId) return 'actor-mismatch'
  if (state.phase === 'finished') return 'match-finished'
  if (!state.playerOrder.includes(command.playerId as string)) return 'unknown-player'
  if (state.statuses[command.playerId as string] !== 'active') return 'already-left'
  return 'accepted'
}

function hostileValue(rng: () => number, state: DominoMatchState): unknown {
  const options: Array<() => unknown> = [
    () => pick(PLAYER_IDS, rng), () => state.matchId, () => `${state.matchId} `, () => state.matchId.toUpperCase(), () => '', () => '   ', () => MARK,
    () => `${MARK}${Math.floor(rng() * 1e6)}`, () => 'x'.repeat(129), () => 'x'.repeat(128), () => Math.floor(rng() * 10) - 3, () => null, () => undefined,
    () => true, () => ({}), () => [], () => ({ toString: () => 'ann' }), () => '__proto__', () => 'constructor', () => 'leave', () => 'start-next-round', () => NaN,
  ]
  return pick(options, rng)()
}

check('[7] враждебни leave команди: 20 000 мутации срещу независим оракул — никога изключение, никога промяна на входа, приета само валидната', () => {
  const rng = makeRng(77)
  const states: DominoMatchState[] = []
  const a = new Match(4, 200, { target: UNLIMITED })
  a.stepUntil((state) => state.round.chain.ends !== null)
  a.leave('bob')
  states.push(a.state)
  const b = new Match(4, 201, { target: UNLIMITED })
  b.playRound()
  b.leave('cid')
  states.push(b.state)
  const c = new Match(2, 202, { target: UNLIMITED })
  c.leave('ann')
  states.push(c.state)
  let acceptedCount = 0
  const reasons = new Map<string, number>()
  for (let i = 0; i < 20000; i += 1) {
    const state = deepFreeze(json(pick(states, rng)))
    const actorId = pick([...PLAYER_IDS, 'zed'], rng)
    const command: Obj = { type: 'leave', matchId: state.matchId, playerId: rng() < 0.5 ? actorId : pick(PLAYER_IDS, rng) }
    const mutations = Math.floor(rng() * 3)
    for (let m = 0; m < mutations; m += 1) {
      const roll = rng()
      const key = pick(['type', 'matchId', 'playerId', 'extra', 'roundNo', 'bot', 'actorId', MARK], rng)
      if (roll < 0.3) delete command[key]
      else command[key] = hostileValue(rng, state)
    }
    for (const key of Object.keys(command)) if (command[key] === undefined) delete command[key]
    let shaped: unknown = command
    const wrap = rng()
    if (wrap < 0.03) shaped = new Proxy(command, { get() { throw new Error(MARK) } })
    else if (wrap < 0.06) shaped = Object.assign(Object.create({ type: 'leave' }), command)
    else if (wrap < 0.08) shaped = [command]
    else if (wrap < 0.1) shaped = Object.assign(Object.create(null), command)
    const before = canon(state)
    let result: DominoMatchCommandResult
    try {
      result = asClient(state, shaped, actorId)
    } catch (error) {
      throw new Error(`a hostile leave threw: ${error instanceof Error ? error.message : String(error)} for ${canon(command)}`)
    }
    noteRejection(result)
    eq(canon(state), before, 'the frozen state is unchanged')
    const expected = wrap < 0.08 && wrap >= 0.03 ? 'malformed-command' : wrap < 0.03 ? 'malformed-command' : oracleLeave(state, command, actorId)
    const actual = result.status === 'accepted' ? 'accepted' : result.reason
    if (actual !== expected) throw new Error(`oracle mismatch: expected ${expected}, got ${actual} for ${canon(command)} by ${actorId} in ${state.phase}`)
    if (actual === 'accepted') acceptedCount += 1
    reasons.set(actual, (reasons.get(actual) ?? 0) + 1)
  }
  for (const reason of ['accepted', 'malformed-command', 'wrong-match', 'actor-mismatch', 'match-finished', 'unknown-player', 'already-left']) ok((reasons.get(reason) ?? 0) > 20, `the fuzz reached ${reason} (${reasons.get(reason) ?? 0})`)
  console.log(`        враждебни leave: ${[...reasons.entries()].map(([reason, count]) => `${reason} ${count}`).join(' · ')}`)
})

// ── [8] Враждебни бот и системни команди ────────────────────────────────────

check('[8] враждебни бот решения, бот команди и системни команди: само очакваните откази, без изключения извън договора и без разбъркване при отказ', () => {
  const rng = makeRng(88)
  const m = new Match(4, 300, { target: UNLIMITED })
  m.leave('dan')
  m.stepUntil((state) => state.round.currentPlayerId === 'dan' && state.round.chain.ends !== null)
  const botState = deepFreeze(json(m.state))
  const legal = getDominoBotTurn(botState)!.view.own!.actions
  // а) Решения към фабриката: или доверена команда, или 'invalid-input' — нищо друго.
  let created = 0
  let refused = 0
  for (let i = 0; i < 6000; i += 1) {
    const decision: Obj = rng() < 0.5 ? { action: 'place', tile: Math.floor(rng() * 30) - 1 } : { action: 'draw', slotId: rng() < 0.5 ? '0123456789abcdef' : MARK }
    for (let k = 0; k < Math.floor(rng() * 3); k += 1) decision[pick(['action', 'tile', 'end', 'slotId', 'playerId', 'matchId', 'turnSeq', MARK], rng)] = hostileValue(rng, botState)
    try {
      const trusted = createDominoTrustedBotCommand(botState, decision as never)
      created += 1
      ok(isDominoTrustedBotCommand(trusted) && trusted.playerId === 'dan' && trusted.matchId === botState.matchId, 'a created command is bound to the seat and the match')
      const result = botApply(botState, trusted)
      noteRejection(result)
      const isLegal = trusted.type === 'place' ? legal.moves.some((move) => move.tile === trusted.tile && (move.end === trusted.end || (trusted.end === undefined && legal.moves.filter((other) => other.tile === trusted.tile).length === 1))) : legal.draw !== null && legal.draw.slotIds.includes(trusted.slotId)
      if (result.status === 'accepted') ok(isLegal, 'only a legal action is accepted')
    } catch (error) {
      ok(error instanceof DominoEngineError && error.code === 'invalid-input', `the factory fails only with invalid-input (${error instanceof Error ? error.message : String(error)})`)
      refused += 1
    }
  }
  ok(created > 100 && refused > 1000, `${created} decisions became commands, ${refused} were refused`)
  // б) Всичко, което не е от фабриката, е 'untrusted-command' на доверения вход.
  for (let i = 0; i < 3000; i += 1) {
    const value = rng() < 0.5 ? { ...nextGameCommand(botState, rng), [pick(['bot', 'trusted', 'source', MARK], rng)]: hostileValue(rng, botState) } : hostileValue(rng, botState)
    eq(rejected(botApply(botState, value)).reason, 'untrusted-command')
  }
  // в) Системни команди: никога изключение; разбъркване само при приета.
  const p = new Match(4, 301, { target: UNLIMITED })
  p.playRound()
  const pause = deepFreeze(json(p.state))
  const good = createDominoStartNextRoundCommand(pause)!
  let started = 0
  for (let i = 0; i < 6000; i += 1) {
    const command: Obj = { ...good }
    for (let k = 0; k < 1 + Math.floor(rng() * 2); k += 1) {
      const key = pick(['type', 'matchId', 'roundNo', 'turnSeq', 'extra', MARK], rng)
      if (rng() < 0.25) delete command[key]
      else command[key] = rng() < 0.5 ? hostileValue(rng, pause) : (good as Obj)[key] === undefined ? 1 : (good as Obj)[key] as number + Math.floor(rng() * 3) - 1
    }
    for (const key of Object.keys(command)) if (command[key] === undefined) delete command[key]
    const counter = countingRandom(i)
    const result = sysApply(pause, command, { random: counter.source })
    noteRejection(result)
    if (result.status === 'accepted') {
      started += 1
      eq(canon(command), canon(good), 'only the exact system command starts the round')
    } else eq(counter.calls(), 0, 'a refused system command does not shuffle')
  }
  ok(started > 0, `${started} exact system commands started a round`)
})

// ── [9] Постоянни съобщения ─────────────────────────────────────────────────

check('[9] съобщенията за отказ са краен набор от постоянни низове: без недоверен текст, идентификатори, плочки или позиции', () => {
  const all = [...rejectionMessages.entries()].flatMap(([reason, messages]) => [...messages].map((message) => ({ reason, message })))
  ok(all.length > 15, `${all.length} distinct (reason, message) pairs were observed`)
  ok(all.length < 60, `a small finite set of messages (${all.length})`)
  for (const { reason, message } of all) {
    ok(!message.includes(MARK) && !message.includes('match-A') && !message.includes('match-B'), `${reason}: no untrusted text in "${message}"`)
    ok(!/\b(ann|bob|cid|dan|zed)\b/.test(message), `${reason}: no player id in "${message}"`)
    ok(!/[0-9a-f]{16}/.test(message) && !/\btile \d+/.test(message), `${reason}: no tile or position in "${message}"`)
    ok(/^[a-zA-Z0-9 .,:;"'()\-_/!?]+$/.test(message), `${reason}: plain constant text "${message}"`)
  }
  for (const reason of ['wrong-match', 'actor-mismatch', 'untrusted-command', 'malformed-command', 'player-left', 'already-left']) ok(rejectionMessages.has(reason), `${reason} was observed`)
  console.log(`        причини: ${[...rejectionMessages.keys()].sort().join(', ')}; различни съобщения: ${all.length}`)
})

// ── [10] Повредени snapshots при равенство и пауза ──────────────────────────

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
    const parentPath = path.slice(0, -1)
    const key = path[path.length - 1]!
    const original = get(state, path)
    const variants: unknown[] = []
    if (typeof original === 'number') variants.push(original + 1, original - 1, 0, -1, 2 ** 53, original + 0.5, '5', null)
    else if (typeof original === 'string') {
      variants.push('', `${original}x`, 'ghost', 5, null, 'active', 'leaving', 'eliminated', 'winner', 'tie', 'departed-winner', 'target', 'last-remaining')
      for (const id of PLAYER_IDS) if (id !== original) variants.push(id)
    } else if (original === null) variants.push(0, 'x', {}, [], 'ann')
    else if (Array.isArray(original)) variants.push(null, 'x', {}, original.slice(0, -1), [...original, original[0] ?? 0])
    else if (typeof original === 'object') variants.push(null, 'x', [], {}, { ...(original as Obj), __extra: 1 })
    for (const variant of variants) {
      if (JSON.stringify(variant) === JSON.stringify(original)) continue
      const mutated = json(state)
      ;(get(mutated, parentPath) as Obj)[key as string] = variant
      yield { path: `${path.join('.')} -> ${JSON.stringify(variant)?.slice(0, 40)}`, mutated }
    }
    if (!Array.isArray(get(state, parentPath))) {
      const mutated = json(state)
      delete (get(mutated, parentPath) as Obj)[key as string]
      yield { path: `${path.join('.')} -> <deleted>`, mutated }
    }
  }
}

const UNAVOIDABLE: RegExp[] = [
  /^matchId -> "/, /^config\.(roundPauseMs|targetScore) -> /, /^scores\.[^.]+ -> /, /^statuses\.[^.]+ -> "(active|leaving|eliminated)"$/,
  /^round\.boneyard\.\d+\.slotId -> /, /^round\.lastAccepted\.step -> /,
  // Етап 3Б: продължителността на раздаването след края му и времето на последния преход (само долна граница) не се извеждат.
  /^config\.dealMs -> /, /^updatedAt -> /,
]

check('[10] повредени snapshots при равенство и пауза: целеви повреди с точния код; матрица от единични промени', () => {
  // Пауза след равенство при блокиране с напуснал (и елиминиран) участник.
  let tie: DominoMatchState | null = null
  for (let seed = 1; seed <= 8000 && tie === null; seed += 1) {
    const m = new Match(4, 400 + seed, { target: UNLIMITED })
    m.leave('bob')
    m.playRound()
    if (m.state.lastRound!.result.kind === 'tie') tie = m.state
  }
  ok(tie !== null, 'a tie pause was found')
  const tieState = tie!
  eq(tieState.phase, 'round-pause')
  eq(tieState.lastRoundAward, { playerId: null, points: 0, reason: 'tie' })
  // Пауза с победител с точки.
  let win: DominoMatchState | null = null
  for (let seed = 1; seed <= 200 && win === null; seed += 1) {
    const m = new Match(4, 500 + seed, { target: UNLIMITED })
    m.playRound()
    if (m.state.lastRoundAward!.reason === 'winner' && m.state.lastRoundAward!.points > 0) win = m.state
  }
  const winState = win!
  const codes = (value: unknown): string[] => [...new Set(findDominoMatchViolations(value).map((violation) => violation.code))].sort()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = any
  const mutate = (state: DominoMatchState, edit: (copy: Loose) => void): unknown => { const copy = json(state) as Loose; edit(copy); return copy }
  const expectCode = (value: unknown, code: string, message: string): void => { ok(codes(value).includes(code), `${message}: expected ${code}, got ${codes(value).join(',') || 'nothing'}`) }
  expectCode(mutate(tieState, (s) => { s.lastRoundAward = { playerId: s.lastRound.result.tiedPlayerIds[0], points: 0, reason: 'winner' } }), 'match-summary', 'a winner award on a tie')
  expectCode(mutate(tieState, (s) => { s.lastRoundAward = { playerId: null, points: 0, reason: 'departed-winner' } }), 'match-summary', 'a departed award on a tie')
  expectCode(mutate(tieState, (s) => { s.lastRoundAward.points = 1 }), 'match-summary', 'points for a tie')
  expectCode(mutate(tieState, (s) => { s.lastRoundAward.playerId = 'ann' }), 'match-summary', 'a recipient for a tie')
  expectCode(mutate(tieState, (s) => { s.lastRoundAward = null }), 'match-summary', 'a tie without its award')
  expectCode(mutate(tieState, (s) => { s.lastRound = null }), 'match-summary', 'a pause without a summary')
  expectCode(mutate(tieState, (s) => { s.lastRound.result = { kind: 'winner', winnerId: s.lastRound.starterId, awardedPoints: 0 } }), 'match-summary', 'a tie turned into a win')
  expectCode(mutate(tieState, (s) => { s.lastRound.nextStarter.reason = 'winner' }), 'match-summary', 'the repeat starter turned into a winner')
  expectCode(mutate(tieState, (s) => { s.phase = 'round-active' }), 'match-phase', 'an active phase on a finished round')
  expectCode(mutate(tieState, (s) => { s.statuses.bob = 'leaving' }), 'match-players', 'leaving in a pause')
  expectCode(mutate(tieState, (s) => { s.result = { winnerId: 'ann', reason: 'target' } }), 'match-result', 'a result in a pause')
  expectCode(mutate(winState, (s) => { s.lastRoundAward.reason = 'tie'; s.lastRoundAward.playerId = null; s.lastRoundAward.points = 0 }), 'match-summary', 'a tie award on a win')
  expectCode(mutate(winState, (s) => { s.scores[s.lastRoundAward.playerId] = 0 }), 'match-scores', 'the award is missing from the scores')
  expectCode(mutate(winState, (s) => { s.lastRoundAward.reason = 'departed-winner'; s.lastRoundAward.playerId = null; s.lastRoundAward.points = 0 }), 'match-summary', 'a departed award for a player with the right to win')
  // Матрица.
  let total = 0
  let caught = 0
  const unknown: string[] = []
  for (const state of [tieState, winState]) {
    eq(findDominoMatchViolations(state), [])
    for (const { path, mutated } of mutations(json(state) as unknown as Obj)) {
      total += 1
      if (findDominoMatchViolations(mutated).length > 0) { caught += 1; continue }
      // Известно ограничение от Етап 1В: при БЛОКИРАН рунд lastAccepted.playerId не се извежда от състоянието.
      const blockedMemory = /^round\.lastAccepted\.playerId -> "/.test(path) && state.round.end !== null && state.round.end.reason === 'blocked'
      if (!blockedMemory && !UNAVOIDABLE.some((pattern) => pattern.test(path))) unknown.push(path)
    }
  }
  if (unknown.length > 0) throw new Error(`${unknown.length} mutations passed the validator: ${[...new Set(unknown.map((entry) => entry.replace(/\.\d+/g, '.#').replace(/ -> .*$/, '')))].slice(0, 30).join(' | ')}`)
  ok(caught / total > 0.95, `${caught} of ${total} single mutations were caught`)
  console.log(`        мутации (равенство + пауза): ${total}, хванати ${caught}`)
})

// ── [11] Еднакви проекции при различни скрити данни (и за напусналите) ──────

/** Разменя скритите плочки (ръцете извън `keep` и купчината); null, ако близнакът е невалиден или същият. */
function hiddenTwin(state: DominoMatchState, keep: readonly string[], rng: () => number): DominoMatchState | null {
  if (state.round.status !== 'playing') return null
  const twin = json(state)
  const owners = state.round.playerOrder.filter((id) => !keep.includes(id))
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

/** Една стъпка (човек през клиентския вход, напуснал — през доверения) със същото решение и в двата близнака. */
function stepBoth(a: DominoMatchState, b: DominoMatchState, rng: () => number): [DominoMatchCommandResult, DominoMatchCommandResult] {
  const command = nextGameCommand(a, rng)
  if (getDominoBotTurn(a) !== null) {
    const decision = decisionOf(command)
    return [botApply(a, createDominoTrustedBotCommand(a, decision)), botApply(b, createDominoTrustedBotCommand(b, decision))]
  }
  return [asClient(a, command, command.playerId as string), asClient(b, command, command.playerId as string)]
}

check('[11] еднакви защитени проекции и изгледи при различни скрити данни — и за напусналите зрители (тяхната собствена ръка също е скрита)', () => {
  const rng = makeRng(111)
  let compared = 0
  let departedCompared = 0
  for (let seed = 1; seed <= 16; seed += 1) {
    const m = new Match(4, 600 + seed, { target: UNLIMITED })
    m.leave('bob')
    m.playRound()
    m.startNext()
    m.stepUntil((state) => state.round.chain.ends !== null)
    m.leave(m.state.round.playerOrder.find((id) => id !== m.state.round.currentPlayerId && m.state.statuses[id] === 'active')!)
    for (let stepIndex = 0; stepIndex < 12 && m.state.phase === 'round-active'; stepIndex += 1) {
      const state = m.state
      const mover = state.round.currentPlayerId!
      for (const viewer of [...state.playerOrder, null, 'stranger']) {
        if (viewer === mover) continue
        const viewerActive = viewer !== null && state.statuses[viewer] === 'active'
        const keep = viewerActive ? [mover, viewer] : [mover]
        const twin = hiddenTwin(state, keep, rng)
        if (twin === null) continue
        eq(canon(createDominoMatchView(twin, viewer)), canon(createDominoMatchView(state, viewer)), `the view of ${String(viewer)} before the step`)
        const [ra, rb] = stepBoth(state, twin, makeRng(seed * 100 + stepIndex))
        if (ra.status !== 'accepted' || rb.status !== 'accepted') throw new Error('both twins must accept the same action')
        eq(canon(projectDominoMatchEvents(rb.events, viewer, rb.state)), canon(projectDominoMatchEvents(ra.events, viewer, ra.state)), `the events for ${String(viewer)} depend on hidden tiles`)
        eq(canon(createDominoMatchView(rb.state, viewer)), canon(createDominoMatchView(ra.state, viewer)), `the view of ${String(viewer)} after the step`)
        compared += 1
        if (viewer !== null && !viewerActive && state.playerOrder.includes(viewer)) departedCompared += 1
      }
      m.step()
    }
  }
  ok(compared > 300 && departedCompared > 80, `${compared} twin comparisons, ${departedCompared} for departed viewers`)
})

// ── [12] Еднакъв публичен изглед за всички наблюдатели ──────────────────────

check('[12] еднакъв публичен изглед за всички наблюдатели и за напусналите — един изглед на преход е достатъчен (основа за R5)', () => {
  let states = 0
  for (let seed = 1; seed <= 10; seed += 1) {
    const m = new Match(4, 700 + seed, { target: 60 })
    m.leave('cid')
    for (let guard = 0; guard < 3000 && m.state.phase !== 'finished'; guard += 1) {
      if (m.state.phase === 'round-active') m.step()
      else m.startNext()
      if (guard % 5 !== 0) continue
      const state = m.state
      const reference = canon(createDominoMatchView(state, null))
      const spectators: Array<string | null> = [null, 'stranger', 'zed', '', 'Ann', ' ann', '__proto__', ...state.playerOrder.filter((id) => state.statuses[id] !== 'active')]
      for (const viewer of spectators) eq(canon(createDominoMatchView(state, viewer)), reference, `the public view for ${JSON.stringify(viewer)}`)
      for (const player of state.playerOrder.filter((id) => state.statuses[id] === 'active')) {
        const view = createDominoMatchView(state, player)
        // Участникът с право вижда публичното + своята ръка и действия; всичко останало е като на наблюдателя.
        eq(canon({ ...view, round: { ...view.round, viewer: { playerId: null, role: 'spectator' }, own: null } }), reference, `the player ${player} differs only by his own part`)
      }
      states += 1
    }
  }
  ok(states > 100, `${states} states compared`)
})

// ── [13] Независим оракул за позволените действия ───────────────────────────

check('[13] независим оракул: позволените действия в изгледа на клиента и на бота съвпадат с изчислените само по ръката, краищата и купчината', () => {
  let compared = 0
  let botCompared = 0
  for (const n of [2, 4] as const) {
    for (let seed = 1; seed <= 20; seed += 1) {
      const m = new Match(n, 800 + seed, { target: UNLIMITED })
      if (n === 4) m.leave('dan')
      for (let guard = 0; guard < 2000 && m.state.phase !== 'finished' && m.state.roundNo <= 3; guard += 1) {
        const state = m.state
        if (state.phase === 'round-active') {
          const mover = state.round.currentPlayerId!
          const expected = oracleActions(state.round.hands[mover]!, state.round.chain.ends, state.round.mandatoryTile, state.round.boneyard.map((slot) => slot.slotId))
          const bot = getDominoBotTurn(state)
          const actions = bot !== null ? bot.view.own!.actions : createDominoMatchView(state, mover).round.own!.actions
          eq(canon(actions), canon(expected), `${n}/${seed}: the actions of ${mover}`)
          if (bot !== null) botCompared += 1
          // Останалите участници нямат действия.
          for (const other of state.playerOrder.filter((id) => id !== mover && state.statuses[id] === 'active')) eq(createDominoMatchView(state, other).round.own!.actions, { moves: [], draw: null })
          compared += 1
          m.step()
        } else m.startNext()
      }
    }
  }
  ok(compared > 2000 && botCompared > 100, `${compared} turns compared (${botCompared} bot turns)`)
})

// ── [14] Регресия: сценариите от одита ──────────────────────────────────────

check('[14] регресия на сценариите от одита: D1 (семе 7), R1 (еднакви мачове), R2 (ann кара bob да напусне), R3 (произволна идентичност във фабриката)', () => {
  // D1 — точно сценарият от одита: двама, цел 1 000 000, семе 7; клиентът извежда {roundNo:1, turnSeq:20}.
  const d1 = new Match(2, 7, { matchId: 'm1', target: UNLIMITED })
  d1.playRound()
  const derived = { type: 'start-next-round', matchId: 'm1', roundNo: 1, turnSeq: d1.state.round.turnSeq }
  eq(canon(derived), canon(createDominoStartNextRoundCommand(d1.state)), 'the client-derivable payload is the server command')
  eq(rejected(asClient(d1.state, derived, 'bob')).reason, 'malformed-command', 'D1: refused on the client entry')
  eq(d1.state.phase, 'round-pause', 'D1: the pause is not skipped')
  // R1 — място на A в B, напускане на A в B.
  const a = new Match(2, 3, { matchId: 'A' })
  const b = new Match(2, 3, { matchId: 'B' })
  ok(sameExceptMatchId(a.state, b.state), 'identical matches')
  const place = nextGameCommand(a.state, makeRng(1))
  eq(rejected(asClient(b.state, place, place.playerId as string)).reason, 'wrong-match', 'R1: a move of A on B')
  eq(rejected(asClient(b.state, leaveOf(a.state, 'ann'), 'ann')).reason, 'wrong-match', 'R1: a departure for A on B')
  // R2 — профилът на ann праща {type:'leave', playerId:'bob'}.
  const c = new Match(4, 4, { matchId: 'C' })
  eq(rejected(asClient(c.state, leaveOf(c.state, 'bob'), 'ann')).reason, 'actor-mismatch', 'R2: ann cannot make bob leave')
  eq(c.state.statuses.bob, 'active')
  // R3 — произволен playerId, roundNo 99, turnSeq 12345 не могат да влязат в доверена команда.
  const d = new Match(4, 5, { matchId: 'D', target: UNLIMITED })
  d.leave(d.state.round.currentPlayerId!)
  throwsEngine(() => createDominoTrustedBotCommand(d.state, { type: 'place', playerId: 'anyone', roundNo: 99, turnSeq: 12345, step: 7, tile: 0 } as never), 'invalid-input', 'R3: a full command is not a decision')
  throwsEngine(() => createDominoTrustedBotCommand(d.state, { action: 'place', tile: 0, playerId: 'anyone' } as never), 'invalid-input', 'R3: no seat in a decision')
  const trusted = createDominoTrustedBotCommand(d.state, decisionOf(nextGameCommand(d.state, makeRng(1))))
  eq([trusted.playerId, trusted.roundNo, trusted.turnSeq, trusted.step, trusted.matchId], [d.state.round.currentPlayerId, d.state.round.roundNo, d.state.round.turnSeq, d.state.round.step, 'D'])
})

// ── [15] Изолация и документация ────────────────────────────────────────────

check('[15] изолация (същите файлове на двигателя, само вътрешни зависимости) и документация на Етап 3А', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  const expected = [
    'dominoChain.ts', 'dominoDeal.ts', 'dominoInvariants.ts', 'dominoLegalMoves.ts', 'dominoOpening.ts', 'dominoRandom.ts', 'dominoTiles.ts', 'index.ts',
    'dominoRound.ts', 'dominoRoundCommands.ts', 'dominoRoundView.ts', 'dominoScoring.ts', 'dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts',
    'dominoMatchPlayers.ts', 'dominoMatchBot.ts', 'dominoMatchTiming.ts', // Етап 3Б добави само модула за времето
    'dominoMatchControl.ts', // Етап 3В добави само модула за довършване на хода от бот
  ]
  eq(readdirSync(engineDir).sort(), [...expected].sort(), 'exactly the approved engine files')
  for (const file of ['dominoMatchCommands.ts', 'dominoMatchBot.ts', 'dominoRandom.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    const code = source.replace(/\/\/.*$/gm, '')
    ok(!/\b(Date|WebSocket|sqlite|Svara|Belot|Ludo|setTimeout|setInterval|require|process|console|Math\.random|performance)\b/.test(code), `${file}: no clock, timers, socket, database, other game or environment`)
  }
  const commands = readFileSync(join(engineDir, 'dominoMatchCommands.ts'), 'utf8')
  ok(!/export function applyDominoMatchCommand\b/.test(commands), 'the old shared entry is gone')
  ok(!Object.keys(engine).includes('applyDominoMatchCommand'), 'the engine does not export a shared entry')
  for (const name of ['applyDominoClientCommand', 'applyDominoSystemCommand', 'applyDominoTrustedBotCommand', 'createDominoTrustedBotCommand']) ok(Object.keys(engine).includes(name), `${name} is exported`)
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    'Етап 3А', 'applyDominoClientCommand', 'applyDominoSystemCommand', 'actorId', 'wrong-match', 'actor-mismatch', 'dominoTestRandom.ts', 'самоличност на обекта',
    'WeakSet', 'R5', '3Ж', 'check:domino-engine-stage3a', 'граница на доверие', 'случайно разпределение на местата',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  ok(!doc.includes('СЪМОСТОЯТЕЛНОСТ'), 'D2: the wrong term is gone')
})

// ── Резултат ────────────────────────────────────────────────────────────────

void ({} as DominoTrustedBotCommand)
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3A: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

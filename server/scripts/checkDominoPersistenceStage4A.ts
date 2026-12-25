/**
 * checkDominoPersistenceStage4A — Етап 4А на Домино: формат на устойчиво съхраненото състояние (snapshot), сериализация, десериализация,
 * строго валидиране и компенсиране на престоя.
 *
 *   [1]  Round-trip при 2 и 4 играчи във всички основни фази; байтова стабилност; продължаване със същите правила
 *   [2]  Замразеният формат v1: точните полета на всяко ниво; без runtime артефакти; компактност (150 рунда)
 *   [3]  Златните примери (scripts/fixtures/domino-snapshots/v1): зареждане, факти, байтова стабилност, продължаване
 *   [4]  Невалиден вход и JSON: тип, празен, отрязан на всяка позиция, излишни знаци, дълбоко влагане — без изключение
 *   [5]  Вид и версия: неподдържани версии и категориите 'newer-version' / 'corrupted'
 *   [6]  Полета и типове на обвивката: липсващи, неочаквани, грешни типове; невалиден `expected`
 *   [7]  Повредени игрови състояния: целеви повреди + структурна матрица (излишно / липсващо поле, друг тип) на всяко ниво
 *   [8]  Ревизии: типове, стойности, долна граница, несъответствие с ключа на записа
 *   [9]  Времена на записа, срокове на състоянието и краен резултат
 *   [10] Размер: граница преди разбора; най-лошият допустим snapshot
 *   [11] Престой 1 s / 30 s / 5 min / 1 h / 24 h със stoppedAt и savedAt във всички активни фази
 *   [12] Особени случаи: изтекъл човешки срок, дължим ход на бот, отложено връщане, невалидно време, корекция на часовника, граници
 *   [13] Симулации: запис и прочитане след всеки преход и рестарти с престой срещу непрекъснат мач — същите правила и резултати
 *   [14] Ревизиите на реалния runtime: snapshot след всеки приет преход, долната граница, крайният резултат
 *   [15] Инвентар на игровите времена: същият мач, започнал по-късно, се различава САМО в изместваните полета
 *   [16] Измервания (локално, НЕ доказателство за VPS): размер, сериализация, десериализация, валидиране, изместване
 *   [17] Изолация и документация
 *
 * Пускане: npm run check:domino-persistence-stage4a (от папка server).
 * Златните примери на v1 са замразени. `-- --write-fixtures` записва само ЛИПСВАЩИТЕ файлове (никога не презаписва съществуващ пример).
 */
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_MAX_TIME_MS,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  chooseDominoFallbackBotDecision,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  findDominoMatchViolations,
  getDominoNextDueAction,
  isDominoResumePending,
  startDominoMatch,
  type DominoBotDecision,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import {
  DOMINO_GAME_TIME_FIELDS,
  DOMINO_SNAPSHOT_FORMAT,
  DOMINO_SNAPSHOT_MAX_CHARS,
  DOMINO_SNAPSHOT_VERSION,
  DominoSnapshotError,
  checkDominoSnapshotVersion,
  minimumDominoSnapshotRevision,
  parseDominoMatchSnapshot,
  restoreDominoSnapshotTime,
  serializeDominoMatchSnapshot,
  shiftDominoMatchTime,
  validateDominoMatchSnapshot,
  type DominoMatchSnapshot,
  type DominoSnapshotRejection,
  type DominoSnapshotValidation,
} from '../src/games/domino/persistence/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { commandOfDecision } from './dominoTestBot.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()
const FIXTURE_DIR = resolve(__dirname, 'fixtures/domino-snapshots/v1')
const WRITE_FIXTURES = process.argv.includes('--write-fixtures')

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
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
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
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const DOWNTIMES: readonly (readonly [string, number])[] = [['1 s', SECOND], ['30 s', 30 * SECOND], ['5 min', 5 * MINUTE], ['1 h', HOUR], ['24 h', DAY]]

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

function accepted(result: DominoMatchCommandResult, message: string): Accepted {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

function validSnapshot(result: DominoSnapshotValidation, message: string): DominoMatchSnapshot {
  if (result.status !== 'valid') throw new Error(`${message}: snapshot rejected ${JSON.stringify(result)}`)
  return result.snapshot
}

function rejection(result: DominoSnapshotValidation, reason: string, message: string, field?: string | null): DominoSnapshotRejection {
  if (result.status !== 'rejected') throw new Error(`${message}: expected a rejection (${reason}), but the snapshot is valid`)
  eq(result.reason, reason, `${message}: reason`)
  if (field !== undefined) eq(result.field, field, `${message}: field`)
  eq(Object.keys(result).sort(), ['category', 'field', 'reason', 'status', 'violations'], `${message}: the rejection has exactly the structured fields`)
  return result
}

/** Без изключение и никога валиден (за матриците). */
function mustReject(build: () => DominoSnapshotValidation, message: string): DominoSnapshotRejection {
  let result: DominoSnapshotValidation
  try {
    result = build()
  } catch (error) {
    throw new Error(`${message}: threw instead of rejecting: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (result.status !== 'rejected') throw new Error(`${message}: accepted`)
  assertions += 1
  return result
}

const snapshotText = (state: DominoMatchState, revision: number, savedAt = state.updatedAt, stoppedAt: number | null = null): string =>
  serializeDominoMatchSnapshot({ revision, savedAt, stoppedAt, state })
const envelope = (state: unknown, revision: number, savedAt: number, stoppedAt: number | null = null): Obj =>
  ({ format: DOMINO_SNAPSHOT_FORMAT, version: DOMINO_SNAPSHOT_VERSION, revision, savedAt, stoppedAt, state })

// ── Мач с изкуствен часовник и детерминиран модел на действията ────────────

const system = (state: DominoMatchState, command: unknown, now: number, random?: DominoRandomSource): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, random === undefined ? { now } : { now, random })
const client = (state: DominoMatchState, command: unknown, now: number, actorId: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId, now })
const isTurn = (state: DominoMatchState): boolean => state.phase === 'round-active' && state.timing !== null && state.timing.kind === 'turn'
const turnTimingOf = (state: DominoMatchState): Extract<NonNullable<DominoMatchState['timing']>, { kind: 'turn' }> => {
  const timing = state.timing
  if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected')
  return timing
}
const humanOnTurn = (state: DominoMatchState): boolean => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human'
const botOnTurn = (state: DominoMatchState): boolean => isTurn(state) && state.control[state.round.currentPlayerId!] === 'bot'

/** Действие на модела: вид, доверено време и (за човешки ход) решението. Времето винаги е относително към състоянието. */
type Action = { kind: 'leave' | 'resume' | 'next-round' | 'deal-end' | 'bot-act' | 'timeout' | 'human'; at: number; playerId?: string; decision?: DominoBotDecision }

function pickDecision(state: DominoMatchState, playerId: string, u: number): DominoBotDecision {
  const own = createDominoRoundView(state.round, playerId).own!
  const moves = own.actions.moves
  if (moves.length > 0) {
    const move = moves[Math.floor(u * moves.length)]!
    return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }
  }
  const slots = own.actions.draw!.slotIds
  return { action: 'draw', slotId: slots[Math.floor(u * slots.length)]! }
}

const drawNumbers = (rng: () => number): number[] => Array.from({ length: 8 }, () => rng())

/**
 * Следващото действие на модела — чиста функция от състоянието и предварително изтеглените числа. Всички времена са относителни към
 * състоянието (последния преход и сроковете), затова мач с изместени времена взема ТОЧНО същите решения в изместени моменти.
 */
function decide(state: DominoMatchState, r: readonly number[]): Action {
  const at0 = state.updatedAt
  const n = state.playerOrder.length
  const actives = state.playerOrder.filter((id) => state.statuses[id] === 'active')
  if (r[0]! < (n === 2 ? 0.004 : 0.006)) return { kind: 'leave', playerId: actives[Math.floor(r[1]! * actives.length)]!, at: at0 + 1 + Math.floor(r[2]! * 50) }
  const current = isTurn(state) ? state.round.currentPlayerId : null
  const replacedIdle = actives.filter((id) => state.control[id] === 'bot' && id !== current)
  if (replacedIdle.length > 0 && r[3]! < 0.08) return { kind: 'resume', playerId: replacedIdle[Math.floor(r[1]! * replacedIdle.length)]!, at: at0 + 1 + Math.floor(r[2]! * 50) }
  const timing = state.timing!
  if (state.phase === 'round-pause' && timing.kind === 'pause') return { kind: 'next-round', at: Math.max(at0, timing.endsAt) }
  if (timing.kind === 'deal') return { kind: 'deal-end', at: Math.max(at0, timing.endsAt) }
  const turn = turnTimingOf(state)
  const mover = state.round.currentPlayerId!
  const due = getDominoNextDueAction(state)!
  if (due.kind === 'bot-act') {
    // Закъсняло връщане в собствения ход (след човешкия срок, ботът още не е действал) → отложено връщане.
    if (state.statuses[mover] === 'active' && !isDominoResumePending(state, mover) && r[4]! < 0.2) return { kind: 'resume', playerId: mover, at: Math.max(at0, turn.deadlineAt + 1 + Math.floor(r[5]! * 40)) }
    return { kind: 'bot-act', at: Math.max(at0, due.dueAt) }
  }
  const remaining = turn.deadlineAt - at0
  if (r[4]! < 0.07 || remaining <= 1) return { kind: 'timeout', at: Math.max(at0, turn.deadlineAt) }
  return { kind: 'human', at: at0 + 1 + Math.floor(r[5]! * Math.min(remaining - 1, 6000)), decision: pickDecision(state, mover, r[6]!) }
}

/** „Спокоен“ модел за златните примери: без напускания, връщания и timeout (освен при изчерпано време). */
function calm(state: DominoMatchState, u: number, thinkMs = 1200): Action {
  const timing = state.timing!
  if (state.phase === 'round-pause' && timing.kind === 'pause') return { kind: 'next-round', at: Math.max(state.updatedAt, timing.endsAt) }
  if (timing.kind === 'deal') return { kind: 'deal-end', at: Math.max(state.updatedAt, timing.endsAt) }
  const due = getDominoNextDueAction(state)!
  if (due.kind === 'bot-act') return { kind: 'bot-act', at: Math.max(state.updatedAt, due.dueAt) }
  const remaining = turnTimingOf(state).deadlineAt - state.updatedAt
  if (remaining <= 1) return { kind: 'timeout', at: Math.max(state.updatedAt, turnTimingOf(state).deadlineAt) }
  return { kind: 'human', at: state.updatedAt + Math.min(thinkMs, remaining - 1), decision: pickDecision(state, state.round.currentPlayerId!, u) }
}

type TableOptions = { start?: number; matchId?: string; targetScore?: number; turnSeconds?: number; playerIds?: string[] }

/** Маса с изкуствен часовник: състоянието на двигателя и броят приети преходи (ревизията на runtime = 1 + преходите). */
class Table {
  state: DominoMatchState
  transitions = 0
  readonly random: DominoRandomSource
  readonly rng: () => number
  constructor(n: 2 | 4, seed: number, options: TableOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    const { start = T0, matchId = `m-${n}-${seed}`, playerIds = idsFor(n), ...rest } = options
    this.state = startDominoMatch({ matchId, playerIds, random: this.random, seedSource: seeded(seed + 7777), now: start, ...rest })
  }
  get revision(): number { return 1 + this.transitions }
  take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    this.state = outcome.state
    this.transitions += 1
    return outcome.events
  }
  apply(action: Action): DominoMatchEvent[] {
    const state = this.state
    const label = `${state.matchId} ${action.kind}@${action.at}`
    switch (action.kind) {
      case 'leave':
        return this.take(client(state, { type: 'leave', matchId: state.matchId, playerId: action.playerId }, action.at, action.playerId!), label)
      case 'resume':
        return this.take(client(state, { type: 'resume', matchId: state.matchId, playerId: action.playerId, controlEpoch: state.controlEpoch[action.playerId!] }, action.at, action.playerId!), label)
      case 'next-round':
        return this.take(system(state, createDominoStartNextRoundCommand(state), action.at, this.random), label)
      case 'deal-end':
        return this.take(system(state, { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo }, action.at), label)
      case 'bot-act':
      case 'timeout':
        return this.take(system(state, getDominoNextDueAction(state)!.command, action.at), label)
      case 'human': {
        const mover = state.round.currentPlayerId!
        const view = createDominoRoundView(state.round, mover)
        return this.take(client(state, commandOfDecision(view, action.decision!, state.matchId), action.at, mover), label)
      }
    }
  }
  /** Спокойно напредване до условието (true) или до края на мача (false). */
  until(predicate: (state: DominoMatchState) => boolean, limit = 6000): boolean {
    for (let guard = 0; guard < limit; guard += 1) {
      if (predicate(this.state)) return true
      if (this.state.phase === 'finished') return false
      this.apply(calm(this.state, this.rng()))
    }
    throw new Error('the match did not reach the condition')
  }
  timeout(): DominoMatchEvent[] {
    return this.apply({ kind: 'timeout', at: Math.max(this.state.updatedAt, turnTimingOf(this.state).deadlineAt) })
  }
}

/** Независимият оракул за изместването (същите полета се доказват емпирично в [15]). */
function oracleShift(state: DominoMatchState, offset: number): Loose {
  const copy: Loose = json(state)
  copy.updatedAt += offset
  const timing = copy.timing
  if (timing !== null) {
    timing.startedAt += offset
    if ('endsAt' in timing) timing.endsAt += offset
    if ('deadlineAt' in timing) timing.deadlineAt += offset
    if (timing.botActionAt !== null && timing.botActionAt !== undefined) timing.botActionAt += offset
    if (timing.resumeRequestedAt !== null && timing.resumeRequestedAt !== undefined) timing.resumeRequestedAt += offset
  }
  return copy
}

/** Състоянието без игровите времена (за сравнение на всичко останало). */
function withoutTimes(state: DominoMatchState): string {
  const copy: Loose = json(state)
  delete copy.updatedAt
  if (copy.timing !== null) for (const key of ['startedAt', 'endsAt', 'deadlineAt', 'botActionAt', 'resumeRequestedAt']) delete copy.timing[key]
  return canon(copy)
}

// ── Състояния по фази (основа на златните примери и на матриците) ──────────

type Facts = {
  matchId: string
  revision: number
  savedAt: number
  stoppedAt: number | null
  players: number
  phase: string
  roundNo: number
  roundPlayers: number
  timing: string | null
  step: number
  boneyard: number
  statuses: Record<string, string>
  control: Record<string, string>
  resumePending: boolean
  scores: Record<string, number>
  result: unknown
}

function factsOf(snapshot: DominoMatchSnapshot): Facts {
  const state = snapshot.state
  const timing = state.timing
  const kind = timing === null ? null : timing.kind === 'turn' ? (state.control[state.round.currentPlayerId!] === 'bot' ? 'bot-turn' : 'human-turn') : timing.kind
  return {
    matchId: state.matchId,
    revision: snapshot.revision,
    savedAt: snapshot.savedAt,
    stoppedAt: snapshot.stoppedAt,
    players: state.playerOrder.length,
    phase: state.phase,
    roundNo: state.roundNo,
    roundPlayers: state.round.playerOrder.length,
    timing: kind,
    step: state.round.step,
    boneyard: state.round.boneyard.length,
    statuses: { ...state.statuses },
    control: { ...state.control },
    resumePending: timing !== null && timing.kind === 'turn' && timing.resumeRequestedAt !== null,
    scores: { ...state.scores },
    result: state.result,
  }
}

type PhaseCase = { name: string; description: string; state: DominoMatchState; revision: number; savedAt: number; stoppedAt: number | null }

const caseOf = (name: string, description: string, table: Table, stoppedAt: number | null = null): PhaseCase =>
  ({ name, description, state: table.state, revision: table.revision, savedAt: table.state.updatedAt, stoppedAt })

/** Детерминираните състояния за всяка основна фаза (използват се и като златни примери). */
function buildPhaseCases(): PhaseCase[] {
  const cases: PhaseCase[] = []
  const deal = new Table(2, 101, { matchId: 'fx-deal-2p', targetScore: 30 })
  cases.push(caseOf('deal-2p', 'Начало на мач с двама: интервалът за раздаване, ревизия 1', deal))

  const human = new Table(2, 102, { matchId: 'fx-human-turn-2p', targetScore: 30 })
  human.until((state) => humanOnTurn(state) && state.round.chain.tiles.length >= 3 && state.round.step === 0)
  cases.push(caseOf('human-turn-2p', 'Ход на човек в първия рунд (три плочки във веригата)', human))

  const draw = new Table(2, 103, { matchId: 'fx-draw-2p', targetScore: 30 })
  draw.until((state) => humanOnTurn(state) && state.round.step > 0)
  cases.push(caseOf('draw-2p', 'Човек след теглене в същия ход (стъпка > 0; срокът не е рестартиран)', draw))

  const bot = new Table(2, 104, { matchId: 'fx-bot-turn-2p', targetScore: 30 })
  bot.until(humanOnTurn)
  const replaced = bot.state.round.currentPlayerId!
  bot.timeout()
  bot.until((state) => botOnTurn(state) && state.round.currentPlayerId === replaced)
  cases.push(caseOf('bot-turn-2p', 'Ход на временно заместен (бот със срок botActionAt след 1–2 s)', bot))

  const deferred = new Table(2, 105, { matchId: 'fx-deferred-2p', targetScore: 30 })
  deferred.until(humanOnTurn)
  const late = deferred.state.round.currentPlayerId!
  deferred.timeout()
  deferred.until((state) => botOnTurn(state) && state.round.currentPlayerId === late)
  deferred.apply({ kind: 'resume', playerId: late, at: turnTimingOf(deferred.state).deadlineAt + 2500 })
  cases.push(caseOf('deferred-resume-2p', 'Отложено връщане: поискано след човешкия срок, ботът още не е действал', deferred))

  const pause = new Table(2, 106, { matchId: 'fx-pause-2p', targetScore: 30 })
  pause.until((state) => state.phase === 'round-pause')
  cases.push(caseOf('round-pause-2p', 'Пауза между рундовете (обобщение и начисляване на рунда)', pause))

  const humanWin = new Table(2, 107, { matchId: 'fx-finished-human-2p', targetScore: 20 })
  humanWin.until(() => false)
  cases.push(caseOf('finished-human-2p', 'Приключил мач: човешка победа по цел (winnerControlledByBot = false)', humanWin))

  for (let seed = 108; ; seed += 1) {
    const table = new Table(2, seed, { matchId: 'fx-finished-bot-2p', targetScore: 20 })
    table.until(humanOnTurn)
    const replacedSeat = table.state.round.currentPlayerId!
    table.timeout()
    table.until(() => false)
    if (table.state.result!.winnerId === replacedSeat && table.state.result!.winnerControlledByBot) {
      cases.push(caseOf('finished-bot-2p', 'Приключил мач: победа чрез бот по цел (winnerControlledByBot = true)', table))
      break
    }
    if (seed > 400) throw new Error('no bot win found')
  }

  const leaving = new Table(4, 109, { matchId: 'fx-leaving-4p', targetScore: 60 })
  leaving.until((state) => humanOnTurn(state) && state.round.chain.tiles.length >= 2)
  const leaver = leaving.state.playerOrder.find((id) => id !== leaving.state.round.currentPlayerId)!
  leaving.apply({ kind: 'leave', playerId: leaver, at: leaving.state.updatedAt + 500 })
  cases.push(caseOf('leaving-4p', 'Доброволно напуснал в рунда (leaving): ботът довършва мястото му', leaving))

  const three = new Table(4, 110, { matchId: 'fx-three-remaining-4p', targetScore: 60 })
  three.until((state) => humanOnTurn(state) && state.round.chain.tiles.length >= 2)
  three.apply({ kind: 'leave', playerId: three.state.playerOrder.find((id) => id !== three.state.round.currentPlayerId)!, at: three.state.updatedAt + 500 })
  three.until((state) => state.roundNo >= 2 && state.round.playerOrder.length === 3 && humanOnTurn(state))
  cases.push(caseOf('three-remaining-4p', 'Мач, започнал с четирима: рунд с трима оставащи (купчина 7 в началото)', three))

  const last = new Table(4, 111, { matchId: 'fx-last-remaining-4p', targetScore: 60 })
  last.until(humanOnTurn)
  for (const playerId of last.state.playerOrder.slice(0, 3)) last.apply({ kind: 'leave', playerId, at: last.state.updatedAt + 300 })
  cases.push(caseOf('last-remaining-4p', 'Приключил мач: победа на последния останал (last-remaining)', last))

  const stopped = new Table(4, 112, { matchId: 'fx-stopped-4p', targetScore: 60 })
  stopped.until((state) => humanOnTurn(state) && state.round.chain.tiles.length >= 4)
  cases.push(caseOf('stopped-human-turn-4p', 'Ход на човек при контролирано спиране (stoppedAt = 3 s след последния запис)', stopped, stopped.state.updatedAt + 3000))
  return cases
}

/** Задължителният смисъл на всеки златен пример (не зависи от манифеста). */
const REQUIRED_FACTS: Record<string, (facts: Facts) => boolean> = {
  'deal-2p': (f) => f.players === 2 && f.phase === 'round-active' && f.timing === 'deal' && f.revision === 1 && f.roundNo === 1,
  'human-turn-2p': (f) => f.players === 2 && f.timing === 'human-turn' && f.step === 0,
  'draw-2p': (f) => f.timing === 'human-turn' && f.step > 0,
  'bot-turn-2p': (f) => f.timing === 'bot-turn' && Object.values(f.statuses).every((s) => s === 'active') && !f.resumePending,
  'deferred-resume-2p': (f) => f.timing === 'bot-turn' && f.resumePending,
  'round-pause-2p': (f) => f.phase === 'round-pause' && f.timing === 'pause',
  'finished-human-2p': (f) => f.phase === 'finished' && (f.result as Loose).reason === 'target' && (f.result as Loose).winnerControlledByBot === false,
  'finished-bot-2p': (f) => f.phase === 'finished' && (f.result as Loose).reason === 'target' && (f.result as Loose).winnerControlledByBot === true,
  'leaving-4p': (f) => f.players === 4 && Object.values(f.statuses).filter((s) => s === 'leaving').length === 1 && f.phase === 'round-active',
  'three-remaining-4p': (f) => f.players === 4 && f.roundPlayers === 3 && f.roundNo >= 2 && Object.values(f.statuses).filter((s) => s === 'eliminated').length === 1,
  'last-remaining-4p': (f) => f.phase === 'finished' && (f.result as Loose).reason === 'last-remaining',
  'stopped-human-turn-4p': (f) => f.players === 4 && f.timing === 'human-turn' && f.stoppedAt === f.savedAt + 3000,
}

let phaseCasesMemo: PhaseCase[] | null = null
const phaseCases = (): PhaseCase[] => (phaseCasesMemo ??= buildPhaseCases())
const textOf = (item: PhaseCase): string => snapshotText(item.state, item.revision, item.savedAt, item.stoppedAt)

/** Пробни състояния от симулациите (за измерванията в [16]). */
const SAMPLE: { state: DominoMatchState; revision: number }[] = []

// ── Записване на липсващите златни примери (само с --write-fixtures) ───────

if (WRITE_FIXTURES) {
  mkdirSync(FIXTURE_DIR, { recursive: true })
  const manifestPath = join(FIXTURE_DIR, 'manifest.json')
  const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: number; fixtures: Obj[] }) : { version: DOMINO_SNAPSHOT_VERSION, fixtures: [] as Obj[] }
  for (const item of phaseCases()) {
    const file = `${item.name}.json`
    if (existsSync(join(FIXTURE_DIR, file))) continue
    const text = textOf(item)
    writeFileSync(join(FIXTURE_DIR, file), text, 'utf8')
    manifest.fixtures.push({ file, name: item.name, description: item.description, facts: factsOf(validSnapshot(parseDominoMatchSnapshot(text), item.name)) })
    console.log(`  WRITE ${file}`)
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

// ── [1] Round-trip ──────────────────────────────────────────────────────────

/** Продължаване от възстановеното състояние: дължимото действие (и човешки ход) дава същия резултат като от оригинала. */
function assertSameContinuation(original: DominoMatchState, restored: DominoMatchState, label: string, offset = 0): void {
  if (original.phase === 'finished') {
    eq(getDominoNextDueAction(restored), null, `${label}: nothing is due after the end`)
    return
  }
  const due = getDominoNextDueAction(original)!
  const dueRestored = getDominoNextDueAction(restored)!
  eq(dueRestored.kind, due.kind, `${label}: the same due action`)
  eq(dueRestored.dueAt, due.dueAt + offset, `${label}: the due time is shifted exactly`)
  const random = due.kind === 'start-next-round' ? 4242 : null
  const a = system(original, due.command, Math.max(original.updatedAt, due.dueAt), random === null ? undefined : seeded(random))
  const b = system(restored, dueRestored.command, Math.max(restored.updatedAt, dueRestored.dueAt), random === null ? undefined : seeded(random))
  eq(canon(oracleShift(accepted(a, `${label}: original`).state, offset)), canon(accepted(b, `${label}: restored`).state), `${label}: the due action gives the same state`)
  if (humanOnTurn(original)) {
    const mover = original.round.currentPlayerId!
    const decision = pickDecision(original, mover, 0.37)
    const viewA = createDominoRoundView(original.round, mover)
    const viewB = createDominoRoundView(restored.round, mover)
    const ra = client(original, commandOfDecision(viewA, decision, original.matchId), original.updatedAt + 1, mover)
    const rb = client(restored, commandOfDecision(viewB, decision, restored.matchId), restored.updatedAt + 1, mover)
    eq(canon(oracleShift(accepted(ra, `${label}: human original`).state, offset)), canon(accepted(rb, `${label}: human restored`).state), `${label}: a human move gives the same state`)
  }
}

check('[1] round-trip при 2 и 4 играчи във всички основни фази: точно същото състояние, байтова стабилност, вход без промяна, продължаване със същите правила', () => {
  const cases = phaseCases()
  eq(cases.length, 12)
  const covered = new Set<string>()
  for (const item of cases) {
    const before = canon(item.state)
    const text = textOf(item)
    eq(canon(item.state), before, `${item.name}: the input is not changed`)
    const parsed = validSnapshot(parseDominoMatchSnapshot(text, { matchId: item.state.matchId, revision: item.revision }), item.name)
    eq(Object.keys(parsed), ['format', 'version', 'revision', 'savedAt', 'stoppedAt', 'state'], `${item.name}: the envelope in the fixed order`)
    eq([parsed.format, parsed.version, parsed.revision, parsed.savedAt, parsed.stoppedAt], [DOMINO_SNAPSHOT_FORMAT, DOMINO_SNAPSHOT_VERSION, item.revision, item.savedAt, item.stoppedAt])
    eq(canon(parsed.state), canon(item.state), `${item.name}: exactly the engine state`)
    eq(JSON.stringify(parsed.state), JSON.stringify(item.state), `${item.name}: the same field order`)
    eq(serializeDominoMatchSnapshot({ revision: parsed.revision, savedAt: parsed.savedAt, stoppedAt: parsed.stoppedAt, state: parsed.state }), text, `${item.name}: byte-stable`)
    eq(findDominoMatchViolations(parsed.state), [], `${item.name}: the engine accepts the restored state`)
    // Замразен вход: сериализацията не пипа състоянието.
    const frozen = json(item.state)
    const deepFreeze = (value: unknown): void => { if (value !== null && typeof value === 'object') { Object.freeze(value); for (const inner of Object.values(value)) deepFreeze(inner) } }
    deepFreeze(frozen)
    eq(snapshotText(frozen, item.revision, item.savedAt, item.stoppedAt), text, `${item.name}: a frozen input serializes the same`)
    assertSameContinuation(item.state, parsed.state, item.name)
    covered.add(factsOf(parsed).timing ?? 'finished')
    covered.add(`players-${item.state.playerOrder.length}`)
  }
  for (const kind of ['deal', 'human-turn', 'bot-turn', 'pause', 'finished', 'players-2', 'players-4']) ok(covered.has(kind), `coverage: ${kind}`)
  // stoppedAt по подразбиране е null.
  const item = cases[1]!
  eq(validSnapshot(parseDominoMatchSnapshot(serializeDominoMatchSnapshot({ revision: item.revision, savedAt: item.savedAt, state: item.state })), 'default').stoppedAt, null)
})

// ── [2] Замразеният формат v1 ───────────────────────────────────────────────

/** Точните полета на всяко ниво на формат v1 (промяна → нова версия на формата + златни примери + миграция). */
const V1_SHAPE = {
  envelope: ['format', 'version', 'revision', 'savedAt', 'stoppedAt', 'state'],
  state: ['formatVersion', 'matchId', 'playerOrder', 'initialPlayerCount', 'config', 'scores', 'statuses', 'control', 'controlEpoch', 'botSeed', 'phase', 'roundNo', 'turnSeq', 'round', 'lastRound', 'lastRoundAward', 'result', 'timing', 'updatedAt'],
  config: ['targetScore', 'roundPauseMs', 'turnSeconds', 'dealMs'],
  round: ['roundNo', 'playerOrder', 'starterId', 'hands', 'boneyard', 'chain', 'mandatoryTile', 'status', 'currentPlayerId', 'turnSeq', 'step', 'consecutivePasses', 'lastAccepted', 'end'],
  chain: ['tiles', 'ends'],
  chainTile: ['tile', 'side', 'flipped'],
  ends: ['left', 'right'],
  slot: ['slotId', 'tile'],
  lastAccepted: ['playerId', 'turnSeq', 'step', 'action'],
  summary: ['roundNo', 'endReason', 'starterId', 'players', 'result', 'nextStarter'],
  summaryPlayer: ['playerId', 'tiles', 'pips'],
  award: ['playerId', 'points', 'reason'],
  result: ['winnerId', 'reason', 'winnerControlledByBot'],
  timingDeal: ['kind', 'roundNo', 'startedAt', 'endsAt'],
  timingTurn: ['kind', 'roundNo', 'turnSeq', 'startedAt', 'deadlineAt', 'botActionAt', 'resumeRequestedAt'],
  timingPause: ['kind', 'roundNo', 'startedAt', 'endsAt'],
}

function assertV1Shape(snapshot: Loose, label: string): void {
  const keys = (value: unknown): string[] => Object.keys(value as Obj)
  eq(keys(snapshot), V1_SHAPE.envelope, `${label}: envelope`)
  const state = snapshot.state
  eq(keys(state), V1_SHAPE.state, `${label}: state`)
  eq(keys(state.config), V1_SHAPE.config)
  eq(keys(state.round), V1_SHAPE.round)
  eq(keys(state.round.chain), V1_SHAPE.chain)
  for (const tile of state.round.chain.tiles) eq(keys(tile), V1_SHAPE.chainTile)
  if (state.round.chain.ends !== null) eq(keys(state.round.chain.ends), V1_SHAPE.ends)
  for (const slot of state.round.boneyard) eq(keys(slot), V1_SHAPE.slot)
  if (state.round.lastAccepted !== null) eq(keys(state.round.lastAccepted), V1_SHAPE.lastAccepted)
  if (state.round.end !== null) ok(['reason', 'winnerId'].join() === keys(state.round.end).join() || keys(state.round.end).join() === 'reason', `${label}: round.end`)
  if (state.lastRound !== null) {
    eq(keys(state.lastRound), V1_SHAPE.summary)
    for (const player of state.lastRound.players) eq(keys(player), V1_SHAPE.summaryPlayer)
  }
  if (state.lastRoundAward !== null) eq(keys(state.lastRoundAward), V1_SHAPE.award)
  if (state.result !== null) eq(keys(state.result), V1_SHAPE.result)
  if (state.timing !== null) eq(keys(state.timing), state.timing.kind === 'turn' ? V1_SHAPE.timingTurn : state.timing.kind === 'deal' ? V1_SHAPE.timingDeal : V1_SHAPE.timingPause)
  for (const id of state.playerOrder) {
    ok(Array.isArray(state.round.hands[id]) || !state.round.playerOrder.includes(id), `${label}: hands`)
    ok(typeof state.scores[id] === 'number' && typeof state.controlEpoch[id] === 'number', `${label}: per-player records`)
  }
}

check('[2] замразеният формат v1: точните полета на всяко ниво; само данни (без таймери, callback-и, Promise, кешове, история); компактност при 150 рунда', () => {
  for (const item of phaseCases()) {
    const text = textOf(item)
    assertV1Shape(JSON.parse(text), item.name)
    // Само обикновени данни: JSON без загуба; нищо от runtime.
    for (const forbidden of ['instance', 'cache', 'timer', 'handle', 'listener', 'events', 'view', 'delivery', 'lifecycle', 'history', 'processedCommands', 'promise']) {
      ok(!new RegExp(`"${forbidden}"\\s*:`, 'i').test(text), `${item.name}: no "${forbidden}" field`)
    }
  }
  // Компактност: дълъг мач (150 рунда) — размерът не расте с броя на рундовете (само с цифрите на броячите).
  const table = new Table(2, 909, { matchId: 'compact', targetScore: 1_000_000 })
  const sizes: number[] = []
  let rounds = 0
  while (rounds < 150) {
    if (table.state.phase === 'round-pause') rounds += 1
    table.apply(calm(table.state, table.rng(), 200))
    if (table.transitions % 7 === 0) sizes[table.state.roundNo] = Math.max(sizes[table.state.roundNo] ?? 0, snapshotText(table.state, table.revision).length)
  }
  const early = Math.max(...sizes.slice(1, 30).filter((size) => size !== undefined))
  const late = Math.max(...sizes.slice(120, 151).filter((size) => size !== undefined))
  console.log(`        компактност: най-голям snapshot в рундове 1–29 — ${early} знака; в рундове 120–150 — ${late} знака (ревизия ${table.revision})`)
  ok(late - early < 64, `the size does not grow with the rounds (${early} → ${late})`)
})

// ── [3] Златните примери ────────────────────────────────────────────────────

check('[3] златните примери v1 (scripts/fixtures/domino-snapshots/v1): зареждане, задължителните факти, байтова стабилност, продължаване на играта', () => {
  ok(existsSync(FIXTURE_DIR), 'the v1 fixtures exist (run with --write-fixtures once to create the missing ones)')
  eq(FIXTURE_DIR.endsWith(`v${DOMINO_SNAPSHOT_VERSION}`), true, 'the directory is versioned')
  const manifest = JSON.parse(readFileSync(join(FIXTURE_DIR, 'manifest.json'), 'utf8')) as { version: number; fixtures: { file: string; name: string; description: string; facts: Facts }[] }
  eq(manifest.version, DOMINO_SNAPSHOT_VERSION)
  eq(manifest.fixtures.map((fixture) => fixture.name).sort(), Object.keys(REQUIRED_FACTS).sort(), 'every required fixture is in the manifest')
  eq(readdirSync(FIXTURE_DIR).sort(), ['manifest.json', ...manifest.fixtures.map((fixture) => fixture.file)].sort(), 'exactly the manifest files')
  for (const fixture of manifest.fixtures) {
    const text = readFileSync(join(FIXTURE_DIR, fixture.file), 'utf8')
    const snapshot = validSnapshot(parseDominoMatchSnapshot(text, { matchId: fixture.facts.matchId, revision: fixture.facts.revision }), fixture.name)
    eq(snapshot.version, DOMINO_SNAPSHOT_VERSION)
    const facts = factsOf(snapshot)
    eq(facts, fixture.facts, `${fixture.name}: the facts of the manifest`)
    ok(REQUIRED_FACTS[fixture.name]!(facts), `${fixture.name}: the required meaning`)
    assertV1Shape(JSON.parse(text), fixture.name)
    eq(serializeDominoMatchSnapshot({ revision: snapshot.revision, savedAt: snapshot.savedAt, stoppedAt: snapshot.stoppedAt, state: snapshot.state }), text, `${fixture.name}: byte-stable`)
    // Играта продължава от примера (дължимото действие и човешки ход се приемат от двигателя).
    const state = snapshot.state
    if (state.phase === 'finished') {
      eq(getDominoNextDueAction(state), null)
      eq(client(state, { type: 'leave', matchId: state.matchId, playerId: state.result!.winnerId }, state.updatedAt + 1, state.result!.winnerId).status, 'rejected')
    } else {
      const due = getDominoNextDueAction(state)!
      accepted(system(state, due.command, Math.max(state.updatedAt, due.dueAt), seeded(5)), `${fixture.name}: the due action`)
      if (humanOnTurn(state)) {
        const mover = state.round.currentPlayerId!
        accepted(client(state, commandOfDecision(createDominoRoundView(state.round, mover), pickDecision(state, mover, 0.5), state.matchId), state.updatedAt + 1, mover), `${fixture.name}: a human move`)
      }
      // Възстановяване на времето от примера.
      const restored = restoreDominoSnapshotTime(snapshot, (snapshot.stoppedAt ?? snapshot.savedAt) + 5 * MINUTE)
      eq(restored.status, 'restored', `${fixture.name}: time restore`)
    }
  }
  console.log(`        ${manifest.fixtures.length} примера: ${manifest.fixtures.map((fixture) => fixture.name).join(', ')}`)
})

// ── [4] Невалиден вход и JSON ───────────────────────────────────────────────

check('[4] невалиден вход и JSON: не-низ, празен, отрязан на всяка позиция, излишни знаци, дълбоко влагане — отказ без изключение', () => {
  for (const value of [undefined, null, 7, true, {}, [], Buffer.from('{}'), new String('{}')]) rejection(parseDominoMatchSnapshot(value), 'invalid-input', `input ${typeof value}`)
  for (const text of ['', ' ', '{', '}', '[', 'nul', 'undefined', 'NaN', '{"format":', "{'format':'domino-match'}", '{"a":1,}', '\u0000', '{"format":"domino-match"}{}']) {
    rejection(parseDominoMatchSnapshot(text), 'invalid-json', `text ${JSON.stringify(text)}`)
  }
  for (const text of ['null', '7', '"x"', 'true', '[]', '[1,2]']) rejection(parseDominoMatchSnapshot(text), 'not-an-object', `JSON ${text}`)
  // Отрязан snapshot на всяка позиция: никога валиден, никога изключение.
  const text = textOf(phaseCases()[5]!)
  let cuts = 0
  for (let length = 0; length < text.length; length += 1) {
    mustReject(() => parseDominoMatchSnapshot(text.slice(0, length)), `cut at ${length}`)
    cuts += 1
  }
  // Повредени отделни знаци: всеки резултат е отказ или валиден snapshot (без частично зареждане и без изключение).
  const rng = makeRng(4)
  let flips = 0
  let flipsAccepted = 0
  for (let index = 0; index < 3000; index += 1) {
    const position = Math.floor(rng() * text.length)
    const replacement = '{}[]",:0123456789abcdefnulltrue-'[Math.floor(rng() * 33)] ?? 'x'
    const corrupted = text.slice(0, position) + replacement + text.slice(position + 1)
    if (corrupted === text) continue
    let result: DominoSnapshotValidation
    try {
      result = parseDominoMatchSnapshot(corrupted)
    } catch (error) {
      throw new Error(`flip at ${position}: threw ${String(error)}`)
    }
    flips += 1
    if (result.status === 'valid') {
      flipsAccepted += 1
      eq(findDominoMatchViolations(result.snapshot.state), [], 'an accepted flip is a fully valid state')
    }
  }
  console.log(`        отрязвания ${cuts} (всички отказани); единични повредени знаци ${flips} (приети като напълно валидно друго състояние: ${flipsAccepted})`)
  // Излишни знаци след JSON и BOM.
  rejection(parseDominoMatchSnapshot(`${text}x`), 'invalid-json', 'trailing garbage')
  rejection(parseDominoMatchSnapshot(`﻿${text}`), 'invalid-json', 'BOM')
  eq(parseDominoMatchSnapshot(` \n${text}\n `).status, 'valid', 'JSON whitespace is allowed')
  // Дълбоко влагане в рамките на границата на размера: отказ, без изключение (и в обвивката, и в състоянието).
  const depth = 30_000
  rejection(parseDominoMatchSnapshot(`${'['.repeat(depth)}${']'.repeat(depth)}`), 'not-an-object', 'deep arrays')
  const deep = `${'{"a":'.repeat(6000)}1${'}'.repeat(6000)}`
  rejection(parseDominoMatchSnapshot(deep), 'unknown-format', 'deep objects')
  // Влагането се вгражда в текста (JSON.stringify би препълнил стека още в теста): ръката на първия играч → 30 000 вложени масива.
  const pauseState = phaseCases()[5]!.state
  const firstId = pauseState.playerOrder[0]!
  const handText = `"hands":{${JSON.stringify(firstId)}:${JSON.stringify(pauseState.round.hands[firstId])}`
  ok(text.split(handText).length === 2, 'the hand occurs once in the text')
  const deepHand = text.replace(handText, `"hands":{${JSON.stringify(firstId)}:${'['.repeat(30_000)}${']'.repeat(30_000)}`)
  ok(deepHand.length <= DOMINO_SNAPSHOT_MAX_CHARS, 'the deep state is within the size limit')
  rejection(parseDominoMatchSnapshot(deepHand), 'corrupted-state', 'deep nesting inside the state', 'state')
  // Дублиран ключ: JSON.parse запазва последния; резултатът минава ЦЯЛАТА проверка (иначе е отказ).
  const duplicated = text.replace('"revision":', '"revision":999999,"revision":')
  eq(validSnapshot(parseDominoMatchSnapshot(duplicated), 'duplicate key').revision, phaseCases()[5]!.revision, 'the last value wins and is fully checked')
})

// ── [5] Вид и версия ────────────────────────────────────────────────────────

check('[5] вид и версия: само версия 1; по-нова версия → категория newer-version (не е повреда на мача); всичко друго → corrupted', () => {
  const item = phaseCases()[1]!
  const base: Loose = JSON.parse(textOf(item))
  eq(checkDominoSnapshotVersion(base), { status: 'supported', version: 1 })
  const variant = (change: (value: Loose) => void): string => { const copy = json(base); change(copy); return JSON.stringify(copy) }
  for (const version of [2, 3, 17, 2 ** 31]) {
    const result = rejection(parseDominoMatchSnapshot(variant((value) => { value.version = version })), 'unsupported-version', `version ${version}`, 'version')
    eq(result.category, 'newer-version', `version ${version}: a newer format is not a corrupted match`)
  }
  // По-нова версия може да има други полета: проверката на версията е ПРЕДИ полетата.
  const newer = rejection(parseDominoMatchSnapshot(JSON.stringify({ format: DOMINO_SNAPSHOT_FORMAT, version: 2, somethingNew: true })), 'unsupported-version', 'newer with other fields')
  eq(newer.category, 'newer-version')
  for (const version of [0, -1, 1.5, 2 ** 53]) {
    const result = rejection(parseDominoMatchSnapshot(variant((value) => { value.version = version })), 'unsupported-version', `version ${version}`, 'version')
    eq(result.category, 'corrupted')
  }
  eq(rejection(parseDominoMatchSnapshot(textOf(item).replace('"version":1,', '"version":1e400,')), 'unsupported-version', 'version 1e400', 'version').category, 'corrupted')
  for (const version of ['1', null, true, [1], { v: 1 }]) rejection(parseDominoMatchSnapshot(variant((value) => { value.version = version })), 'invalid-type', `version ${JSON.stringify(version)}`, 'version')
  rejection(parseDominoMatchSnapshot(variant((value) => { delete value.version })), 'missing-field', 'no version', 'version')
  for (const format of ['svara-match', 'Domino-match', '', null, 1]) rejection(parseDominoMatchSnapshot(variant((value) => { value.format = format })), 'unknown-format', `format ${JSON.stringify(format)}`, 'format')
  rejection(parseDominoMatchSnapshot(variant((value) => { delete value.format })), 'unknown-format', 'no format', 'format')
  // Версията на състоянието е част от формат 1.
  for (const formatVersion of [2, 0, '1', null]) {
    const result = rejection(parseDominoMatchSnapshot(variant((value) => { value.state.formatVersion = formatVersion })), 'corrupted-state', `state.formatVersion ${String(formatVersion)}`, 'state')
    ok(result.violations.includes('match-structure'), 'the engine reports the structure')
  }
})

// ── [6] Полета и типове на обвивката ────────────────────────────────────────

check('[6] полета и типове на обвивката: липсващи и неочаквани полета, грешни типове; невалиден expected е грешка на сървъра', () => {
  const item = phaseCases()[3]!
  const base: Loose = JSON.parse(textOf(item))
  const variant = (change: (value: Loose) => void): string => { const copy = json(base); change(copy); return JSON.stringify(copy) }
  for (const key of ['revision', 'savedAt', 'stoppedAt', 'state']) rejection(parseDominoMatchSnapshot(variant((value) => { delete value[key] })), 'missing-field', `missing ${key}`, key)
  for (const key of ['matchId', 'instance', 'extra', '__proto__', 'constructor', 'toJSON']) {
    const text = textOf(item).replace(/}$/, `,${JSON.stringify(key)}:1}`)
    const result = rejection(parseDominoMatchSnapshot(text), 'unexpected-field', `extra ${key}`, null)
    ok(!JSON.stringify(result).includes(key) || key === 'extra' ? !JSON.stringify(result).includes('extra') : true, 'the untrusted key is not echoed')
  }
  for (const [key, values] of [
    ['revision', ['3', null, true, {}, []]],
    ['savedAt', ['1', null, false, {}, []]],
    ['stoppedAt', ['1', false, {}, []]],
    ['state', [null, 1, 'x', true, []]],
  ] as const) {
    for (const value of values) rejection(parseDominoMatchSnapshot(variant((copy) => { copy[key] = value })), 'invalid-type', `${key} = ${JSON.stringify(value)}`, key)
  }
  // validate отказва и обекти, които не са обикновени (клас, прокси с хвърлящ getter) — без изключение.
  class Envelope { constructor(readonly format = DOMINO_SNAPSHOT_FORMAT) {} }
  rejection(validateDominoMatchSnapshot(new Envelope()), 'not-an-object', 'class instance')
  const hostile = new Proxy(json(base), { get: () => { throw new Error('boom') }, ownKeys: () => { throw new Error('boom') } })
  mustReject(() => validateDominoMatchSnapshot(hostile), 'hostile proxy')
  const stateClass: Loose = json(base)
  stateClass.state = Object.assign(Object.create({ inherited: true }), stateClass.state)
  rejection(validateDominoMatchSnapshot(stateClass), 'invalid-type', 'state with a foreign prototype', 'state')
  // Невалиден expected / вход на сериализацията — грешка на сървъра (изключение), не отказ.
  for (const expected of [null, 7, { matchId: '' }, { matchId: 5 }, { revision: 0 }, { revision: 1.5 }, { revision: '3' }, { other: 1 }]) {
    assert.throws(() => parseDominoMatchSnapshot(textOf(item), expected as Loose), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'invalid-argument')
    assertions += 1
  }
  for (const input of [null, 7, { revision: 1, savedAt: 1, state: item.state, extra: 1 }]) {
    assert.throws(() => serializeDominoMatchSnapshot(input as Loose), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'invalid-argument')
    assertions += 1
  }
  // Сериализацията отказва невалиден snapshot (нищо за запис).
  for (const input of [
    { revision: 0, savedAt: item.savedAt, state: item.state },
    { revision: item.revision, savedAt: item.state.updatedAt - 1, state: item.state },
    { revision: item.revision, savedAt: item.savedAt, stoppedAt: item.savedAt - 1, state: item.state },
    { revision: item.revision, savedAt: item.savedAt, state: { ...item.state, extra: 1 } },
    { revision: item.revision, savedAt: item.savedAt, state: { ...item.state, botSeed: 'x' } },
  ]) {
    assert.throws(() => serializeDominoMatchSnapshot(input as Loose), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'invalid-snapshot' && error.rejection !== null)
    assertions += 1
  }
  const cyclic: Loose = json(item.state)
  cyclic.round.self = cyclic
  assert.throws(() => serializeDominoMatchSnapshot({ revision: item.revision, savedAt: item.savedAt, state: cyclic }), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'invalid-snapshot')
  assertions += 1
})

// ── [7] Повредени игрови състояния ──────────────────────────────────────────

type Path = (string | number)[]

/** Всички възли (пътища) на дърво от обикновени данни. */
function walk(value: unknown, path: Path = [], out: { path: Path; value: unknown }[] = []): { path: Path; value: unknown }[] {
  out.push({ path, value })
  if (Array.isArray(value)) value.forEach((inner, index) => walk(inner, [...path, index], out))
  else if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value as Obj)) walk(inner, [...path, key], out)
  return out
}

function setAt(root: Loose, path: Path, change: (parent: Loose, key: string | number) => void): void {
  let node = root
  for (const key of path.slice(0, -1)) node = node[key]
  change(node, path[path.length - 1]!)
}

const OTHER_TYPES: Record<string, unknown[]> = {
  number: ['7', null, true, {}, []],
  string: [7, null, true, {}, []],
  boolean: [1, 'true', null, {}, []],
  null: ['x', true, {}, []],
  object: [7, 'x', true, []],
  array: [7, 'x', null, {}],
}
const typeOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)

check('[7] повредени игрови състояния: целеви повреди с точна причина и структурна матрица на всяко ниво (излишно поле, липсващо поле, друг тип)', () => {
  const cases = phaseCases()
  const byName = (name: string): PhaseCase => cases.find((item) => item.name === name)!
  const corrupt = (item: PhaseCase, change: (state: Loose) => void): DominoSnapshotValidation => {
    const state: Loose = json(item.state)
    change(state)
    return validateDominoMatchSnapshot(envelope(state, item.revision, item.savedAt, item.stoppedAt))
  }
  const human = byName('human-turn-2p')
  const ids = human.state.playerOrder
  const targeted: [string, PhaseCase, (state: Loose) => void, string, string][] = [
    ['плочка в две ръце', human, (s) => { s.round.hands[ids[1]!].push(s.round.hands[ids[0]!][0]) }, 'corrupted-state', 'match-round'],
    ['плочка в ръка и във веригата', human, (s) => { s.round.hands[ids[0]!].push(s.round.chain.tiles[0].tile) }, 'corrupted-state', 'match-round'],
    ['повторена позиция в купчината', human, (s) => { s.round.boneyard[1].slotId = s.round.boneyard[0].slotId }, 'corrupted-state', 'match-round'],
    ['краищата не съвпадат с веригата', human, (s) => { s.round.chain.ends.left = (s.round.chain.ends.left + 1) % 7 }, 'corrupted-state', 'match-round'],
    ['непознат статус', human, (s) => { s.statuses[ids[0]!] = 'away' }, 'corrupted-state', 'match-players'],
    ['управление без четност', human, (s) => { s.control[ids[0]!] = 'bot' }, 'corrupted-state', 'match-players'],
    ['невалидно семе', human, (s) => { s.botSeed = 'not-a-seed' }, 'corrupted-state', 'match-structure'],
    ['turnSeq на мача ≠ рунда', human, (s) => { s.turnSeq += 1 }, 'corrupted-state', 'match-round'],
    ['непознат играч в точките', human, (s) => { s.scores.eve = 0 }, 'corrupted-state', 'match-scores'],
    ['срокът на хода не е от началото', human, (s) => { s.timing.deadlineAt += 1 }, 'invalid-timing', 'match-timing'],
    ['началото е след последния преход', human, (s) => { s.timing.startedAt = s.updatedAt + 1; s.timing.deadlineAt = s.timing.startedAt + s.config.turnSeconds * 1000 }, 'invalid-timing', 'match-timing'],
    ['срок на бот за човешки ход', human, (s) => { s.timing.botActionAt = s.timing.startedAt + 1500 }, 'invalid-timing', 'match-timing'],
    ['срокът на бота е друг', byName('bot-turn-2p'), (s) => { s.timing.botActionAt += 1 }, 'invalid-timing', 'match-timing'],
    ['заявка преди срока', byName('deferred-resume-2p'), (s) => { s.timing.resumeRequestedAt = s.timing.deadlineAt - 1 }, 'invalid-timing', 'match-timing'],
    ['раздаването не е dealMs', byName('deal-2p'), (s) => { s.timing.endsAt += 1 }, 'invalid-timing', 'match-timing'],
    ['паузата не е roundPauseMs', byName('round-pause-2p'), (s) => { s.timing.endsAt -= 1 }, 'invalid-timing', 'match-timing'],
    ['обърнат winnerControlledByBot (човек)', byName('finished-human-2p'), (s) => { s.result.winnerControlledByBot = true }, 'invalid-result', 'match-result'],
    ['обърнат winnerControlledByBot (бот)', byName('finished-bot-2p'), (s) => { s.result.winnerControlledByBot = false }, 'invalid-result', 'match-result'],
    ['непозната причина за край', byName('finished-human-2p'), (s) => { s.result.reason = 'timeout' }, 'invalid-result', 'match-result'],
    ['победител извън мача', byName('finished-human-2p'), (s) => { s.result.winnerId = 'eve' }, 'invalid-result', 'match-result'],
    ['резултат в активен мач', human, (s) => { s.result = { winnerId: ids[0], reason: 'target', winnerControlledByBot: false } }, 'invalid-result', 'match-result'],
    ['last-remaining с двама активни', byName('last-remaining-4p'), (s) => { s.statuses[s.playerOrder[0]] = 'active'; s.control[s.playerOrder[0]] = 'human'; s.controlEpoch[s.playerOrder[0]] += 1 }, 'invalid-result', 'match-result'],
    ['липсващ резултат при край', byName('finished-bot-2p'), (s) => { s.result = null }, 'invalid-result', 'match-result'],
  ]
  for (const [label, item, change, reason, code] of targeted) {
    const result = rejection(corrupt(item, change), reason, label, 'state')
    ok(result.violations.includes(code as Loose), `${label}: engine code ${code} in ${JSON.stringify(result.violations)}`)
    eq(result.category, 'corrupted')
    // Без стойности и съобщения от състоянието.
    const shown = JSON.stringify(result)
    for (const secret of [item.state.botSeed, item.state.matchId, ...item.state.playerOrder]) ok(!shown.includes(secret), `${label}: no hidden data in the rejection`)
  }
  // Структурна матрица: излишно поле във всеки обект, липсващо поле, премахнат елемент на масив, стойност от друг тип — отказ без изключение.
  // Единственото изключение е мутация, която дава ДРУГО напълно валидно състояние (никой валидатор не може да я различи): тя е в изричен списък.
  let mutations = 0
  const acceptedAlternatives = new Set<string>()
  for (const item of cases) {
    const base = json(item.state)
    for (const { path, value } of walk(base)) {
      const apply = (change: (parent: Loose, key: string | number) => void, label: string): void => {
        const state: Loose = json(base)
        if (path.length === 0) change({ root: state }, 'root')
        else setAt(state, path, change)
        mutations += 1
        let result: DominoSnapshotValidation
        try {
          result = validateDominoMatchSnapshot(envelope(state, item.revision, item.savedAt, item.stoppedAt))
        } catch (error) {
          throw new Error(`${item.name} ${path.join('.')}: ${label}: threw ${String(error)}`)
        }
        assertions += 1
        if (result.status === 'valid') {
          eq(findDominoMatchViolations(result.snapshot.state), [], 'an accepted mutation is a fully valid state')
          acceptedAlternatives.add(`${item.name} ${path.join('.')}: ${label}`)
        }
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const state: Loose = json(base)
        let node = state
        for (const key of path) node = node[key]
        node.__extra = 1
        mustReject(() => validateDominoMatchSnapshot(envelope(state, item.revision, item.savedAt, item.stoppedAt)), `${item.name} ${path.join('.')}: extra field`)
        mutations += 1
      }
      if (path.length === 0) continue
      const last = path[path.length - 1]!
      if (typeof last === 'string') apply((parent, key) => { delete parent[key] }, 'missing field')
      else apply((parent, key) => { parent.splice(key as number, 1) }, 'removed element')
      for (const other of OTHER_TYPES[typeOf(value)]!) apply((parent, key) => { parent[key] = json(other) }, `type ${typeOf(other)}`)
    }
  }
  console.log(`        целеви повреди: ${targeted.length}; структурни мутации: ${mutations} (без изключение; приети като друго валидно състояние: ${acceptedAlternatives.size})`)
  for (const alternative of acceptedAlternatives) console.log(`          приета: ${alternative}`)
  ok(mutations > 9000, 'the matrix covers every level')
  // Изтрита заявка за отложено връщане = обикновен ход на заместен играч (валидно състояние, неразличимо без контролна сума — раздел 27).
  eq([...acceptedAlternatives], ['deferred-resume-2p timing.resumeRequestedAt: type null'], 'only the documented indistinguishable alternative')
})

// ── [8] Ревизии ─────────────────────────────────────────────────────────────

check('[8] ревизии: тип, стойност, долна граница спрямо състоянието, несъответствие с ключа на записа', () => {
  const cases = phaseCases()
  const item = cases.find((entry) => entry.name === 'three-remaining-4p')!
  const base: Loose = JSON.parse(textOf(item))
  const variant = (change: (value: Loose) => void): string => { const copy = json(base); change(copy); return JSON.stringify(copy) }
  for (const revision of [0, -1, 1.5, 2 ** 53, -0.5]) rejection(parseDominoMatchSnapshot(variant((value) => { value.revision = revision })), 'invalid-revision', `revision ${revision}`, 'revision')
  rejection(parseDominoMatchSnapshot(textOf(item).replace(/"revision":\d+/, '"revision":1e400')), 'invalid-revision', 'revision 1e400', 'revision')
  rejection(parseDominoMatchSnapshot(textOf(item).replace(/"revision":\d+/, '"revision":-0')), 'invalid-revision', 'revision -0', 'revision')
  const minimum = minimumDominoSnapshotRevision(item.state)
  ok(minimum <= item.revision && minimum > 1, `the lower bound ${minimum} ≤ the real revision ${item.revision}`)
  rejection(parseDominoMatchSnapshot(variant((value) => { value.revision = minimum - 1 })), 'invalid-revision', 'below the lower bound', 'revision')
  eq(parseDominoMatchSnapshot(variant((value) => { value.revision = minimum })).status, 'valid', 'exactly at the lower bound')
  eq(parseDominoMatchSnapshot(variant((value) => { value.revision = Number.MAX_SAFE_INTEGER })).status, 'valid', 'no upper bound beyond safe integers')
  // Ревизия 1 е само началото на мача.
  for (const entry of cases) {
    const result = parseDominoMatchSnapshot(snapshotText(entry.state, entry.state === cases[0]!.state ? 1 : entry.revision).replace(/"revision":\d+/, '"revision":1'))
    eq(result.status === 'valid', entry.name === 'deal-2p', `${entry.name}: revision 1 only at the start`)
  }
  // Ключът на записа (Етап 4Б): мачът и ревизията трябва да съвпадат.
  const text = textOf(item)
  eq(parseDominoMatchSnapshot(text, { matchId: item.state.matchId, revision: item.revision }).status, 'valid')
  rejection(parseDominoMatchSnapshot(text, { matchId: 'another-match' }), 'identity-mismatch', 'another match id', 'state.matchId')
  rejection(parseDominoMatchSnapshot(text, { revision: item.revision + 1 }), 'revision-mismatch', 'a newer revision in the store', 'revision')
  rejection(parseDominoMatchSnapshot(text, { revision: item.revision - 1 }), 'revision-mismatch', 'an older revision in the store', 'revision')
  // Долната граница никога не надхвърля реалната ревизия (в [13] и [14] — след всеки преход).
  for (const entry of cases) ok(minimumDominoSnapshotRevision(entry.state) <= entry.revision, `${entry.name}: bound`)
})

// ── [9] Времена на записа, срокове и краен резултат ─────────────────────────

check('[9] времена на записа (savedAt, stoppedAt): невалидни стойности и несъгласуваност със състоянието; срокове и краен резултат', () => {
  const item = phaseCases().find((entry) => entry.name === 'human-turn-2p')!
  const base: Loose = JSON.parse(textOf(item))
  const variant = (change: (value: Loose) => void): string => { const copy = json(base); change(copy); return JSON.stringify(copy) }
  const updatedAt = item.state.updatedAt
  for (const savedAt of [-1, 1.5, DOMINO_MAX_TIME_MS + 1, 2 ** 53, updatedAt - 1]) rejection(parseDominoMatchSnapshot(variant((value) => { value.savedAt = savedAt })), 'invalid-time', `savedAt ${savedAt}`, 'savedAt')
  rejection(parseDominoMatchSnapshot(textOf(item).replace(/"savedAt":\d+/, '"savedAt":-0')), 'invalid-time', 'savedAt -0', 'savedAt')
  // Числа извън double в текста (1e400 → Infinity при разбора; JSON.stringify не може да ги запише): отказ, не изключение.
  rejection(parseDominoMatchSnapshot(textOf(item).replace(/"savedAt":\d+/, '"savedAt":1e400')), 'invalid-time', 'savedAt 1e400', 'savedAt')
  rejection(parseDominoMatchSnapshot(textOf(item).replace(/"stoppedAt":null/, '"stoppedAt":-1e400')), 'invalid-time', 'stoppedAt -1e400', 'stoppedAt')
  eq(parseDominoMatchSnapshot(variant((value) => { value.savedAt = updatedAt + 5000 })).status, 'valid', 'a write after the transition')
  for (const stoppedAt of [-1, 1.5, DOMINO_MAX_TIME_MS + 1, item.savedAt - 1]) rejection(parseDominoMatchSnapshot(variant((value) => { value.stoppedAt = stoppedAt })), 'invalid-time', `stoppedAt ${stoppedAt}`, 'stoppedAt')
  eq(parseDominoMatchSnapshot(variant((value) => { value.stoppedAt = item.savedAt })).status, 'valid', 'stopped right at the last write')
  eq(parseDominoMatchSnapshot(variant((value) => { value.stoppedAt = item.savedAt + DAY })).status, 'valid', 'stopped a day after the last write')
  // Сроковете на състоянието и крайният резултат са с отделни причини (покрити и в [7]).
  rejection(parseDominoMatchSnapshot(variant((value) => { value.state.updatedAt = value.state.timing.startedAt - 1 })), 'invalid-timing', 'updatedAt before the start of the turn', 'state')
  rejection(parseDominoMatchSnapshot(variant((value) => { value.state.updatedAt = 1.5 })), 'invalid-timing', 'updatedAt not an integer', 'state')
  rejection(parseDominoMatchSnapshot(variant((value) => { value.state.timing.deadlineAt = null })), 'invalid-timing', 'no deadline', 'state')
  rejection(parseDominoMatchSnapshot(variant((value) => { value.state.timing = null })), 'invalid-timing', 'no timing in an active match', 'state')
  const finished = phaseCases().find((entry) => entry.name === 'finished-human-2p')!
  const finishedBase: Loose = JSON.parse(textOf(finished))
  finishedBase.state.timing = { kind: 'pause', roundNo: finishedBase.state.roundNo, startedAt: finishedBase.state.updatedAt, endsAt: finishedBase.state.updatedAt + 5000 }
  rejection(parseDominoMatchSnapshot(JSON.stringify(finishedBase)), 'invalid-timing', 'a deadline after the end', 'state')
})

// ── [10] Размер ─────────────────────────────────────────────────────────────

check('[10] размер: граница преди разбора; най-лошият допустим snapshot (идентификатори от 128 знака, които JSON екранира) е далеч под нея', () => {
  const text = textOf(phaseCases()[5]!)
  // Точно на границата — валиден (JSON позволява интервали); един знак над нея — отказ ПРЕДИ разбора.
  const padded = text + ' '.repeat(DOMINO_SNAPSHOT_MAX_CHARS - text.length)
  eq(padded.length, DOMINO_SNAPSHOT_MAX_CHARS)
  eq(parseDominoMatchSnapshot(padded).status, 'valid', 'exactly at the limit')
  rejection(parseDominoMatchSnapshot(`${padded} `), 'too-large', 'one character over the limit')
  // Огромен вход се отказва без разбор (бързо).
  const huge = `{${'"x":1,'.repeat(400_000)}"y":1}`
  const before = performance.now()
  rejection(parseDominoMatchSnapshot(huge), 'too-large', 'huge input')
  ok(performance.now() - before < 5, 'rejected without parsing')
  // Най-лошият допустим случай: 4 участници и мач с идентификатори от 128 знака, които JSON екранира (\u0001 → 6 знака).
  const id = (index: number): string => `${'\u0001'.repeat(127)}${index}`
  const table = new Table(4, 77, { matchId: '\u0002'.repeat(128), playerIds: [id(1), id(2), id(3), id(4)], targetScore: 60 })
  let largest = 0
  let largestBytes = 0
  let snapshots = 0
  for (let guard = 0; guard < 4000 && table.state.phase !== 'finished'; guard += 1) {
    const current = snapshotText(table.state, table.revision)
    snapshots += 1
    if (current.length > largest) { largest = current.length; largestBytes = Buffer.byteLength(current, 'utf8') }
    eq(parseDominoMatchSnapshot(current, { matchId: table.state.matchId, revision: table.revision }).status, 'valid')
    table.apply(calm(table.state, table.rng()))
  }
  console.log(`        най-лош допустим snapshot: ${largest} знака (${largestBytes} байта UTF-8) от ${snapshots}; граница ${DOMINO_SNAPSHOT_MAX_CHARS} знака (запас ×${(DOMINO_SNAPSHOT_MAX_CHARS / largest).toFixed(1)})`)
  ok(largest < DOMINO_SNAPSHOT_MAX_CHARS * 0.7, 'the worst legitimate snapshot is well under the limit')
})

// ── [11] Престой 1 s … 24 h ─────────────────────────────────────────────────

/** Проверява възстановяването на времето спрямо котвата: всички гаранции от dominoSnapshotTime.ts. */
function assertRestored(original: DominoMatchState, restore: Loose, anchorAt: number, recoveryAt: number, label: string): void {
  eq(restore.status, 'restored', `${label}: restored`)
  const shift = recoveryAt - anchorAt
  eq(restore.shiftMs, shift, `${label}: shift = R − anchor`)
  eq(restore.downtimeMs, Math.max(0, shift), `${label}: downtime is never negative`)
  eq(restore.clockRegressionMs, Math.max(0, -shift))
  const state: DominoMatchState = restore.state
  eq(canon(state), canon(oracleShift(original, shift)), `${label}: every game time is shifted exactly, nothing else`)
  eq(withoutTimes(state), withoutTimes(original), `${label}: hands, boneyard, chain, scores, control, seed, result are unchanged`)
  eq(findDominoMatchViolations(state), [], `${label}: valid`)
  ok(state.updatedAt <= recoveryAt, `${label}: updatedAt ≤ R`)
  const due = getDominoNextDueAction(original)!
  const after = getDominoNextDueAction(state)!
  eq(after.kind, due.kind)
  eq(after.dueAt - recoveryAt, due.dueAt - anchorAt, `${label}: the time left to the due action is kept`)
  if (due.dueAt <= anchorAt) ok(after.dueAt <= recoveryAt, `${label}: an expired deadline stays expired`)
  const timing = original.timing!
  const shifted = state.timing!
  eq(shifted.kind, timing.kind)
  if (timing.kind === 'turn' && shifted.kind === 'turn') {
    eq(shifted.deadlineAt - shifted.startedAt, timing.deadlineAt - timing.startedAt, `${label}: no new full timer`)
    if (timing.botActionAt !== null) eq(shifted.botActionAt! - shifted.startedAt, timing.botActionAt - timing.startedAt, `${label}: no new bot delay`)
    if (timing.resumeRequestedAt !== null) eq(shifted.resumeRequestedAt! - shifted.deadlineAt, timing.resumeRequestedAt - timing.deadlineAt, `${label}: the deferred resume is kept`)
  }
  eq(state.round, json(original.round), `${label}: no reshuffle`)
  // Новото състояние се записва и чете отново (нова ревизия не е нужна — ревизията е на runtime).
  eq(parseDominoMatchSnapshot(snapshotText(state, 99, recoveryAt)).status, 'valid', `${label}: the restored state can be saved again`)
}

check('[11] престой 1 s / 30 s / 5 min / 1 h / 24 h: със stoppedAt (точно) и със savedAt (приблизително) във всички активни фази', () => {
  let restores = 0
  const active = phaseCases().filter((item) => item.state.phase !== 'finished')
  for (const item of active) {
    for (const [name, downtime] of DOWNTIMES) {
      for (const gap of [0, 700]) {
        // Контролирано спиране: stoppedAt = последният запис + gap; R = stoppedAt + престоя.
        const stoppedAt = item.savedAt + gap
        const stopSnapshot = validSnapshot(parseDominoMatchSnapshot(snapshotText(item.state, item.revision, item.savedAt, stoppedAt)), item.name)
        const stopRestore = restoreDominoSnapshotTime(stopSnapshot, stoppedAt + downtime)
        assertRestored(item.state, stopRestore, stoppedAt, stoppedAt + downtime, `${item.name} stoppedAt ${name} gap ${gap}`)
        eq((stopRestore as Loose).anchor, 'stopped-at')
        eq((stopRestore as Loose).downtimeMs, downtime, `${item.name}: the compensated downtime is exactly the stop`)
        // Внезапен срив `gap` ms след последния запис: котвата е savedAt; изразходваното след записа се връща (одобреното приближение).
        const crashAt = item.savedAt + gap
        const savedSnapshot = validSnapshot(parseDominoMatchSnapshot(snapshotText(item.state, item.revision, item.savedAt, null)), item.name)
        const savedRestore = restoreDominoSnapshotTime(savedSnapshot, crashAt + downtime)
        assertRestored(item.state, savedRestore, item.savedAt, crashAt + downtime, `${item.name} savedAt ${name} gap ${gap}`)
        eq((savedRestore as Loose).anchor, 'saved-at')
        eq((savedRestore as Loose).downtimeMs, downtime + gap, `${item.name}: the time after the last write counts as downtime`)
        restores += 2
      }
    }
    // Продължаване след престоя: същият резултат като без престой (изместен).
    const restored = restoreDominoSnapshotTime(validSnapshot(parseDominoMatchSnapshot(textOf(item)), item.name), (item.stoppedAt ?? item.savedAt) + HOUR) as Loose
    assertSameContinuation(item.state, restored.state, `${item.name} after 1 h`, restored.shiftMs)
  }
  // Приключил мач: не се измества (моментът на края е исторически), резултатът е непроменен.
  for (const item of phaseCases().filter((entry) => entry.state.phase === 'finished')) {
    const snapshot = validSnapshot(parseDominoMatchSnapshot(textOf(item)), item.name)
    for (const [, downtime] of DOWNTIMES) {
      const restored = restoreDominoSnapshotTime(snapshot, item.savedAt + downtime) as Loose
      eq([restored.status, restored.shifted, restored.shiftMs, restored.downtimeMs], ['restored', false, 0, downtime])
      eq(canon(restored.state), canon(item.state), `${item.name}: unchanged, including the result`)
      eq(restored.state.result, item.state.result, `${item.name}: winnerControlledByBot unchanged`)
    }
  }
  console.log(`        ${restores} възстановявания в ${active.length} активни фази × 5 престоя × 2 отстояния × stoppedAt/savedAt`)
})

// ── [12] Особени случаи ─────────────────────────────────────────────────────

check('[12] особени случаи: изтекъл човешки срок, вече дължим бот, отложено връщане, изтекло раздаване и пауза, невалидно време, корекция на часовника, числови граници', () => {
  const byName = (name: string): PhaseCase => phaseCases().find((item) => item.name === name)!
  const restoreAt = (item: PhaseCase, stoppedAt: number | null, recoveryAt: number): Loose =>
    restoreDominoSnapshotTime(validSnapshot(parseDominoMatchSnapshot(snapshotText(item.state, item.revision, item.savedAt, stoppedAt)), item.name), recoveryAt)

  // Изтекъл човешки срок при контролирано спиране: остава изтекъл; timeout се приема веднага; човешки ход — turn-expired.
  const human = byName('human-turn-2p')
  const deadline = turnTimingOf(human.state).deadlineAt
  const stoppedAfter = deadline + 500
  const expired = restoreAt(human, stoppedAfter, stoppedAfter + 5 * MINUTE)
  assertRestored(human.state, expired, stoppedAfter, stoppedAfter + 5 * MINUTE, 'expired human deadline (stoppedAt)')
  const R = stoppedAfter + 5 * MINUTE
  const due = getDominoNextDueAction(expired.state)!
  ok(due.kind === 'turn-timeout' && due.dueAt <= R, 'the timeout is due at once')
  const mover = human.state.round.currentPlayerId!
  const late = client(expired.state, commandOfDecision(createDominoRoundView(expired.state.round, mover), pickDecision(expired.state, mover, 0.1), expired.state.matchId), R, mover)
  eq(late.status === 'rejected' ? late.reason : late.status, 'turn-expired', 'a human move after recovery is still too late')
  const timeoutAfter = accepted(system(expired.state, due.command, R), 'timeout after recovery')
  const timeoutBefore = accepted(system(human.state, getDominoNextDueAction(human.state)!.command, stoppedAfter), 'timeout before the stop')
  eq(canon(timeoutAfter.state), canon(oracleShift(timeoutBefore.state, R - stoppedAfter)), 'the takeover is the same as it would have been at the stop')
  // При внезапен срив (savedAt) същият срок НЕ е изтекъл: остава времето до него от последния запис — ограничението на приближението.
  const approximate = restoreAt(human, null, stoppedAfter + 5 * MINUTE)
  eq(turnTimingOf(approximate.state).deadlineAt - R, deadline - human.savedAt, 'savedAt: the time left at the last write is given back')
  ok(turnTimingOf(approximate.state).deadlineAt > R, 'savedAt: documented approximation — the deadline that passed after the last write is open again')
  ok(turnTimingOf(approximate.state).deadlineAt - turnTimingOf(approximate.state).startedAt === human.state.config.turnSeconds * 1000, 'still not a new full timer: the same turn')

  // Вече дължим ход на бот: остава дължим; bot-act се приема веднага със същото решение.
  const bot = byName('bot-turn-2p')
  const botActionAt = turnTimingOf(bot.state).botActionAt!
  const botStop = botActionAt + 300
  const botRestore = restoreAt(bot, botStop, botStop + HOUR)
  assertRestored(bot.state, botRestore, botStop, botStop + HOUR, 'bot already due')
  const botDue = getDominoNextDueAction(botRestore.state)!
  ok(botDue.kind === 'bot-act' && botDue.dueAt <= botStop + HOUR, 'bot-act is due at once')
  const botAfter = accepted(system(botRestore.state, botDue.command, botStop + HOUR), 'bot-act after recovery')
  const botBefore = accepted(system(bot.state, getDominoNextDueAction(bot.state)!.command, botStop), 'bot-act at the stop')
  eq(canon(botAfter.state), canon(oracleShift(botBefore.state, HOUR)), 'the bot makes the same decision')
  // Неизтекъл срок на бота: оставащото време се запазва (без ново закъснение 1–2 s).
  const botEarly = restoreAt(bot, bot.savedAt, bot.savedAt + 30 * SECOND)
  eq(turnTimingOf(botEarly.state).botActionAt! - (bot.savedAt + 30 * SECOND), botActionAt - bot.savedAt, 'the remaining bot delay is kept')

  // Отложено връщане: bot-act е дължим веднага; след него управлението е човешко (както без престой).
  const deferred = byName('deferred-resume-2p')
  for (const stoppedAt of [deferred.savedAt, null]) {
    const anchor = stoppedAt ?? deferred.savedAt
    const restored = restoreAt(deferred, stoppedAt, anchor + DAY)
    assertRestored(deferred.state, restored, anchor, anchor + DAY, `deferred resume (${stoppedAt === null ? 'savedAt' : 'stoppedAt'})`)
    ok(isDominoResumePending(restored.state, restored.state.round.currentPlayerId), 'the request is kept')
    const pendingDue = getDominoNextDueAction(restored.state)!
    ok(pendingDue.kind === 'bot-act' && pendingDue.dueAt <= anchor + DAY, 'the bot finishes the turn at once')
    const after = accepted(system(restored.state, pendingDue.command, anchor + DAY), 'bot-act of a deferred resume')
    const player = deferred.state.round.currentPlayerId!
    if (after.state.phase !== 'finished') eq(after.state.control[player], 'human', 'the control returns to the human afterwards')
  }

  // Изтекли раздаване и пауза: остават изтекли при stoppedAt.
  for (const name of ['deal-2p', 'round-pause-2p']) {
    const item = byName(name)
    const endsAt = (item.state.timing as Loose).endsAt as number
    const restored = restoreAt(item, endsAt + 50, endsAt + 50 + 30 * SECOND)
    assertRestored(item.state, restored, endsAt + 50, endsAt + 50 + 30 * SECOND, `${name} expired`)
    ok(getDominoNextDueAction(restored.state)!.dueAt <= endsAt + 50 + 30 * SECOND, `${name}: due at once`)
  }

  // Невалидно време на възстановяване и невалиден snapshot.
  const snapshot = validSnapshot(parseDominoMatchSnapshot(textOf(human)), 'human')
  for (const value of [Number.NaN, Infinity, -1, 1.5, -0, '1700000000000', null, undefined, DOMINO_MAX_TIME_MS + 1, 2 ** 53]) {
    eq(restoreDominoSnapshotTime(snapshot, value), { status: 'rejected', reason: 'invalid-recovery-time', snapshotRejection: null }, `recoveryAt ${String(value)}`)
  }
  const broken: Loose = json(snapshot)
  broken.revision = 0
  const brokenRestore = restoreDominoSnapshotTime(broken, human.savedAt + SECOND) as Loose
  eq([brokenRestore.status, brokenRestore.reason, brokenRestore.snapshotRejection?.reason], ['rejected', 'invalid-snapshot', 'invalid-revision'])
  eq(restoreDominoSnapshotTime('not a snapshot', human.savedAt).status, 'rejected')

  // Корекция на системния часовник: R преди котвата (назад) — престоят е 0, играта продължава точно от спирането; напред — също.
  for (const correction of [-HOUR, -DAY, -5 * MINUTE + SECOND, HOUR, DAY]) {
    const stoppedAt = human.savedAt + 2000
    const recoveryAt = stoppedAt + 5 * MINUTE + correction
    const restored = restoreAt(human, stoppedAt, recoveryAt)
    assertRestored(human.state, restored, stoppedAt, recoveryAt, `clock correction ${correction}`)
    if (recoveryAt < stoppedAt) {
      eq([restored.downtimeMs, restored.clockRegressionMs], [0, stoppedAt - recoveryAt], 'no negative downtime')
      ok(restored.shiftMs < 0, 'the game time is rebased to the new clock')
    }
    eq(turnTimingOf(restored.state).deadlineAt - recoveryAt, deadline - stoppedAt, 'the remaining time is exactly the time left at the stop')
  }
  // savedAt по-късно от R при срив (часовникът е върнат назад) — същото правило.
  const regression = restoreAt(human, null, human.savedAt - HOUR)
  assertRestored(human.state, regression, human.savedAt, human.savedAt - HOUR, 'savedAt after the recovery time')

  // Числови граници: резултат извън [0, DOMINO_MAX_TIME_MS] → отказ, без частичен резултат.
  const near = new Table(2, 55, { start: DOMINO_MAX_TIME_MS - 10 * MINUTE, matchId: 'near-max' })
  near.until(humanOnTurn)
  const nearSnapshot = validSnapshot(parseDominoMatchSnapshot(snapshotText(near.state, near.revision)), 'near max')
  eq(restoreDominoSnapshotTime(nearSnapshot, DOMINO_MAX_TIME_MS), { status: 'rejected', reason: 'time-out-of-range', snapshotRejection: null }, 'a deadline beyond the maximum time')
  const early = new Table(2, 56, { start: 1000, matchId: 'near-zero' })
  early.until(humanOnTurn)
  early.apply(calm(early.state, 0.3, 4000))
  early.until(humanOnTurn)
  const earlySnapshot = validSnapshot(parseDominoMatchSnapshot(snapshotText(early.state, early.revision)), 'near zero')
  ok(turnTimingOf(early.state).startedAt > 0, 'a turn start after 0')
  eq(restoreDominoSnapshotTime(earlySnapshot, 0).status, early.state.updatedAt === turnTimingOf(early.state).startedAt ? 'restored' : 'rejected', 'negative times are refused')
  eq(restoreDominoSnapshotTime({ ...earlySnapshot, stoppedAt: early.state.updatedAt + 10 }, 0).status, 'rejected', 'a start before 0 after the shift')
  assert.throws(() => shiftDominoMatchTime(human.state, 1.5), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'time-out-of-range')
  assert.throws(() => shiftDominoMatchTime(human.state, DOMINO_MAX_TIME_MS), (error: unknown) => error instanceof DominoSnapshotError && error.code === 'time-out-of-range')
  assertions += 2
  // Чистота: входът на възстановяването не се променя.
  const frozenInput = json(snapshot)
  const before = canon(frozenInput)
  restoreDominoSnapshotTime(frozenInput, human.savedAt + HOUR)
  eq(canon(frozenInput), before, 'the input is not changed')
})

// ── [13] Симулации със запис, прочитане и рестарти ─────────────────────────

type SimTally = {
  matches: number
  transitions: number
  roundTrips: number
  restarts: number
  stopped: number
  saved: number
  backward: number
  forward: number
  expiredAtStop: number
  phases: Record<string, number>
  boundGap: number
  humanWins: number
  botWins: number
  lastRemaining: number
}

/**
 * Два мача със същите семена и същия модел на действията: A — непрекъснат в паметта; B — записан и прочетен след ВСЕКИ преход и
 * рестартиран с престой (stoppedAt или savedAt, 1 s … 24 h, понякога с корекция на часовника). След всеки преход B е точно A с изместени
 * игрови времена; решенията, ботовете, точките и крайният резултат са същите.
 */
function simulatePersisted(n: 2 | 4, seed: number, tally: SimTally): string {
  const target = n === 2 ? 30 : 60
  const a = new Table(n, seed, { targetScore: target })
  const b = new Table(n, seed, { targetScore: target })
  const rngA = makeRng(seed + 17)
  const rngB = makeRng(seed + 17)
  const restartRng = makeRng(seed + 99)
  let offset = 0
  for (let guard = 0; guard < 20_000 && a.state.phase !== 'finished'; guard += 1) {
    const rA = drawNumbers(rngA)
    const rB = drawNumbers(rngB)
    const actionA = decide(a.state, rA)
    let actionB = decide(b.state, rB)
    eq([actionB.kind, actionB.at, actionB.decision], [actionA.kind, actionA.at + offset, actionA.decision], `seed=${seed}: the same decision`)
    if (restartRng() < 0.05) {
      const at0 = b.state.updatedAt
      const stopAt = at0 + Math.floor(restartRng() * (actionB.at - at0 + 1))
      const mode = restartRng() < 0.5 ? 'stopped' : 'saved'
      const downtime = DOWNTIMES[Math.floor(restartRng() * DOWNTIMES.length)]![1]
      const roll = restartRng()
      const correction = roll < 0.1 ? -HOUR : roll < 0.2 ? HOUR : 0
      const recoveryAt = stopAt + downtime + correction
      const text = snapshotText(b.state, b.revision, at0, mode === 'stopped' ? stopAt : null)
      const snapshot = validSnapshot(parseDominoMatchSnapshot(text, { matchId: b.state.matchId, revision: b.revision }), `seed=${seed} restart`)
      const restored = restoreDominoSnapshotTime(snapshot, recoveryAt)
      if (restored.status !== 'restored') throw new Error(`seed=${seed}: restore ${JSON.stringify(restored)}`)
      const anchorAt = mode === 'stopped' ? stopAt : at0
      eq(restored.shiftMs, recoveryAt - anchorAt)
      const dueBefore = getDominoNextDueAction(b.state)!
      const dueAfter = getDominoNextDueAction(restored.state)!
      if (mode === 'stopped' && dueBefore.dueAt <= stopAt) { ok(dueAfter.dueAt <= recoveryAt, 'expired stays expired'); tally.expiredAtStop += 1 }
      eq(dueAfter.dueAt - recoveryAt, dueBefore.dueAt - anchorAt, 'the remaining time is kept')
      const phase = b.state.phase === 'round-pause' ? 'pause' : b.state.timing!.kind === 'deal' ? 'deal' : isDominoResumePending(b.state, b.state.round.currentPlayerId!) ? 'deferred' : botOnTurn(b.state) ? 'bot-turn' : 'human-turn'
      tally.phases[phase] = (tally.phases[phase] ?? 0) + 1
      if (Object.values(b.state.statuses).includes('leaving')) tally.phases.leaving = (tally.phases.leaving ?? 0) + 1
      b.state = restored.state
      offset += restored.shiftMs
      tally.restarts += 1
      tally[mode] += 1
      if (correction < 0) tally.backward += 1
      if (correction > 0) tally.forward += 1
      actionB = decide(b.state, rB)
      eq([actionB.kind, actionB.at, actionB.decision], [actionA.kind, actionA.at + offset, actionA.decision], `seed=${seed}: the same decision after the restart`)
      ok(actionB.at >= recoveryAt, 'the next action is not before the recovery')
    }
    const eventsA = a.apply(actionA)
    const eventsB = b.apply(actionB)
    eq(eventsB.map((event) => event.type), eventsA.map((event) => event.type), 'the same events')
    // Запис и прочитане след всеки преход (B продължава от прочетеното състояние).
    const text = snapshotText(b.state, b.revision)
    const parsed = validSnapshot(parseDominoMatchSnapshot(text, { matchId: b.state.matchId, revision: b.revision }), `seed=${seed} round-trip`)
    eq(JSON.stringify(parsed.state), JSON.stringify(b.state), 'the round-trip is exact')
    b.state = parsed.state
    tally.roundTrips += 1
    tally.transitions += 1
    eq(canon(b.state), canon(oracleShift(a.state, offset)), `seed=${seed}: B is A with shifted game times`)
    const bound = minimumDominoSnapshotRevision(b.state)
    ok(bound <= b.revision, `seed=${seed}: the revision bound ${bound} ≤ ${b.revision}`)
    tally.boundGap += b.revision - bound
    if (SAMPLE.length < 6000 && tally.transitions % 7 === 0) SAMPLE.push({ state: b.state, revision: b.revision })
  }
  eq(a.state.phase, 'finished', `seed=${seed}: finished`)
  eq(b.state.phase, 'finished')
  eq(b.state.result, a.state.result, 'the same final result (winner, reason, winnerControlledByBot)')
  eq(b.state.scores, a.state.scores, 'the same points')
  eq(b.revision, a.revision, 'the same number of transitions')
  // Рестарт след края: без изместване.
  const finalSnapshot = validSnapshot(parseDominoMatchSnapshot(snapshotText(b.state, b.revision)), 'final')
  const finalRestore = restoreDominoSnapshotTime(finalSnapshot, b.state.updatedAt + DAY) as Loose
  eq(canon(finalRestore.state), canon(b.state), 'a finished match is not shifted')
  const result = a.state.result!
  if (result.reason === 'last-remaining') tally.lastRemaining += 1
  else if (result.winnerControlledByBot) tally.botWins += 1
  else tally.humanWins += 1
  tally.matches += 1
  return canon(b.state)
}

check('[13] симулации: 500 мача (250 × 2, 250 × 4) със запис и прочитане след всеки преход и рестарти с престой срещу непрекъснат мач — същите решения, ботове, точки и резултати', () => {
  const tally: SimTally = { matches: 0, transitions: 0, roundTrips: 0, restarts: 0, stopped: 0, saved: 0, backward: 0, forward: 0, expiredAtStop: 0, phases: {}, boundGap: 0, humanWins: 0, botWins: 0, lastRemaining: 0 }
  const finals: string[] = []
  for (const n of [2, 4] as const) for (let index = 1; index <= 250; index += 1) finals.push(simulatePersisted(n, 70_000 + n * 1000 + index, tally))
  // Детерминираност.
  eq(simulatePersisted(4, 70_000 + 4000 + 9, { ...tally, phases: {} }), finals[250 + 8]!, 'deterministic')
  console.log(`        ${tally.matches} мача; ${tally.transitions} прехода, всеки записан и прочетен; ${tally.restarts} рестарта (stoppedAt ${tally.stopped}, savedAt ${tally.saved}; часовник назад ${tally.backward}, напред ${tally.forward}; изтекъл срок при спирането ${tally.expiredAtStop})`)
  console.log(`        рестарти по фаза: ${JSON.stringify(tally.phases)}; победи — човек ${tally.humanWins}, бот ${tally.botWins}, последен останал ${tally.lastRemaining}; среден запас на долната граница на ревизията ${(tally.boundGap / tally.transitions).toFixed(1)}`)
  ok(tally.restarts > 300 && tally.stopped > 100 && tally.saved > 100 && tally.backward > 20 && tally.forward > 20 && tally.expiredAtStop > 10, `coverage of restarts: ${JSON.stringify(tally)}`)
  for (const phase of ['deal', 'human-turn', 'bot-turn', 'pause', 'deferred', 'leaving']) ok((tally.phases[phase] ?? 0) > 3, `restarts in ${phase}`)
  ok(tally.humanWins > 50 && tally.botWins > 20 && tally.lastRemaining > 10, 'coverage of results')
})

// ── [14] Ревизиите на реалния runtime ───────────────────────────────────────

check('[14] реалният runtime: snapshot след всеки приет преход (ревизията от уведомлението), долната граница, крайният резултат', () => {
  let snapshots = 0
  let finished = 0
  let maxGap = 0
  for (let seed = 1; seed <= 24; seed += 1) {
    const clock = new FakeClock(T0)
    const scheduler = new FakeScheduler(clock)
    const rng = makeRng(seed * 13)
    let runtime: DominoRuntime | null = null
    const onNotification = (notification: DominoRuntimeNotification): void => {
      if (notification.kind === 'match-faulted') throw new Error(`faulted: ${notification.faultCode}`)
      // Етап 4В: без трайн запис (както тук) стартът не може да се провали.
      if (notification.kind === 'match-start-failed') throw new Error('unexpected match-start-failed without persistence')
      const revision = notification.revision
      const state = runtime!.getMatchStateCopy(notification.matchId)!
      const text = snapshotText(state, revision)
      const snapshot = validSnapshot(parseDominoMatchSnapshot(text, { matchId: notification.matchId, revision }), `runtime ${notification.kind}`)
      eq(runtime!.getMatchInfo(notification.matchId)!.revision, revision, 'the revision of the runtime')
      const bound = minimumDominoSnapshotRevision(snapshot.state)
      ok(bound <= revision, `runtime: the bound ${bound} ≤ ${revision}`)
      maxGap = Math.max(maxGap, revision - bound)
      snapshots += 1
      if (notification.kind === 'match-finished') {
        eq(snapshot.state.result, notification.result, 'the snapshot carries the fixed result')
        finished += 1
        runtime!.acknowledgeMatchResult(notification.matchId, notification.instance, notification.revision)
      }
    }
    runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2) }, { onNotification })
    const id = `rt-${seed}`
    eq(runtime.startMatch({ matchId: id, playerIds: idsFor(seed % 2 === 0 ? 4 : 2), targetScore: seed % 2 === 0 ? 40 : 20 }).status, 'started')
    for (let guard = 0; guard < 5000; guard += 1) {
      const state = runtime.getMatchStateCopy(id)!
      if (state.phase === 'finished') break
      const actives = state.playerOrder.filter((player) => state.statuses[player] === 'active')
      const roll = rng()
      if (roll < 0.004 && actives.length > 1) {
        const who = actives[Math.floor(rng() * actives.length)]!
        eq(runtime.submitClientCommand(id, who, { type: 'leave', matchId: id, playerId: who }).status, 'accepted')
      } else if (roll < 0.05 && actives.some((player) => state.control[player] === 'bot' && player !== state.round.currentPlayerId)) {
        const who = actives.find((player) => state.control[player] === 'bot' && player !== state.round.currentPlayerId)!
        eq(runtime.submitClientCommand(id, who, { type: 'resume', matchId: id, playerId: who, controlEpoch: state.controlEpoch[who] }).status, 'accepted')
      } else if (humanOnTurn(state) && rng() > 0.08 && turnTimingOf(state).deadlineAt - clock.value > 2) {
        scheduler.advanceBy(1 + Math.floor(rng() * Math.min(turnTimingOf(state).deadlineAt - clock.value - 2, 3000)))
        const mover = state.round.currentPlayerId!
        const view = runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
        eq(runtime.submitClientCommand(id, mover, commandOfDecision(view, chooseDominoFallbackBotDecision(view), id)).status, 'accepted')
      } else {
        const timer = runtime.getMatchInfo(id)!.timer!
        scheduler.advanceTo(Math.max(clock.value, timer.dueAt))
      }
      scheduler.runImmediates()
    }
    eq(runtime.getMatchStateCopy(id)!.phase, 'finished', `${id}: finished`)
    runtime.stop()
  }
  console.log(`        24 мача в runtime (изкуствен часовник): ${snapshots} snapshot-а след приети преходи; приключили ${finished}; най-голям запас на долната граница ${maxGap}`)
  eq(finished, 24)
})

// ── [15] Инвентар на игровите времена ───────────────────────────────────────

/** Пътищата и стойностите на листата на дърво от данни. */
function leaves(value: unknown, path = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(value)) value.forEach((inner, index) => leaves(inner, `${path}[${index}]`, out))
  else if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value as Obj)) leaves(inner, path === '' ? key : `${path}.${key}`, out)
  else out.set(path, value)
  return out
}

check('[15] независим инвентар на игровите времена: същият мач, започнал Δ ms по-късно, се различава САМО в изместваните полета и точно с Δ', () => {
  const delta = 987_654_321
  const observed = new Set<string>()
  let states = 0
  for (const n of [2, 4] as const) {
    for (let index = 1; index <= 60; index += 1) {
      const seed = 90_000 + n * 100 + index
      const early = new Table(n, seed, { targetScore: n === 2 ? 30 : 60, matchId: `inv-${seed}` })
      const late = new Table(n, seed, { targetScore: n === 2 ? 30 : 60, matchId: `inv-${seed}`, start: T0 + delta })
      const rngEarly = makeRng(seed)
      const rngLate = makeRng(seed)
      for (let guard = 0; guard < 20_000 && early.state.phase !== 'finished'; guard += 1) {
        early.apply(decide(early.state, drawNumbers(rngEarly)))
        late.apply(decide(late.state, drawNumbers(rngLate)))
        const a = leaves(early.state)
        const b = leaves(late.state)
        eq([...a.keys()], [...b.keys()], 'the same structure')
        for (const [path, value] of a) {
          const other = b.get(path)
          if (other === value) continue
          ok(typeof value === 'number' && typeof other === 'number' && other - value === delta, `${path}: differs only by Δ`)
          observed.add(path)
        }
        eq(canon(shiftDominoMatchTime(early.state, delta)), canon(late.state), 'shiftDominoMatchTime is exactly the empirical difference')
        states += 1
      }
    }
  }
  eq([...observed].sort(), [...DOMINO_GAME_TIME_FIELDS].sort(), 'the empirical time fields are exactly DOMINO_GAME_TIME_FIELDS')
  console.log(`        ${states} двойки състояния; полета, зависещи от абсолютното време: ${[...observed].sort().join(', ')}`)
})

// ── [16] Измервания ─────────────────────────────────────────────────────────

function stats(values: number[]): string {
  const sorted = [...values].sort((x, y) => x - y)
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  const fmt = (value: number): string => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2))
  return `${fmt(at(0.5))} / ${fmt(at(0.95))} / ${fmt(at(0.99))} / ${fmt(sorted[sorted.length - 1]!)}`
}

check('[16] измервания (локално, НЕ доказателство за VPS): размер; сериализация с проверка; десериализация с проверка; само проверка; изместване', () => {
  ok(SAMPLE.length > 1000, `a sample of states (${SAMPLE.length})`)
  const texts = SAMPLE.map((item) => snapshotText(item.state, item.revision))
  const parsedSnapshots = texts.map((text) => validSnapshot(parseDominoMatchSnapshot(text), 'sample'))
  const measure = (fn: (index: number) => unknown): number[] => {
    for (let round = 0; round < 2; round += 1) for (let index = 0; index < SAMPLE.length; index += 1) fn(index)
    const times: number[] = []
    for (let index = 0; index < SAMPLE.length; index += 1) {
      const begin = performance.now()
      fn(index)
      times.push((performance.now() - begin) * 1000)
    }
    return times
  }
  const sizes = texts.map((text) => Buffer.byteLength(text, 'utf8'))
  const stringify = measure((index) => JSON.stringify(SAMPLE[index]!.state))
  const serialize = measure((index) => snapshotText(SAMPLE[index]!.state, SAMPLE[index]!.revision))
  const parse = measure((index) => parseDominoMatchSnapshot(texts[index]!))
  const validate = measure((index) => validateDominoMatchSnapshot(parsedSnapshots[index]!))
  const restore = measure((index) => restoreDominoSnapshotTime(parsedSnapshots[index]!, parsedSnapshots[index]!.savedAt + HOUR))
  const shift = measure((index) => (SAMPLE[index]!.state.phase === 'finished' ? null : shiftDominoMatchTime(SAMPLE[index]!.state, HOUR)))
  console.log(`        ${SAMPLE.length} състояния от [13] (p50 / p95 / p99 / max):`)
  console.log(`        размер на snapshot, байта:                             ${stats(sizes)}`)
  console.log(`        JSON.stringify на състоянието (база), µs:              ${stats(stringify)}`)
  console.log(`        сериализация с обратна проверка, µs:                   ${stats(serialize)}`)
  console.log(`        десериализация (JSON.parse + строга проверка), µs:     ${stats(parse)}`)
  console.log(`        само строга проверка на прочетен обект, µs:            ${stats(validate)}`)
  console.log(`        възстановяване на времето (проверка + изместване), µs: ${stats(restore)}`)
  console.log(`        само изместване на игровите времена, µs:               ${stats(shift)}`)
  ok(Math.max(...sizes) < DOMINO_SNAPSHOT_MAX_CHARS, 'every snapshot is under the limit')
})

// ── [17] Изолация и документация ────────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

check('[17] изолация: чисти модули, само двигателят; не са свързани с runtime и сървъра; документацията описва Етап 4А и решенията на собственика', () => {
  const persistenceDir = resolve(__dirname, '../src/games/domino/persistence')
  eq(readdirSync(persistenceDir).sort(), ['dominoSnapshot.ts', 'dominoSnapshotTime.ts', 'index.ts'])
  eq(readdirSync(resolve(__dirname, '../src/games/domino')).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  for (const file of readdirSync(persistenceDir)) {
    const source = readFileSync(join(persistenceDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier === '../engine/index.js' || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: only the engine and local imports (${imports.join(', ')})`)
    const code = stripComments(source)
    ok(!/\b(setTimeout|setInterval|setImmediate|Date\.now|Math\.random|performance\.|process\.|console\.|require\(|sqlite|WebSocket|readFile|writeFile)/.test(code), `${file}: no clock, timers, randomness, environment, logging, files or database`)
    ok(!/(Belot|Svara|Ludo|belot|svara|ludo|runtime\/)/.test(code), `${file}: no other game and no runtime`)
  }
  // Нищо не използва модула (не е свързан с runtime и с основния сървър в Етап 4А).
  const srcDir = resolve(__dirname, '../src')
  const walkFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walkFiles(join(dir, entry.name)) : [join(dir, entry.name)]))
  for (const file of walkFiles(srcDir).filter((path) => path.endsWith('.ts'))) {
    const relative = file.slice(srcDir.length + 1).replace(/\\/g, '/')
    if (relative.startsWith('games/domino/persistence/')) continue
    // Етап 4Б: store-ът на Домино е единственият потребител на модула (check:domino-store-stage4b проверява, че нищо друго не го ползва).
    if (relative.startsWith('games/domino/store/')) continue
    // Етап 4В: runtime ползва само чистата функция shiftDominoMatchTime (компенсация на замразеното време при блокиран запис).
    if (relative === 'games/domino/runtime/dominoRuntimeCore.ts') continue
    ok(!/domino\/persistence|\.\.\/persistence|serializeDominoMatchSnapshot|restoreDominoSnapshotTime/.test(stripComments(readFileSync(file, 'utf8'))), `${relative}: does not use the persistence module yet`)
  }
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-persistence-stage4a'], 'tsx scripts/checkDominoPersistenceStage4A.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    'Етап 4А', 'check:domino-persistence-stage4a', 'dominoSnapshot.ts', 'dominoSnapshotTime.ts', 'serializeDominoMatchSnapshot', 'parseDominoMatchSnapshot',
    'restoreDominoSnapshotTime', 'minimumDominoSnapshotRevision', 'DOMINO_SNAPSHOT_MAX_CHARS', 'DOMINO_GAME_TIME_FIELDS', 'newer-version', 'stoppedAt', 'savedAt',
    'автоматично анулиране', 'точно веднъж', 'без production миграции', 'златни примери', 'приблизително възстановяване', 'clockRegressionMs',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  // Решенията на собственика са записани; раздел 25 вече не ги държи като чакащи одобрение.
  const openQuestions = doc.slice(doc.indexOf('## 25.'), doc.indexOf('## 26.'))
  ok(openQuestions.length > 0 && !/чакат одобрение|иска одобрение/.test(openQuestions), 'section 25 no longer lists the decided questions as pending')
  for (const phrase of ['### 27.1 Решения на собственика', '### 27.8 Въпроси преди Етап 4Б', 'newer-version', 'Предпоставки за Етап 4']) ok(doc.includes(phrase), `docs: missing "${phrase}"`)
  ok(!/иска одобрение на\s+собственика/.test(doc), 'the stoppedAt proposal is no longer pending in section 9')
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino persistence Stage 4A (check:domino-persistence-stage4a): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

// Домино — ядро на runtime в паметта (Етап 3Ж).
//
// Runtime НЕ съдържа игрови правила: всеки преход е извикване на чистия двигател (applyDominoClientCommand / applyDominoSystemCommand /
// startDominoMatch), а runtime отговаря за активните мачове, последователното прилагане, атомарната подмяна, ревизиите, довереното монотонно
// време, единствения игрови таймер на мач, защитените изгледи и освобождаването на ресурсите.
//
// ПОСЛЕДОВАТЕЛНОСТ. Двигателят е синхронен и чист, а в 3Ж няма вход/изход (и бъдещият SQLite слой на проекта е синхронен — node:sqlite
// DatabaseSync). Затова всяка команда се изпълнява ДО КРАЙ в една синхронна критична секция: прочитане на текущото състояние → двигател →
// проверка → атомарна подмяна → ревизия +1 → таймер → подготвен публичен изглед. JavaScript не прекъсва синхронен код, така че две команди не
// могат да променят един мач едновременно; асинхронна опашка не е нужна. Повторно влизане (listener или callback, който вика runtime по време
// на преход или на уведомяването) е ОТКАЗАНО ('runtime-busy'), а таймер, задействан в такъв момент, се отлага за следващия цикъл.
//
// ГРАНИЦИ. Няма чакащи команди (опашка с дължина 0 по построение). Ограничена е работата в ЕДИН цикъл на event loop: клиентски команди на мач
// и общо (над бюджета — 'overloaded'; недоверените заявки могат да бъдат отказани) и системни действия (над бюджета — отлагане за следващия
// цикъл, НИКОГА загуба). Бюджетът се подновява със setImmediate след фазата за вход/изход.
//
// Този модул е ВЪТРЕШЕН вход с подменими зависимости (часовник, scheduler, източници на случайност, тестова стратегия). Продукционният вход е
// createDominoRuntime (dominoRuntime.ts) — той не приема нито една от тези настройки. Нищо в протокола не бива да вика ядрото с клиентски данни.

import {
  DOMINO_MAX_PLAYER_ID_LENGTH,
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_MAX_TIME_MS,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  assertValidDominoPlayerIds,
  cloneDominoMatchResult,
  cloneDominoMatchState,
  createCryptoDominoRandomSource,
  createDominoMatchView,
  getDominoNextDueAction,
  getDominoPlayerStatus,
  isDominoTurnSeconds,
  projectDominoMatchEvents,
  shuffleWithDominoRandom,
  startDominoMatch,
  type DominoBotStrategy,
  type DominoDueAction,
  type DominoMatchCommandResult,
  type DominoMatchEnv,
  type DominoMatchEvent,
  type DominoMatchEventView,
  type DominoMatchPhase,
  type DominoMatchRejectionReason,
  type DominoMatchResult,
  type DominoMatchState,
  type DominoMatchView,
  type DominoRandomSource,
} from '../engine/index.js'
import type { DominoRuntimeClock, DominoRuntimeScheduler, DominoTimerHandle } from './dominoRuntimeTime.js'

// ── Публични типове ─────────────────────────────────────────────────────────

/** Техническите граници на runtime (виж раздел 24 на docs/domino-architecture.md). */
export type DominoRuntimeLimits = {
  /** Най-много мачове в паметта (активни + приключили/спрени, които още не са освободени). */
  maxMatches: number
  /** Най-много клиентски команди за ЕДИН мач в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerMatchPerTurn: number
  /** Най-много клиентски команди за ВСИЧКИ мачове в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerTurn: number
  /** Най-много системни действия (срокове) в един цикъл на event loop; останалите се отлагат за следващия цикъл — никога не се губят. */
  maxSystemActionsPerTurn: number
  /** След колко ms приключил мач, чийто резултат е предаден на интеграцията, се освобождава автоматично (ако не е освободен изрично). */
  finishedRetentionMs: number
}

export const DOMINO_RUNTIME_DEFAULT_LIMITS: Readonly<DominoRuntimeLimits> = Object.freeze({
  maxMatches: 2000,
  maxClientCommandsPerMatchPerTurn: 16,
  maxClientCommandsPerTurn: 256,
  maxSystemActionsPerTurn: 64,
  finishedRetentionMs: 600_000,
})

/** Допустимите стойности на границите (включително). */
export const DOMINO_RUNTIME_LIMIT_BOUNDS: Readonly<Record<keyof DominoRuntimeLimits, readonly [number, number]>> = Object.freeze({
  maxMatches: [1, 100_000] as const,
  maxClientCommandsPerMatchPerTurn: [1, 1024] as const,
  maxClientCommandsPerTurn: [1, 100_000] as const,
  maxSystemActionsPerTurn: [1, 100_000] as const,
  finishedRetentionMs: [1000, 86_400_000] as const,
})

/** Грешка в конфигурацията на runtime (сървърна грешка, не отказ на команда). */
export class DominoRuntimeError extends Error {
  constructor(readonly code: 'invalid-config', message: string) {
    super(message)
    this.name = 'DominoRuntimeError'
  }
}

/** Зависимостите на ядрото. Продукцията подава системния монотонен часовник, таймерите на Node.js и криптографските източници. */
export type DominoRuntimeDependencies = {
  clock: DominoRuntimeClock
  scheduler: DominoRuntimeScheduler
  /** Разбъркванията (първият рунд и всеки следващ); по подразбиране — криптографски. */
  random?: DominoRandomSource
  /** Скритото семе на мача; по подразбиране — криптографски. */
  seedSource?: DominoRandomSource
  /** Случайната подредба на местата при старт; по подразбиране — криптографски. */
  seatRandom?: DominoRandomSource
  /** САМО ЗА ТЕСТОВЕ: инжектирана стратегия на бота (двигателят пада към резервния ход при грешка). Без нея — продуктовата стратегия. */
  botStrategy?: DominoBotStrategy
}

/** Какво задейства прехода. */
export type DominoRuntimeAction = 'client-command' | 'deal-end' | 'turn-timeout' | 'bot-act' | 'start-next-round'

/** Уведомленията към интеграцията (замразени; без скрити данни — изгледите се вземат с getDelivery). */
export type DominoRuntimeNotification =
  | { kind: 'match-started'; matchId: string; revision: number; seats: readonly string[] }
  | { kind: 'match-updated'; matchId: string; revision: number; prevRevision: number; trigger: 'client' | 'system'; action: DominoRuntimeAction; phase: DominoMatchPhase }
  /** Точно веднъж на мач в рамките на runtime; `result` е фиксираният краен резултат на двигателя (не се преизчислява). */
  | { kind: 'match-finished'; matchId: string; revision: number; result: Readonly<DominoMatchResult> }
  /** Fail-closed: мачът е спрян при нарушение на инвариант; последното валидно състояние е запазено (recovery/карантина — Етап 4). */
  | { kind: 'match-faulted'; matchId: string; revision: number }

export type DominoRuntimeListener = (notification: DominoRuntimeNotification) => void

export type DominoRuntimeOptions = {
  limits?: Partial<DominoRuntimeLimits>
  onNotification?: DominoRuntimeListener
}

/** Причините на runtime (над причините на двигателя). */
export type DominoRuntimeRejectionReason =
  | DominoMatchRejectionReason
  | 'invalid-request'
  | 'unknown-match'
  | 'match-unavailable'
  | 'runtime-stopped'
  | 'runtime-busy'
  | 'overloaded'

/** Резултатът от клиентска команда: само статус и причина — без съобщения, грешки или вътрешно състояние. */
export type DominoRuntimeCommandResult =
  | { status: 'accepted'; matchId: string; revision: number }
  | { status: 'rejected'; reason: DominoRuntimeRejectionReason }

export type DominoRuntimeStartRequest = {
  matchId: string
  /** Реалните участници (2 или 4); местата се разбъркват от runtime с криптографски източник. */
  playerIds: readonly string[]
  turnSeconds?: number
  targetScore?: number
}

export type DominoRuntimeStartRejection = 'invalid-request' | 'duplicate-match' | 'capacity-exceeded' | 'runtime-stopped' | 'runtime-busy'

export type DominoRuntimeStartResult =
  | { status: 'started'; matchId: string; revision: number; seats: readonly string[] }
  | { status: 'rejected'; reason: DominoRuntimeStartRejection }

/**
 * Защитеният изглед за получател в текущата ревизия (замразен; споделен между всички връзки на същия получател). `events` са защитените събития
 * на прехода `prevRevision → revision` за същия получател: клиент с ревизия `prevRevision` получава събитията, иначе — пълния изглед.
 */
export type DominoRuntimeDelivery = {
  matchId: string
  revision: number
  prevRevision: number
  audience: 'participant' | 'public'
  view: DominoMatchView
  events: readonly DominoMatchEventView[]
}

export type DominoRuntimeLifecycle = 'active' | 'finished' | 'faulted'

/** Сървърна диагностика на мач (никога към клиент). */
export type DominoRuntimeMatchInfo = {
  matchId: string
  lifecycle: DominoRuntimeLifecycle
  revision: number
  phase: DominoMatchPhase
  result: Readonly<DominoMatchResult> | null
  timer: { kind: DominoDueAction['kind']; dueAt: number } | null
  releaseScheduled: boolean
  finishNotified: boolean
  faultCode: string | null
  cachedDeliveries: number
}

/** Броячи на runtime (евтини; без история и без постоянни записи). */
export type DominoRuntimeStats = {
  matches: number
  activeMatches: number
  finishedMatches: number
  faultedMatches: number
  activeGameTimers: number
  releaseTimers: number
  timersArmed: number
  timersKept: number
  timersCancelled: number
  timerCallbacks: number
  staleCallbacks: number
  prematureCallbacks: number
  deferredCallbacks: number
  transitions: number
  clientAccepted: number
  clientRejected: number
  systemAccepted: number
  overloadRejections: number
  busyRejections: number
  clockRegressions: number
  notifications: number
  notificationErrors: number
  viewsBuilt: number
  viewCacheHits: number
  viewErrors: number
  cachedDeliveries: number
  maxTurnClientLoad: number
  maxTurnSystemLoad: number
  faults: number
  released: number
}

/** Runtime на Домино в паметта. */
export interface DominoRuntime {
  /** Стартира мач с реалните участници (2 или 4). Местата се разбъркват криптографски; дублиран активен `matchId` се отказва. */
  startMatch(request: unknown): DominoRuntimeStartResult
  /**
   * КЛИЕНТСКИ вход: `actorId` е довереният идентификатор от автентикираната сесия (никога от данните); `command` е недоверен вход
   * (`place`, `draw`, `leave`, `resume` с `matchId`). Системни команди, време, стратегия и случайност не се приемат.
   */
  submitClientCommand(matchId: unknown, actorId: unknown, command: unknown): DominoRuntimeCommandResult
  /** Защитеният изглед и събитията на получателя за текущата ревизия (кеширани за ревизията); null — непознат, спрян или повреден мач. */
  getDelivery(matchId: unknown, viewerId: unknown): DominoRuntimeDelivery | null
  /** Фиксираният краен резултат (замразен) или null. */
  getMatchResult(matchId: unknown): Readonly<DominoMatchResult> | null
  /** Сървърна диагностика; null за непознат мач. */
  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null
  /** Дълбоко копие на авторитетното състояние — САМО за сървъра (бъдещото persistence); съдържа скрити данни, никога към клиент. */
  getMatchStateCopy(matchId: unknown): DominoMatchState | null
  /** Освобождава приключил или повреден мач (след спиране — всеки). Активен мач не се освобождава. */
  releaseMatch(matchId: unknown): boolean
  /** Броячите. */
  getStats(): DominoRuntimeStats
  /** Безопасно спиране: отменя всички таймери, отказва нови команди, запазва фиксираните резултати и състояния за предаване. */
  stop(): void
  readonly stopped: boolean
}

// ── Вътрешни типове ─────────────────────────────────────────────────────────

type GameTimer = { handle: DominoTimerHandle; key: string; kind: DominoDueAction['kind']; dueAt: number; generation: number }
type ReleaseTimer = { handle: DominoTimerHandle; generation: number }

type MatchEntry = {
  readonly matchId: string
  state: DominoMatchState
  revision: number
  prevRevision: number
  lifecycle: DominoRuntimeLifecycle
  /** Суровите събития САМО на последния приет преход (сървърни; проектират се за получател при поискване). */
  lastEvents: readonly DominoMatchEvent[]
  /** Изгледите на текущата ревизия по получател ('public' или 'p:<участник>'); изчиства се при всяка нова ревизия. */
  cache: Map<string, DominoRuntimeDelivery>
  timer: GameTimer | null
  releaseTimer: ReleaseTimer | null
  result: Readonly<DominoMatchResult> | null
  finishNotified: boolean
  faultCode: string | null
  turnClientCount: number
}

type Pending = { entry: MatchEntry; notification: DominoRuntimeNotification }

const PUBLIC_AUDIENCE = 'public'
const START_KEYS: readonly string[] = ['matchId', 'playerIds', 'turnSeconds', 'targetScore']
const OPTION_KEYS: readonly string[] = ['limits', 'onNotification']
const DEPENDENCY_KEYS: readonly string[] = ['clock', 'scheduler', 'random', 'seedSource', 'seatRandom', 'botStrategy']

class RuntimeInconsistency extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RuntimeInconsistency'
  }
}

const rejectionCache = new Map<string, Readonly<{ status: 'rejected'; reason: string }>>()
function rejected<R extends string>(reason: R): { status: 'rejected'; reason: R } {
  let value = rejectionCache.get(reason)
  if (value === undefined) {
    value = Object.freeze({ status: 'rejected' as const, reason })
    rejectionCache.set(reason, value)
  }
  return value as { status: 'rejected'; reason: R }
}

/** Идентификатор на мач, участник или получател: непразен низ с ограничена дължина (същото правило като в двигателя). */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= DOMINO_MAX_PLAYER_ID_LENGTH && value.trim() !== ''
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

/** Идентичността на дължимото действие: видът, срокът и цялата системна команда (мач, рунд, ход, място, поколение, срок на бота). */
function dueKey(due: DominoDueAction): string {
  return `${due.dueAt}|${JSON.stringify(due.command)}`
}

function isRandomSource(value: unknown): value is DominoRandomSource {
  return typeof value === 'object' && value !== null && typeof (value as DominoRandomSource).nextInt === 'function'
}

function readLimits(input: unknown): DominoRuntimeLimits {
  if (input === undefined) return { ...DOMINO_RUNTIME_DEFAULT_LIMITS }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new DominoRuntimeError('invalid-config', 'limits: expected an object')
  const limits: DominoRuntimeLimits = { ...DOMINO_RUNTIME_DEFAULT_LIMITS }
  for (const key of Object.keys(input)) {
    if (!(key in DOMINO_RUNTIME_LIMIT_BOUNDS)) throw new DominoRuntimeError('invalid-config', `limits.${key}: unknown limit`)
    const value: unknown = (input as Record<string, unknown>)[key]
    const [min, max] = DOMINO_RUNTIME_LIMIT_BOUNDS[key as keyof DominoRuntimeLimits]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new DominoRuntimeError('invalid-config', `limits.${key}: expected an integer in [${min}, ${max}]`)
    limits[key as keyof DominoRuntimeLimits] = value
  }
  if (limits.maxClientCommandsPerMatchPerTurn > limits.maxClientCommandsPerTurn) throw new DominoRuntimeError('invalid-config', 'limits: the per-match budget cannot exceed the total budget')
  return limits
}

/** Заявка за старт: обикновен обект с позволените полета, всяко прочетено веднъж; иначе null. */
function readStartRequest(request: unknown): { matchId: string; playerIds: unknown[]; turnSeconds: unknown; targetScore: unknown } | null {
  try {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) return null
    const proto: unknown = Object.getPrototypeOf(request)
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Object.keys(request)
    if (keys.some((key) => !START_KEYS.includes(key))) return null
    const record = request as Record<string, unknown>
    const matchId = record.matchId
    const playerIds = record.playerIds
    const turnSeconds = record.turnSeconds
    const targetScore = record.targetScore
    if (!isId(matchId) || !Array.isArray(playerIds) || playerIds.length > 8) return null
    if (turnSeconds !== undefined && typeof turnSeconds !== 'number') return null
    if (targetScore !== undefined && typeof targetScore !== 'number') return null
    return { matchId, playerIds: Array.from(playerIds as unknown[]), turnSeconds, targetScore }
  } catch {
    return null
  }
}

// ── Ядрото ─────────────────────────────────────────────────────────────────

/**
 * ВЪТРЕШЕН вход: runtime със зададени зависимости (часовник, scheduler, източници на случайност, тестова стратегия). Продукционният код вика
 * само createDominoRuntime. Невалидна конфигурация → DominoRuntimeError('invalid-config').
 */
export function createDominoRuntimeWithDependencies(dependencies: DominoRuntimeDependencies, options: DominoRuntimeOptions = {}): DominoRuntime {
  return new DominoMatchRuntime(dependencies, options)
}

class DominoMatchRuntime implements DominoRuntime {
  readonly #clock: DominoRuntimeClock
  readonly #scheduler: DominoRuntimeScheduler
  readonly #random: DominoRandomSource
  readonly #seedSource: DominoRandomSource
  readonly #seatRandom: DominoRandomSource
  readonly #botStrategy: DominoBotStrategy | undefined
  readonly #limits: DominoRuntimeLimits
  readonly #listener: DominoRuntimeListener | undefined
  readonly #matches = new Map<string, MatchEntry>()
  #stopped = false
  /** Вътре в преход или в уведомяването: всяко повторно влизане е отказано / отложено. */
  #busy = false
  /** Последното подадено време (монотонно за целия runtime, включително при отказани команди). */
  #lastNow = 0
  #generation = 0
  #activeGameTimers = 0
  #releaseTimers = 0
  // Бюджетът на текущия цикъл на event loop.
  #turnResetHandle: DominoTimerHandle | null = null
  #turnClientCount = 0
  #turnSystemCount = 0
  readonly #turnTouched = new Set<MatchEntry>()
  readonly #stats = {
    timersArmed: 0, timersKept: 0, timersCancelled: 0, timerCallbacks: 0, staleCallbacks: 0, prematureCallbacks: 0, deferredCallbacks: 0,
    transitions: 0, clientAccepted: 0, clientRejected: 0, systemAccepted: 0, overloadRejections: 0, busyRejections: 0, clockRegressions: 0,
    notifications: 0, notificationErrors: 0, viewsBuilt: 0, viewCacheHits: 0, viewErrors: 0, maxTurnClientLoad: 0, maxTurnSystemLoad: 0, faults: 0, released: 0,
  }

  constructor(dependencies: DominoRuntimeDependencies, options: DominoRuntimeOptions) {
    if (typeof dependencies !== 'object' || dependencies === null) throw new DominoRuntimeError('invalid-config', 'dependencies: expected an object')
    if (Object.keys(dependencies).some((key) => !DEPENDENCY_KEYS.includes(key))) throw new DominoRuntimeError('invalid-config', 'dependencies: unexpected field')
    if (typeof dependencies.clock?.now !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.clock: expected { now() }')
    const scheduler = dependencies.scheduler
    if (typeof scheduler !== 'object' || scheduler === null || ['setTimer', 'clearTimer', 'setImmediate', 'clearImmediate'].some((name) => typeof (scheduler as unknown as Record<string, unknown>)[name] !== 'function')) {
      throw new DominoRuntimeError('invalid-config', 'dependencies.scheduler: expected setTimer, clearTimer, setImmediate and clearImmediate')
    }
    for (const name of ['random', 'seedSource', 'seatRandom'] as const) {
      if (dependencies[name] !== undefined && !isRandomSource(dependencies[name])) throw new DominoRuntimeError('invalid-config', `dependencies.${name}: expected a random source`)
    }
    if (dependencies.botStrategy !== undefined && typeof dependencies.botStrategy !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.botStrategy: expected a function')
    if (typeof options !== 'object' || options === null || Object.keys(options).some((key) => !OPTION_KEYS.includes(key))) throw new DominoRuntimeError('invalid-config', 'options: only limits and onNotification are accepted')
    if (options.onNotification !== undefined && typeof options.onNotification !== 'function') throw new DominoRuntimeError('invalid-config', 'options.onNotification: expected a function')
    this.#clock = dependencies.clock
    this.#scheduler = scheduler
    this.#random = dependencies.random ?? createCryptoDominoRandomSource()
    this.#seedSource = dependencies.seedSource ?? createCryptoDominoRandomSource()
    this.#seatRandom = dependencies.seatRandom ?? createCryptoDominoRandomSource()
    this.#botStrategy = dependencies.botStrategy
    this.#limits = readLimits(options.limits)
    this.#listener = options.onNotification
  }

  get stopped(): boolean {
    return this.#stopped
  }

  // ── Старт ──

  startMatch(request: unknown): DominoRuntimeStartResult {
    if (this.#stopped) return rejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return rejected('runtime-busy')
    }
    const parsed = readStartRequest(request)
    if (parsed === null) return rejected('invalid-request')
    if (this.#matches.has(parsed.matchId)) return rejected('duplicate-match')
    if (this.#matches.size >= this.#limits.maxMatches) return rejected('capacity-exceeded')
    // Проверка на участниците ПРЕДИ случайността: отказан старт не тегли нищо.
    try {
      assertValidDominoPlayerIds(parsed.playerIds)
    } catch {
      return rejected('invalid-request')
    }
    if (parsed.playerIds.length !== 2 && parsed.playerIds.length !== 4) return rejected('invalid-request')
    if (parsed.turnSeconds !== undefined && !isDominoTurnSeconds(parsed.turnSeconds)) return rejected('invalid-request')
    if (parsed.targetScore !== undefined && !(Number.isSafeInteger(parsed.targetScore) && (parsed.targetScore as number) >= 1 && (parsed.targetScore as number) <= DOMINO_MAX_TARGET_SCORE)) return rejected('invalid-request')
    const now = this.#takeNow(null)
    const pending: Pending[] = []
    this.#busy = true
    try {
      // Случайната подредба на местата — задача на runtime (раздел 18); двигателят пази подадения ред.
      const seats = shuffleWithDominoRandom(parsed.playerIds as string[], this.#seatRandom)
      let state: DominoMatchState
      try {
        state = startDominoMatch({
          matchId: parsed.matchId,
          playerIds: seats,
          now,
          random: this.#random,
          seedSource: this.#seedSource,
          ...(parsed.turnSeconds === undefined ? {} : { turnSeconds: parsed.turnSeconds as number }),
          ...(parsed.targetScore === undefined ? {} : { targetScore: parsed.targetScore as number }),
        })
      } catch (error) {
        if (error instanceof DominoEngineError && error.code === 'invalid-input') return rejected('invalid-request')
        throw error
      }
      const due = getDominoNextDueAction(state)
      if (due === null || due.kind !== 'deal-end') throw new RuntimeInconsistency('a new match must start with the deal')
      const publicDelivery = this.#buildDelivery(parsed.matchId, state, [], null, 1, 0)
      const entry: MatchEntry = {
        matchId: parsed.matchId, state, revision: 1, prevRevision: 0, lifecycle: 'active', lastEvents: [], cache: new Map([[PUBLIC_AUDIENCE, publicDelivery]]),
        timer: null, releaseTimer: null, result: null, finishNotified: false, faultCode: null, turnClientCount: 0,
      }
      // Първо таймерът, после регистрацията: ако scheduler-ът откаже, в паметта не остава мач без срок.
      this.#armTimer(entry, due, now)
      this.#matches.set(entry.matchId, entry)
      const frozenSeats = Object.freeze([...seats])
      pending.push({ entry, notification: Object.freeze({ kind: 'match-started', matchId: entry.matchId, revision: 1, seats: frozenSeats }) })
      return Object.freeze({ status: 'started', matchId: entry.matchId, revision: 1, seats: frozenSeats })
    } finally {
      this.#deliver(pending)
      this.#busy = false
    }
  }

  // ── Клиентски вход ──

  submitClientCommand(matchId: unknown, actorId: unknown, command: unknown): DominoRuntimeCommandResult {
    if (this.#stopped) return rejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return rejected('runtime-busy')
    }
    if (!isId(matchId) || !isId(actorId)) return rejected('invalid-request')
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return rejected('unknown-match')
    if (entry.lifecycle === 'faulted') return rejected('match-unavailable')
    if (entry.lifecycle === 'finished') return rejected('match-finished')
    this.#noteTurn()
    if (this.#turnClientCount >= this.#limits.maxClientCommandsPerTurn || entry.turnClientCount >= this.#limits.maxClientCommandsPerMatchPerTurn) {
      this.#stats.overloadRejections += 1
      return rejected('overloaded')
    }
    this.#turnClientCount += 1
    entry.turnClientCount += 1
    this.#turnTouched.add(entry)
    if (this.#turnClientCount > this.#stats.maxTurnClientLoad) this.#stats.maxTurnClientLoad = this.#turnClientCount
    const now = this.#takeNow(entry)
    return this.#transact(entry, 'client', 'client-command', now, () => applyDominoClientCommand(entry.state, command, { actorId, now }))
  }

  // ── Изгледи ──

  getDelivery(matchId: unknown, viewerId: unknown): DominoRuntimeDelivery | null {
    if (this.#stopped || typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    if (entry === undefined || entry.lifecycle === 'faulted') return null
    // Само активен участник има индивидуален изглед; наблюдател, непознат профил и напуснал участник получават ЕДНИЯ общ публичен изглед (R5).
    const participant = typeof viewerId === 'string' && getDominoPlayerStatus(entry.state.statuses, viewerId) === 'active' ? viewerId : null
    const key = participant === null ? PUBLIC_AUDIENCE : `p:${participant}`
    const cached = entry.cache.get(key)
    if (cached !== undefined) {
      this.#stats.viewCacheHits += 1
      return cached
    }
    try {
      const delivery = this.#buildDelivery(entry.matchId, entry.state, entry.lastEvents, participant, entry.revision, entry.prevRevision)
      entry.cache.set(key, delivery)
      return delivery
    } catch {
      this.#stats.viewErrors += 1
      return null
    }
  }

  getMatchResult(matchId: unknown): Readonly<DominoMatchResult> | null {
    if (typeof matchId !== 'string') return null
    return this.#matches.get(matchId)?.result ?? null
  }

  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null {
    if (typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return null
    return Object.freeze({
      matchId: entry.matchId,
      lifecycle: entry.lifecycle,
      revision: entry.revision,
      phase: entry.state.phase,
      result: entry.result,
      timer: entry.timer === null ? null : Object.freeze({ kind: entry.timer.kind, dueAt: entry.timer.dueAt }),
      releaseScheduled: entry.releaseTimer !== null,
      finishNotified: entry.finishNotified,
      faultCode: entry.faultCode,
      cachedDeliveries: entry.cache.size,
    })
  }

  getMatchStateCopy(matchId: unknown): DominoMatchState | null {
    if (typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    return entry === undefined ? null : cloneDominoMatchState(entry.state)
  }

  // ── Жизнен цикъл ──

  releaseMatch(matchId: unknown): boolean {
    if (typeof matchId !== 'string') return false
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return false
    if (!this.#stopped && entry.lifecycle === 'active') return false
    this.#cancelTimer(entry)
    this.#cancelRelease(entry)
    entry.cache.clear()
    entry.lastEvents = []
    this.#matches.delete(matchId)
    this.#turnTouched.delete(entry)
    this.#stats.released += 1
    return true
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    for (const entry of this.#matches.values()) {
      this.#cancelTimer(entry)
      this.#cancelRelease(entry)
      entry.cache.clear()
      entry.lastEvents = []
    }
    if (this.#turnResetHandle !== null) {
      this.#scheduler.clearImmediate(this.#turnResetHandle)
      this.#turnResetHandle = null
    }
    this.#turnTouched.clear()
  }

  getStats(): DominoRuntimeStats {
    let active = 0
    let finished = 0
    let faulted = 0
    let cached = 0
    for (const entry of this.#matches.values()) {
      if (entry.lifecycle === 'active') active += 1
      else if (entry.lifecycle === 'finished') finished += 1
      else faulted += 1
      cached += entry.cache.size
    }
    return Object.freeze({
      matches: this.#matches.size, activeMatches: active, finishedMatches: finished, faultedMatches: faulted,
      activeGameTimers: this.#activeGameTimers, releaseTimers: this.#releaseTimers, cachedDeliveries: cached,
      ...this.#stats,
    })
  }

  // ── Преход ──

  /**
   * ЕДИНСТВЕНОТО място, където състоянието на мач се сменя след старта. Синхронно: двигател → проверка на прехода → подготвен публичен изглед →
   * атомарна подмяна (състояние, ревизия +1, събития, кеш) → таймер → уведомления (след подмяната; грешка в получател не отменя прехода).
   */
  #transact(entry: MatchEntry, trigger: 'client' | 'system', action: DominoRuntimeAction, now: number, attempt: () => DominoMatchCommandResult): DominoRuntimeCommandResult {
    const pending: Pending[] = []
    this.#busy = true
    try {
      let result: DominoMatchCommandResult
      try {
        result = attempt()
      } catch (error) {
        this.#fault(entry, error, pending)
        return rejected('match-unavailable')
      }
      if (result.status === 'rejected') {
        if (trigger === 'client') this.#stats.clientRejected += 1
        return rejected(result.reason)
      }
      const next = result.state
      let due: DominoDueAction | null
      let publicDelivery: DominoRuntimeDelivery
      try {
        this.#checkTransition(entry, next, now)
        due = next.phase === 'finished' ? null : getDominoNextDueAction(next)
        if (next.phase !== 'finished' && due === null) throw new RuntimeInconsistency('an active match has no due action')
        publicDelivery = this.#buildDelivery(entry.matchId, next, result.events, null, entry.revision + 1, entry.revision)
      } catch (error) {
        this.#fault(entry, error, pending)
        return rejected('match-unavailable')
      }
      // Атомарна подмяна: нищо по-долу не може да хвърли (освен scheduler-а — тогава мачът остава в новото валидно състояние).
      entry.prevRevision = entry.revision
      entry.revision += 1
      entry.state = next
      entry.lastEvents = result.events
      entry.cache.clear()
      entry.cache.set(PUBLIC_AUDIENCE, publicDelivery)
      this.#stats.transitions += 1
      if (trigger === 'client') this.#stats.clientAccepted += 1
      else this.#stats.systemAccepted += 1
      pending.push({ entry, notification: Object.freeze({ kind: 'match-updated', matchId: entry.matchId, revision: entry.revision, prevRevision: entry.prevRevision, trigger, action, phase: next.phase }) })
      if (next.phase === 'finished') this.#finish(entry, pending)
      else this.#syncTimer(entry, due!, now)
      return Object.freeze({ status: 'accepted', matchId: entry.matchId, revision: entry.revision })
    } finally {
      this.#deliver(pending)
      this.#busy = false
    }
  }

  /** Проверките на runtime над инвариантите на двигателя (той проверява състоянието след всеки преход). */
  #checkTransition(entry: MatchEntry, next: DominoMatchState, now: number): void {
    if (entry.lifecycle !== 'active' || entry.state.phase === 'finished') throw new RuntimeInconsistency('a finished match accepted a command')
    if (next === entry.state) throw new RuntimeInconsistency('the engine returned the same state object')
    if (next.matchId !== entry.matchId) throw new RuntimeInconsistency('the transition changed the match id')
    if (next.updatedAt < entry.state.updatedAt || next.updatedAt > now) throw new RuntimeInconsistency('the transition time is out of order')
    if (next.phase === 'finished' && (next.result === null || next.timing !== null)) throw new RuntimeInconsistency('a finished match needs a result and no deadline')
    if (next.phase !== 'finished' && next.result !== null) throw new RuntimeInconsistency('only a finished match has a result')
  }

  /** Край на мача: таймерът се спира, резултатът се фиксира (копие на резултата на двигателя), уведомлението за края — точно веднъж. */
  #finish(entry: MatchEntry, pending: Pending[]): void {
    entry.lifecycle = 'finished'
    this.#cancelTimer(entry)
    entry.result = deepFreeze(cloneDominoMatchResult(entry.state.result!))
    if (!entry.finishNotified) {
      entry.finishNotified = true
      pending.push({ entry, notification: Object.freeze({ kind: 'match-finished', matchId: entry.matchId, revision: entry.revision, result: entry.result }) })
    }
  }

  /** Fail-closed: мачът спира да приема команди и срокове; последното валидно състояние остава (без анулиране и без компенсации). */
  #fault(entry: MatchEntry, error: unknown, pending: Pending[]): void {
    if (entry.lifecycle === 'faulted') return
    entry.lifecycle = 'faulted'
    entry.faultCode = error instanceof DominoEngineError ? error.code : error instanceof RuntimeInconsistency ? 'runtime-inconsistency' : 'unexpected-error'
    this.#cancelTimer(entry)
    entry.cache.clear()
    entry.lastEvents = []
    this.#stats.faults += 1
    pending.push({ entry, notification: Object.freeze({ kind: 'match-faulted', matchId: entry.matchId, revision: entry.revision }) })
  }

  #faultAndNotify(entry: MatchEntry, error: unknown): void {
    const pending: Pending[] = []
    this.#busy = true
    try {
      this.#fault(entry, error, pending)
    } finally {
      this.#deliver(pending)
      this.#busy = false
    }
  }

  /** Уведомленията — след подмяната. Грешка в получателя се брои и поглъща: преходът е приет и не се повтаря. */
  #deliver(pending: Pending[]): void {
    for (const { entry, notification } of pending) {
      this.#stats.notifications += 1
      let delivered = false
      if (this.#listener !== undefined) {
        try {
          this.#listener(notification)
          delivered = true
        } catch {
          this.#stats.notificationErrors += 1
        }
      }
      // Автоматично освобождаване само след успешно предаден резултат; иначе мачът чака изрично releaseMatch.
      if (delivered && notification.kind === 'match-finished') this.#scheduleRelease(entry)
    }
  }

  // ── Време ──

  /** Довереното време: часовникът на сървъра, но никога по-рано от вече подаденото (и от последния приет преход на мача). */
  #takeNow(entry: MatchEntry | null): number {
    const raw = this.#clock.now()
    let value = this.#lastNow
    if (typeof raw === 'number' && Number.isFinite(raw) && Math.floor(raw) >= this.#lastNow && Math.floor(raw) <= DOMINO_MAX_TIME_MS) value = Math.floor(raw)
    else this.#stats.clockRegressions += 1
    if (entry !== null && entry.state.updatedAt > value) value = entry.state.updatedAt
    this.#lastNow = value
    return value
  }

  // ── Бюджет на цикъла ──

  #noteTurn(): void {
    if (this.#turnResetHandle !== null || this.#stopped) return
    this.#turnResetHandle = this.#scheduler.setImmediate(() => {
      this.#turnResetHandle = null
      this.#turnClientCount = 0
      this.#turnSystemCount = 0
      for (const entry of this.#turnTouched) entry.turnClientCount = 0
      this.#turnTouched.clear()
    })
  }

  // ── Таймери ──

  /** След приет преход: същото дължимо действие (вид, срок, идентичност) → таймерът остава; иначе старият се отменя и се планира новият. */
  #syncTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    if (entry.timer !== null && entry.timer.key === dueKey(due)) {
      this.#stats.timersKept += 1
      return
    }
    this.#cancelTimer(entry)
    this.#armTimer(entry, due, now)
  }

  #armTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    this.#armRaw(entry, dueKey(due), due.kind, due.dueAt, Math.max(0, due.dueAt - now))
  }

  #armRaw(entry: MatchEntry, key: string, kind: DominoDueAction['kind'], dueAt: number, delayMs: number): void {
    if (this.#stopped || entry.timer !== null) throw new RuntimeInconsistency('a match can have only one game timer')
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    const handle = this.#scheduler.setTimer(() => this.#onTimer(matchId, generation), delayMs)
    entry.timer = { handle, key, kind, dueAt, generation }
    this.#activeGameTimers += 1
    this.#stats.timersArmed += 1
  }

  #cancelTimer(entry: MatchEntry): void {
    if (entry.timer === null) return
    this.#scheduler.clearTimer(entry.timer.handle)
    entry.timer = null
    this.#activeGameTimers -= 1
    this.#stats.timersCancelled += 1
  }

  /**
   * Callback на игровия таймер. Остарял (отменен, но вече поставен за изпълнение; след спиране; за освободен мач) — без ефект: не пипа
   * състоянието, актуалния таймер, случайността и стратегията. Преждевременен — нов таймер за остатъка. Закъснял — изпълнява се с реалното
   * текущо време. По време на друг преход или над бюджета на цикъла — отлага се за следващия цикъл (setTimer 0), без синхронна рекурсия.
   */
  #onTimer(matchId: string, generation: number): void {
    this.#stats.timerCallbacks += 1
    const entry = this.#matches.get(matchId)
    if (this.#stopped || entry === undefined || entry.timer === null || entry.timer.generation !== generation) {
      this.#stats.staleCallbacks += 1
      return
    }
    const fired = entry.timer
    entry.timer = null
    this.#activeGameTimers -= 1
    if (this.#busy || this.#turnSystemCount >= this.#limits.maxSystemActionsPerTurn) {
      this.#stats.deferredCallbacks += 1
      this.#noteTurn()
      this.#armRaw(entry, fired.key, fired.kind, fired.dueAt, 0)
      return
    }
    let due: DominoDueAction | null
    try {
      due = getDominoNextDueAction(entry.state)
      if (due === null) throw new RuntimeInconsistency('an active match has no due action')
    } catch (error) {
      this.#faultAndNotify(entry, error)
      return
    }
    const now = this.#takeNow(entry)
    if (dueKey(due) !== fired.key || now < due.dueAt) {
      // Преждевременно (или — защитно — разминаване с дължимото действие): действието не се губи, планира се отново.
      this.#stats.prematureCallbacks += 1
      this.#armTimer(entry, due, now)
      return
    }
    this.#noteTurn()
    this.#turnSystemCount += 1
    if (this.#turnSystemCount > this.#stats.maxTurnSystemLoad) this.#stats.maxTurnSystemLoad = this.#turnSystemCount
    const command = due.command
    const env: DominoMatchEnv = this.#botStrategy === undefined ? { now, random: this.#random } : { now, random: this.#random, botStrategy: this.#botStrategy }
    const result = this.#transact(entry, 'system', due.kind, now, () => applyDominoSystemCommand(entry.state, command, env))
    // Дължимото действие, изведено от текущото състояние и подадено след срока си, трябва да бъде прието: всичко друго е несъответствие → fail-closed.
    if (result.status === 'rejected' && entry.lifecycle === 'active') this.#faultAndNotify(entry, new RuntimeInconsistency(`the due ${due.kind} was rejected: ${result.reason}`))
  }

  #scheduleRelease(entry: MatchEntry): void {
    if (this.#stopped || entry.releaseTimer !== null || entry.lifecycle !== 'finished' || this.#matches.get(entry.matchId) !== entry) return
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    const handle = this.#scheduler.setTimer(() => this.#onRelease(matchId, generation), this.#limits.finishedRetentionMs)
    entry.releaseTimer = { handle, generation }
    this.#releaseTimers += 1
  }

  #cancelRelease(entry: MatchEntry): void {
    if (entry.releaseTimer === null) return
    this.#scheduler.clearTimer(entry.releaseTimer.handle)
    entry.releaseTimer = null
    this.#releaseTimers -= 1
  }

  #onRelease(matchId: string, generation: number): void {
    const entry = this.#matches.get(matchId)
    if (this.#stopped || entry === undefined || entry.releaseTimer === null || entry.releaseTimer.generation !== generation) return
    entry.releaseTimer = null
    this.#releaseTimers -= 1
    this.releaseMatch(matchId)
  }

  // ── Защитени изгледи ──

  /** Изгледът и проекцията на събитията за един получател (`viewer` = null → публичният), замразени. */
  #buildDelivery(matchId: string, state: DominoMatchState, events: readonly DominoMatchEvent[], viewer: string | null, revision: number, prevRevision: number): DominoRuntimeDelivery {
    const view = createDominoMatchView(state, viewer)
    const eventViews = projectDominoMatchEvents(events, viewer, state)
    this.#stats.viewsBuilt += 1
    return deepFreeze({ matchId, revision, prevRevision, audience: viewer === null ? 'public' : 'participant', view, events: eventViews })
  }
}

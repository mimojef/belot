// Домино — ядро на runtime в паметта (Етап 3Ж + техническа стабилизация).
//
// Runtime НЕ съдържа игрови правила: всеки преход е извикване на чистия двигател (applyDominoClientCommand / applyDominoSystemCommand /
// startDominoMatch), а runtime отговаря за активните мачове, последователното прилагане, атомарната подмяна, ревизиите, довереното монотонно
// време, единствения игрови таймер на мач, защитените изгледи, предаването на резултата и освобождаването на ресурсите.
//
// ПОСЛЕДОВАТЕЛНОСТ. Двигателят е синхронен и чист, а в 3Ж няма вход/изход (и бъдещият SQLite слой на проекта е синхронен — node:sqlite
// DatabaseSync). Затова всяка команда се изпълнява ДО КРАЙ в една синхронна критична секция: прочитане на текущото състояние → двигател →
// проверка → атомарна подмяна → ревизия +1 → таймер → подготвен публичен изглед. JavaScript не прекъсва синхронен код, така че две команди не
// могат да променят един мач едновременно; асинхронна опашка не е нужна. Повторно влизане (listener или callback, който вика runtime по време
// на преход или на уведомяването) е ОТКАЗАНО ('runtime-busy'), а таймер, задействан в такъв момент, се отлага. Флагът на критичната секция
// се освобождава във finally, който не може да бъде прескочен: уведомяването и lifecycle операциите не хвърлят навън.
//
// ГРАНИЦИ. Няма чакащи клиентски команди (опашка с дължина 0 по построение). Ограничена е работата в ЕДИН цикъл на event loop: клиентски
// команди на подател, на мач и общо (над бюджета — 'overloaded') и системни действия (над бюджета — подредена опашка на просрочените срокове,
// обработвана по реда на сроковете, НИКОГА загуба). Бюджетите се изразходват само от команди на АКТИВЕН участник на мача: непознат профил или
// напуснал участник се отказва преди бюджета. Бюджетът се подновява със setImmediate след фазата за вход/изход.
//
// РЕЗУЛТАТ. Уведомлението 'match-finished' НЕ е потвърждение. Интеграцията потвърждава предаването изрично (acknowledgeMatchResult с
// instance и revision на мача); само потвърден резултат се освобождава автоматично (след finishedRetentionMs). Непотвърдените резултати и
// повредените мачове се задържат (ограничено: maxRetainedMatches — над него новите стартове се отказват) и никога не се изтриват автоматично;
// releaseMatch отказва непотвърден краен резултат при всяко състояние (и след спиране) — без параметър за заобикаляне.
//
// ГРЕШКИ НА SCHEDULER-А. Неуспешно планиране след приет преход → мачът е fail-closed ('scheduler-failure'): преходът не се повтаря,
// ревизията и резултатът не се връщат. Callback-ите на таймерите са изцяло защитени: изключение от Домино не стига до event loop.
// Подновяването на бюджета и общият таймер на опашката имат резервен механизъм (setImmediate ↔ setTimer(0)); ако и двата откажат,
// бюджетите НЕ отпадат (fail-closed), а чакащите срокове остават в опашката до следващ успешен опит (без вътрешен повод — fail-closed на мача).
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

/** Техническите граници на runtime (виж раздели 24 и 26 на docs/domino-architecture.md). */
export type DominoRuntimeLimits = {
  /** Най-много мачове в паметта (активни + приключили + повредени, които още не са освободени). */
  maxMatches: number
  /**
   * Най-много ЗАДЪРЖАНИ мачове: приключили с непотвърден резултат + повредени. При достигането му нови стартове се отказват
   * ('retention-exceeded'); започналите мачове продължават и могат да приключат. Задържан мач никога не се изтрива автоматично.
   */
  maxRetainedMatches: number
  /** Най-много клиентски команди за ЕДИН мач в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerMatchPerTurn: number
  /** Най-много клиентски команди от ЕДИН подател (довереният actorId, всички връзки и мачове) в един цикъл на event loop. */
  maxClientCommandsPerActorPerTurn: number
  /** Най-много клиентски команди за ВСИЧКИ мачове в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerTurn: number
  /** Най-много системни действия (срокове) в един цикъл на event loop; останалите чакат в подредената опашка — никога не се губят. */
  maxSystemActionsPerTurn: number
  /** След колко ms приключил мач с ПОТВЪРДЕНО предаден резултат се освобождава автоматично (ако не е освободен изрично). */
  finishedRetentionMs: number
}

export const DOMINO_RUNTIME_DEFAULT_LIMITS: Readonly<DominoRuntimeLimits> = Object.freeze({
  maxMatches: 2000,
  maxRetainedMatches: 100,
  maxClientCommandsPerMatchPerTurn: 16,
  maxClientCommandsPerActorPerTurn: 4,
  maxClientCommandsPerTurn: 256,
  maxSystemActionsPerTurn: 64,
  finishedRetentionMs: 600_000,
})

/** Допустимите стойности на границите (включително). */
export const DOMINO_RUNTIME_LIMIT_BOUNDS: Readonly<Record<keyof DominoRuntimeLimits, readonly [number, number]>> = Object.freeze({
  maxMatches: [1, 100_000] as const,
  maxRetainedMatches: [1, 100_000] as const,
  maxClientCommandsPerMatchPerTurn: [1, 1024] as const,
  maxClientCommandsPerActorPerTurn: [1, 1024] as const,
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

/** Кодът на повредата (fail-closed): грешка на двигателя, несъответствие в runtime, неуспешно планиране на срок или неочаквана грешка. */
export type DominoRuntimeFaultCode = string

/**
 * Уведомленията към интеграцията (замразени; без скрити данни — изгледите се вземат с getDelivery). `instance` е уникалният за runtime номер
 * на конкретния мач (различен и при повторно използван `matchId`).
 */
export type DominoRuntimeNotification =
  | { kind: 'match-started'; matchId: string; instance: number; revision: number; seats: readonly string[] }
  | { kind: 'match-updated'; matchId: string; revision: number; prevRevision: number; trigger: 'client' | 'system'; action: DominoRuntimeAction; phase: DominoMatchPhase }
  /**
   * Точно веднъж на мач в рамките на runtime; `result` е фиксираният краен резултат на двигателя (не се преизчислява). НЕ е потвърждение
   * за предаване: интеграцията вика acknowledgeMatchResult(matchId, instance, revision) след като е предала резултата.
   */
  | { kind: 'match-finished'; matchId: string; instance: number; revision: number; result: Readonly<DominoMatchResult> }
  /** Fail-closed: мачът е спрян при нарушение на инвариант или неуспешно планиране; последното валидно състояние е запазено. */
  | { kind: 'match-faulted'; matchId: string; instance: number; revision: number; faultCode: DominoRuntimeFaultCode }

/**
 * Получателят на уведомленията. ДОГОВОР: връща `undefined` (синхронен получател) или НАТИВЕН Promise (async функция). Синхронно изключение и
 * отхвърлен нативен Promise се броят като неуспешно уведомяване (без unhandledRejection). Друг thenable е нарушение на договора: неговият
 * `then` НЕ се извиква, уведомяването се брои за неуспешно. Успешно извикване или изпълнен Promise НЕ потвърждава предаването на резултата.
 */
export type DominoRuntimeListener = (notification: DominoRuntimeNotification) => unknown

export type DominoRuntimeOptions = {
  limits?: Partial<DominoRuntimeLimits>
  onNotification?: DominoRuntimeListener
}

/** Причините на runtime (над причините на двигателя). */
export type DominoRuntimeRejectionReason =
  | DominoMatchRejectionReason
  | 'invalid-request'
  | 'unknown-match'
  | 'not-participant'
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

export type DominoRuntimeStartRejection =
  | 'invalid-request'
  | 'duplicate-match'
  | 'capacity-exceeded'
  | 'retention-exceeded'
  | 'runtime-error'
  | 'runtime-stopped'
  | 'runtime-busy'

export type DominoRuntimeStartResult =
  | { status: 'started'; matchId: string; instance: number; revision: number; seats: readonly string[] }
  | { status: 'rejected'; reason: DominoRuntimeStartRejection }

/** Отговорът на потвърждението за предаден резултат. */
export type DominoRuntimeAcknowledgeResult =
  | { status: 'confirmed' }
  | { status: 'already-confirmed' }
  | { status: 'rejected'; reason: 'invalid-request' | 'unknown-match' | 'stale-acknowledgement' | 'not-finished' }

/** Състоянието на предаването на крайния резултат: чака потвърждение, неуспешно уведомяване, потвърдено от интеграцията. */
export type DominoRuntimeResultDelivery = 'pending' | 'failed' | 'confirmed'

/** Непотвърден краен резултат (за повторно предаване от интеграцията). */
export type DominoRuntimeUndeliveredResult = { matchId: string; instance: number; revision: number; delivery: 'pending' | 'failed' }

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
  instance: number
  lifecycle: DominoRuntimeLifecycle
  revision: number
  phase: DominoMatchPhase
  result: Readonly<DominoMatchResult> | null
  /** Дължимото действие; при претоварване то може да чака в подредената опашка (`timerQueued`) — винаги има срок или изрична повреда. */
  timer: { kind: DominoDueAction['kind']; dueAt: number } | null
  timerQueued: boolean
  releaseScheduled: boolean
  finishNotified: boolean
  resultDelivery: DominoRuntimeResultDelivery | null
  faultCode: DominoRuntimeFaultCode | null
  cachedDeliveries: number
}

/** Броячи на runtime (евтини; без история и без постоянни записи). */
export type DominoRuntimeStats = {
  matches: number
  activeMatches: number
  finishedMatches: number
  finishedConfirmed: number
  finishedUndelivered: number
  faultedMatches: number
  retainedMatches: number
  activeGameTimers: number
  releaseTimers: number
  overdueQueue: number
  maxOverdueQueue: number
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
  nonParticipantRejections: number
  systemAccepted: number
  overloadRejections: number
  actorOverloadRejections: number
  busyRejections: number
  clockRegressions: number
  notifications: number
  notificationErrors: number
  asyncNotificationErrors: number
  listenerContractErrors: number
  resultsConfirmed: number
  releaseRefusals: number
  duplicateAcknowledgements: number
  rejectedAcknowledgements: number
  capacityRejections: number
  retentionRejections: number
  evictions: number
  schedulerErrors: number
  callbackErrors: number
  startErrors: number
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
  /**
   * Потвърждение, че интеграцията е предала крайния резултат на конкретния мач (`instance` и `revision` от 'match-finished'). Идемпотентно;
   * старо потвърждение (друг instance или ревизия) не засяга друг мач. Само потвърден резултат се освобождава автоматично.
   */
  acknowledgeMatchResult(matchId: unknown, instance: unknown, revision: unknown): DominoRuntimeAcknowledgeResult
  /** Непотвърдените крайни резултати (за повторно предаване). */
  listUndeliveredResults(): readonly DominoRuntimeUndeliveredResult[]
  /** Сървърна диагностика; null за непознат мач. */
  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null
  /** Дълбоко копие на авторитетното състояние — САМО за сървъра (бъдещото persistence); съдържа скрити данни, никога към клиент. */
  getMatchStateCopy(matchId: unknown): DominoMatchState | null
  /**
   * Изрично освобождаване: приключил мач — САМО с потвърден резултат (непотвърден — никога, включително след спиране); повреден мач без
   * краен резултат; след спиране — и активен. Активен мач на работещ runtime не се освобождава. false — отказ (нищо не се променя).
   */
  releaseMatch(matchId: unknown): boolean
  /** Броячите. */
  getStats(): DominoRuntimeStats
  /** Безопасно спиране: отменя всички таймери, отказва нови команди, запазва фиксираните резултати и състояния за предаване. */
  stop(): void
  readonly stopped: boolean
}

// ── Вътрешни типове ─────────────────────────────────────────────────────────

/** Игровият срок на мача: Node таймер или (при претоварване) място в подредената опашка на просрочените срокове. */
type GameTimer = { handle: DominoTimerHandle | null; queued: boolean; key: string; kind: DominoDueAction['kind']; dueAt: number; generation: number }
type LifecycleTimer = { handle: DominoTimerHandle; generation: number }
/** Отложено извикване „скоро“: setImmediate или резервно setTimer(0) (за правилната отмяна). */
type SoonCall = { handle: DominoTimerHandle; viaTimer: boolean }
type DrainCall = SoonCall & { generation: number }
type Category = 'active' | 'confirmed' | 'undelivered' | 'faulted'

type MatchEntry = {
  readonly matchId: string
  readonly instance: number
  state: DominoMatchState
  revision: number
  prevRevision: number
  lifecycle: DominoRuntimeLifecycle
  /** Суровите събития САМО на последния приет преход (сървърни; проектират се за получател при поискване). */
  lastEvents: readonly DominoMatchEvent[]
  /** Изгледите на текущата ревизия по получател ('public' или 'p:<участник>'); изчиства се при всяка нова ревизия. */
  cache: Map<string, DominoRuntimeDelivery>
  timer: GameTimer | null
  releaseTimer: LifecycleTimer | null
  result: Readonly<DominoMatchResult> | null
  finishNotified: boolean
  delivery: DominoRuntimeResultDelivery | null
  faultCode: DominoRuntimeFaultCode | null
  turnClientCount: number
}

type Pending = { entry: MatchEntry; notification: DominoRuntimeNotification }

const PUBLIC_AUDIENCE = 'public'
const START_KEYS: readonly string[] = ['matchId', 'playerIds', 'turnSeconds', 'targetScore']
const OPTION_KEYS: readonly string[] = ['limits', 'onNotification']
const DEPENDENCY_KEYS: readonly string[] = ['clock', 'scheduler', 'random', 'seedSource', 'seatRandom', 'botStrategy']
const SCHEDULER_FAILURE = 'scheduler-failure'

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
const CONFIRMED: DominoRuntimeAcknowledgeResult = Object.freeze({ status: 'confirmed' })
const ALREADY_CONFIRMED: DominoRuntimeAcknowledgeResult = Object.freeze({ status: 'already-confirmed' })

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

function faultCodeOf(error: unknown): DominoRuntimeFaultCode {
  return error instanceof DominoEngineError ? error.code : error instanceof RuntimeInconsistency ? 'runtime-inconsistency' : 'unexpected-error'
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
  if (limits.maxClientCommandsPerActorPerTurn > limits.maxClientCommandsPerTurn) throw new DominoRuntimeError('invalid-config', 'limits: the per-actor budget cannot exceed the total budget')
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

/** Вграденият `then` на нативния Promise, взет при зареждането (не зависи от подменен `then` на конкретен обект). */
const NATIVE_THEN = Promise.prototype.then

/** Какво е върнал получателят: нищо (или обикновена стойност), нативен Promise или чужд thenable (нарушение на договора). */
function classifyOutcome(value: unknown): 'plain' | 'promise' | 'foreign-thenable' {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return 'plain'
  if (value instanceof Promise) return 'promise'
  try {
    return typeof (value as { then?: unknown }).then === 'function' ? 'foreign-thenable' : 'plain'
  } catch {
    return 'foreign-thenable' // хвърлящ getter за `then`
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
  /** Броят на мачовете по категория (поддържа се при всяка промяна — без обхождане при старт). */
  readonly #counts: Record<Category, number> = { active: 0, confirmed: 0, undelivered: 0, faulted: 0 }
  /** Приключилите с потвърден резултат по реда на потвърждението (кандидати за изместване при пълен капацитет). */
  readonly #confirmed = new Set<MatchEntry>()
  /** Подредената опашка на просрочените срокове (по срок, после по реда на постъпване); всеки мач — най-много веднъж. */
  readonly #overdue: MatchEntry[] = []
  #drainTimer: DrainCall | null = null
  #stopped = false
  /** Вътре в преход или в уведомяването: всяко повторно влизане е отказано / отложено. */
  #busy = false
  /** Последното подадено време (монотонно за целия runtime, включително при отказани команди). */
  #lastNow = 0
  #generation = 0
  #nextInstance = 0
  #activeGameTimers = 0
  #releaseTimers = 0
  // Бюджетът на текущия цикъл на event loop.
  /** Подновяването на бюджета (setImmediate или резервно setTimer(0)); null — няма планирано. */
  #turnReset: SoonCall | null = null
  #turnClientCount = 0
  #turnSystemCount = 0
  readonly #turnTouched = new Set<MatchEntry>()
  /** Командите на подател в текущия цикъл; най-много maxClientCommandsPerTurn записа (само преброени команди), изчиства се всеки цикъл. */
  readonly #turnActors = new Map<string, number>()
  readonly #stats = {
    maxOverdueQueue: 0,
    timersArmed: 0, timersKept: 0, timersCancelled: 0, timerCallbacks: 0, staleCallbacks: 0, prematureCallbacks: 0, deferredCallbacks: 0,
    transitions: 0, clientAccepted: 0, clientRejected: 0, nonParticipantRejections: 0, systemAccepted: 0, overloadRejections: 0,
    actorOverloadRejections: 0, busyRejections: 0, clockRegressions: 0, notifications: 0, notificationErrors: 0, asyncNotificationErrors: 0,
    listenerContractErrors: 0, releaseRefusals: 0, resultsConfirmed: 0, duplicateAcknowledgements: 0, rejectedAcknowledgements: 0, capacityRejections: 0, retentionRejections: 0, evictions: 0,
    schedulerErrors: 0, callbackErrors: 0, startErrors: 0, viewsBuilt: 0, viewCacheHits: 0, viewErrors: 0, maxTurnClientLoad: 0,
    maxTurnSystemLoad: 0, faults: 0, released: 0,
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
    this.#recoverScheduling()
    const parsed = readStartRequest(request)
    if (parsed === null) return rejected('invalid-request')
    if (this.#matches.has(parsed.matchId)) return rejected('duplicate-match')
    // Проверка на участниците ПРЕДИ капацитета и случайността: отказан старт не тегли нищо и не измества нищо.
    try {
      assertValidDominoPlayerIds(parsed.playerIds)
    } catch {
      return rejected('invalid-request')
    }
    if (parsed.playerIds.length !== 2 && parsed.playerIds.length !== 4) return rejected('invalid-request')
    if (parsed.turnSeconds !== undefined && !isDominoTurnSeconds(parsed.turnSeconds)) return rejected('invalid-request')
    if (parsed.targetScore !== undefined && !(Number.isSafeInteger(parsed.targetScore) && (parsed.targetScore as number) >= 1 && (parsed.targetScore as number) <= DOMINO_MAX_TARGET_SCORE)) return rejected('invalid-request')
    const capacity = this.#reserveCapacity()
    if (capacity !== null) return rejected(capacity)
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
      this.#nextInstance += 1
      const entry: MatchEntry = {
        matchId: parsed.matchId, instance: this.#nextInstance, state, revision: 1, prevRevision: 0, lifecycle: 'active', lastEvents: [],
        cache: new Map([[PUBLIC_AUDIENCE, publicDelivery]]), timer: null, releaseTimer: null, result: null, finishNotified: false, delivery: null,
        faultCode: null, turnClientCount: 0,
      }
      // Първо таймерът, после регистрацията: ако scheduler-ът откаже, в паметта не остава мач без срок.
      try {
        this.#armTimer(entry, due, now)
      } catch {
        this.#stats.schedulerErrors += 1
        this.#stats.startErrors += 1
        return rejected('runtime-error')
      }
      this.#matches.set(entry.matchId, entry)
      this.#counts.active += 1
      const frozenSeats = Object.freeze([...seats])
      pending.push({ entry, notification: Object.freeze({ kind: 'match-started', matchId: entry.matchId, instance: entry.instance, revision: 1, seats: frozenSeats }) })
      return Object.freeze({ status: 'started', matchId: entry.matchId, instance: entry.instance, revision: 1, seats: frozenSeats })
    } catch {
      // Неочаквана грешка ПРЕДИ регистрацията: в паметта няма нищо от този старт.
      this.#stats.startErrors += 1
      return rejected('runtime-error')
    } finally {
      this.#endCritical(pending)
    }
  }

  /**
   * Капацитетът за нов мач: при твърде много задържани (непотвърдени резултати + повредени) — 'retention-exceeded'; при пълна памет се
   * измества най-рано потвърденият приключил мач (резултатът му вече е предаден); иначе — 'capacity-exceeded'. Задържан мач не се измества.
   */
  #reserveCapacity(): 'capacity-exceeded' | 'retention-exceeded' | null {
    const retained = this.#counts.undelivered + this.#counts.faulted
    if (retained >= Math.min(this.#limits.maxRetainedMatches, this.#limits.maxMatches)) {
      this.#stats.retentionRejections += 1
      return 'retention-exceeded'
    }
    if (this.#matches.size >= this.#limits.maxMatches) {
      const oldest = this.#confirmed.values().next()
      if (oldest.done === true) {
        this.#stats.capacityRejections += 1
        return 'capacity-exceeded'
      }
      this.#remove(oldest.value)
      this.#stats.evictions += 1
    }
    return null
  }

  // ── Клиентски вход ──

  submitClientCommand(matchId: unknown, actorId: unknown, command: unknown): DominoRuntimeCommandResult {
    if (this.#stopped) return rejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return rejected('runtime-busy')
    }
    this.#recoverScheduling()
    if (!isId(matchId) || !isId(actorId)) return rejected('invalid-request')
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return rejected('unknown-match')
    if (entry.lifecycle === 'faulted') return rejected('match-unavailable')
    if (entry.lifecycle === 'finished') return rejected('match-finished')
    // Правото на участие — ПРЕДИ бюджета: непознат профил и напуснал или елиминиран участник не изразходват бюджета на мача и общия бюджет.
    const status = getDominoPlayerStatus(entry.state.statuses, actorId)
    if (status !== 'active') {
      this.#stats.clientRejected += 1
      this.#stats.nonParticipantRejections += 1
      return rejected(status === null ? 'not-participant' : 'player-left')
    }
    this.#noteTurn()
    const actorCount = this.#turnActors.get(actorId) ?? 0
    if (this.#turnClientCount >= this.#limits.maxClientCommandsPerTurn || entry.turnClientCount >= this.#limits.maxClientCommandsPerMatchPerTurn || actorCount >= this.#limits.maxClientCommandsPerActorPerTurn) {
      this.#stats.overloadRejections += 1
      if (actorCount >= this.#limits.maxClientCommandsPerActorPerTurn) this.#stats.actorOverloadRejections += 1
      return rejected('overloaded')
    }
    this.#turnClientCount += 1
    entry.turnClientCount += 1
    this.#turnTouched.add(entry)
    this.#turnActors.set(actorId, actorCount + 1)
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

  // ── Предаване на резултата ──

  acknowledgeMatchResult(matchId: unknown, instance: unknown, revision: unknown): DominoRuntimeAcknowledgeResult {
    this.#recoverScheduling()
    if (!isId(matchId) || !Number.isSafeInteger(instance) || !Number.isSafeInteger(revision)) return this.#ackRejected('invalid-request')
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return this.#ackRejected('unknown-match')
    // Идентичността на конкретния мач: старо потвърждение за освободен мач със същия matchId не засяга новия.
    if (entry.instance !== instance) return this.#ackRejected('stale-acknowledgement')
    if (entry.lifecycle !== 'finished') return this.#ackRejected('not-finished')
    if (entry.revision !== revision) return this.#ackRejected('stale-acknowledgement')
    if (entry.delivery === 'confirmed') {
      this.#stats.duplicateAcknowledgements += 1
      return ALREADY_CONFIRMED
    }
    this.#setCategory(entry, () => {
      entry.delivery = 'confirmed'
    })
    this.#stats.resultsConfirmed += 1
    // Само потвърден резултат се освобождава автоматично; без таймер (спрян runtime или грешка на scheduler-а) — изрично releaseMatch.
    this.#scheduleRelease(entry)
    return CONFIRMED
  }

  #ackRejected(reason: 'invalid-request' | 'unknown-match' | 'stale-acknowledgement' | 'not-finished'): DominoRuntimeAcknowledgeResult {
    this.#stats.rejectedAcknowledgements += 1
    return rejected(reason)
  }

  listUndeliveredResults(): readonly DominoRuntimeUndeliveredResult[] {
    const list: DominoRuntimeUndeliveredResult[] = []
    for (const entry of this.#matches.values()) {
      if (entry.lifecycle === 'finished' && entry.delivery !== 'confirmed') {
        list.push(Object.freeze({ matchId: entry.matchId, instance: entry.instance, revision: entry.revision, delivery: entry.delivery === 'failed' ? 'failed' : 'pending' }))
      }
    }
    return Object.freeze(list)
  }

  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null {
    if (typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return null
    return Object.freeze({
      matchId: entry.matchId,
      instance: entry.instance,
      lifecycle: entry.lifecycle,
      revision: entry.revision,
      phase: entry.state.phase,
      result: entry.result,
      timer: entry.timer === null ? null : Object.freeze({ kind: entry.timer.kind, dueAt: entry.timer.dueAt }),
      timerQueued: entry.timer !== null && entry.timer.queued,
      releaseScheduled: entry.releaseTimer !== null,
      finishNotified: entry.finishNotified,
      resultDelivery: entry.delivery,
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
    // Фиксиран краен резултат се освобождава САМО след изрично потвърждение — при всяко състояние (pending, failed, спрян runtime,
    // повреден мач с резултат). Без параметър за заобикаляне. Повреден мач без краен резултат — по отделната политика (изрично).
    if (entry.result !== null && entry.delivery !== 'confirmed') {
      this.#stats.releaseRefusals += 1
      return false
    }
    this.#remove(entry)
    return true
  }

  /** Премахване от паметта (изрично, след задържането или изместване на потвърден резултат). Не хвърля. */
  #remove(entry: MatchEntry): void {
    this.#cancelTimer(entry)
    this.#cancelRelease(entry)
    entry.cache.clear()
    entry.lastEvents = []
    this.#matches.delete(entry.matchId)
    this.#counts[this.#categoryOf(entry)] -= 1
    this.#confirmed.delete(entry)
    this.#turnTouched.delete(entry)
    this.#stats.released += 1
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
    this.#overdue.length = 0
    this.#cancelDrain()
    const reset = this.#turnReset
    this.#turnReset = null
    if (reset !== null) this.#cancelSoon(reset)
    this.#turnTouched.clear()
    this.#turnActors.clear()
  }

  getStats(): DominoRuntimeStats {
    let cached = 0
    for (const entry of this.#matches.values()) cached += entry.cache.size
    return Object.freeze({
      matches: this.#matches.size,
      activeMatches: this.#counts.active,
      finishedMatches: this.#counts.confirmed + this.#counts.undelivered,
      finishedConfirmed: this.#counts.confirmed,
      finishedUndelivered: this.#counts.undelivered,
      faultedMatches: this.#counts.faulted,
      retainedMatches: this.#counts.undelivered + this.#counts.faulted,
      activeGameTimers: this.#activeGameTimers,
      releaseTimers: this.#releaseTimers,
      overdueQueue: this.#overdue.length,
      cachedDeliveries: cached,
      ...this.#stats,
    })
  }

  // ── Категории (капацитет) ──

  #categoryOf(entry: MatchEntry): Category {
    if (entry.lifecycle === 'active') return 'active'
    if (entry.lifecycle === 'faulted') return 'faulted'
    return entry.delivery === 'confirmed' ? 'confirmed' : 'undelivered'
  }

  /** Промяна на жизнения цикъл с поддържане на броячите по категория (само за мач, регистриран в паметта). */
  #setCategory(entry: MatchEntry, change: () => void): void {
    const registered = this.#matches.get(entry.matchId) === entry
    const before = this.#categoryOf(entry)
    change()
    const after = this.#categoryOf(entry)
    if (!registered || before === after) return
    this.#counts[before] -= 1
    this.#counts[after] += 1
    if (before === 'confirmed') this.#confirmed.delete(entry)
    if (after === 'confirmed') this.#confirmed.add(entry)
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
        this.#fault(entry, faultCodeOf(error), pending)
        return rejected('match-unavailable')
      }
      if (result.status === 'rejected') {
        if (trigger === 'client') this.#stats.clientRejected += 1
        return rejected(result.reason)
      }
      const next = result.state
      let due: DominoDueAction | null
      let publicDelivery: DominoRuntimeDelivery
      let finalResult: Readonly<DominoMatchResult> | null = null
      try {
        this.#checkTransition(entry, next, now)
        due = next.phase === 'finished' ? null : getDominoNextDueAction(next)
        if (next.phase !== 'finished' && due === null) throw new RuntimeInconsistency('an active match has no due action')
        publicDelivery = this.#buildDelivery(entry.matchId, next, result.events, null, entry.revision + 1, entry.revision)
        // Крайният резултат се копира и замразява ПРЕДИ подмяната (копие на резултата на двигателя, не се преизчислява).
        if (next.phase === 'finished') finalResult = deepFreeze(cloneDominoMatchResult(next.result!))
      } catch (error) {
        this.#fault(entry, faultCodeOf(error), pending)
        return rejected('match-unavailable')
      }
      // Атомарна подмяна: нищо по-долу не хвърля. Неуспешно планиране на следващия срок → fail-closed за мача (новото състояние остава).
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
      if (finalResult !== null) this.#finish(entry, finalResult, pending)
      else {
        try {
          this.#syncTimer(entry, due!, now)
        } catch {
          this.#stats.schedulerErrors += 1
          this.#fault(entry, SCHEDULER_FAILURE, pending)
        }
      }
      return Object.freeze({ status: 'accepted', matchId: entry.matchId, revision: entry.revision })
    } finally {
      this.#endCritical(pending)
    }
  }

  /** Край на критичната секция: уведомленията (не хвърлят), после флагът — винаги, дори при грешка в уведомяването. */
  #endCritical(pending: Pending[]): void {
    try {
      this.#deliver(pending)
    } finally {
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

  /** Край на мача: таймерът се спира, резултатът се фиксира, уведомлението за края — точно веднъж; предаването чака потвърждение. */
  #finish(entry: MatchEntry, result: Readonly<DominoMatchResult>, pending: Pending[]): void {
    this.#cancelTimer(entry)
    this.#setCategory(entry, () => {
      entry.lifecycle = 'finished'
      entry.result = result
      entry.delivery = 'pending'
    })
    if (!entry.finishNotified) {
      entry.finishNotified = true
      pending.push({ entry, notification: Object.freeze({ kind: 'match-finished', matchId: entry.matchId, instance: entry.instance, revision: entry.revision, result }) })
    }
  }

  /** Fail-closed: мачът спира да приема команди и срокове; последното валидно състояние и вече фиксираният резултат остават. Не хвърля. */
  #fault(entry: MatchEntry, faultCode: DominoRuntimeFaultCode, pending: Pending[]): void {
    if (entry.lifecycle !== 'active') return
    this.#cancelTimer(entry)
    this.#setCategory(entry, () => {
      entry.lifecycle = 'faulted'
      entry.faultCode = faultCode
    })
    entry.cache.clear()
    entry.lastEvents = []
    this.#stats.faults += 1
    pending.push({ entry, notification: Object.freeze({ kind: 'match-faulted', matchId: entry.matchId, instance: entry.instance, revision: entry.revision, faultCode }) })
  }

  /** Повреда извън преход (callback на таймер). Запазва флага на критичната секция на извикващия (ако има такъв). Не хвърля. */
  #faultAndNotify(entries: readonly MatchEntry[], faultCode: DominoRuntimeFaultCode): void {
    const pending: Pending[] = []
    const wasBusy = this.#busy
    this.#busy = true
    try {
      for (const entry of entries) this.#fault(entry, faultCode, pending)
    } finally {
      try {
        this.#deliver(pending)
      } finally {
        this.#busy = wasBusy
      }
    }
  }

  /**
   * Уведомленията — след подмяната. Синхронна грешка и отхвърлен Promise на получателя се броят и поглъщат (без unhandledRejection);
   * преходът е приет и не се повтаря. Успешното извикване НЕ потвърждава предаването на резултата. Не хвърля.
   */
  #deliver(pending: Pending[]): void {
    for (const { entry, notification } of pending) {
      this.#stats.notifications += 1
      if (this.#listener === undefined) continue
      let failed = false
      try {
        const outcome = this.#listener(notification)
        const kind = classifyOutcome(outcome)
        if (kind === 'promise') {
          // Вграденият then на нативния Promise: обработчикът не хвърля, производният Promise винаги се изпълнява — без unhandledRejection.
          NATIVE_THEN.call(outcome as Promise<unknown>, undefined, () => this.#onAsyncFailure(entry, notification))
        } else if (kind === 'foreign-thenable') {
          // Нарушение на договора: чуждият then НЕ се извиква (той би могъл сам да върне отхвърлен Promise).
          this.#stats.listenerContractErrors += 1
          failed = true
        }
      } catch {
        failed = true
      }
      if (failed) {
        this.#stats.notificationErrors += 1
        this.#markDeliveryFailed(entry, notification)
      }
    }
  }

  /** Отхвърлен Promise на получателя (по-късно, извън критичната секция). Проверява идентичността на конкретния мач. Не хвърля. */
  #onAsyncFailure(entry: MatchEntry, notification: DominoRuntimeNotification): void {
    try {
      this.#stats.notificationErrors += 1
      this.#stats.asyncNotificationErrors += 1
      this.#markDeliveryFailed(entry, notification)
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  /** Неуспешно уведомление за края: резултатът остава задържан ('failed'); вече потвърден резултат не се връща назад. */
  #markDeliveryFailed(entry: MatchEntry, notification: DominoRuntimeNotification): void {
    if (notification.kind !== 'match-finished' || this.#matches.get(entry.matchId) !== entry || entry.instance !== notification.instance) return
    if (entry.lifecycle === 'finished' && entry.delivery === 'pending') entry.delivery = 'failed'
  }

  // ── Време ──

  /** Довереното време: часовникът на сървъра, но никога по-рано от вече подаденото (и от последния приет преход на мача). Не хвърля. */
  #takeNow(entry: MatchEntry | null): number {
    let raw: unknown
    try {
      raw = this.#clock.now()
    } catch {
      raw = Number.NaN
    }
    let value = this.#lastNow
    if (typeof raw === 'number' && Number.isFinite(raw) && Math.floor(raw) >= this.#lastNow && Math.floor(raw) <= DOMINO_MAX_TIME_MS) value = Math.floor(raw)
    else this.#stats.clockRegressions += 1
    if (entry !== null && entry.state.updatedAt > value) value = entry.state.updatedAt
    this.#lastNow = value
    return value
  }

  // ── Бюджет на цикъла ──

  /**
   * Подновяването на бюджета в следващия цикъл: setImmediate, при отказ — резервно setTimer(0). Ако и двата механизма откажат, бюджетът
   * НЕ се подновява (fail-closed): броячите остават в сила, претоварващите клиентски команди получават 'overloaded', а системните действия
   * над бюджета чакат в опашката. Всяко следващо извикване опитва отново — при възстановен scheduler бюджетът се подновява нормално.
   */
  #noteTurn(): void {
    if (this.#turnReset !== null || this.#stopped) return
    this.#turnReset = this.#scheduleSoon(() => this.#resetTurn(), 'immediate-first')
  }

  #resetTurn(): void {
    try {
      this.#turnReset = null
      this.#turnClientCount = 0
      this.#turnSystemCount = 0
      for (const entry of this.#turnTouched) entry.turnClientCount = 0
      this.#turnTouched.clear()
      this.#turnActors.clear()
      this.#recoverScheduling()
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  /** Извикване „скоро“ с резервен механизъм (setImmediate ↔ setTimer(0)); null — и двата отказаха. Не хвърля. */
  #scheduleSoon(callback: () => void, order: 'immediate-first' | 'timer-first'): SoonCall | null {
    for (const viaTimer of order === 'immediate-first' ? [false, true] : [true, false]) {
      try {
        return { handle: viaTimer ? this.#scheduler.setTimer(callback, 0) : this.#scheduler.setImmediate(callback), viaTimer }
      } catch {
        this.#stats.schedulerErrors += 1
      }
    }
    return null
  }

  #cancelSoon(call: SoonCall): void {
    try {
      if (call.viaTimer) this.#scheduler.clearTimer(call.handle)
      else this.#scheduler.clearImmediate(call.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  /**
   * Повторен опит за планиране след отказ на scheduler-а: чакащи срокове без общ таймер → нов опит. Вика се при всяка активност на runtime
   * (команда, старт, потвърждение, callback на таймер, подновяване на бюджета). O(1), не хвърля.
   */
  #recoverScheduling(): void {
    if (!this.#stopped && this.#drainTimer === null && this.#overdue.length > 0) this.#armDrain()
  }

  // ── Таймери ──

  /** След приет преход: същото дължимо действие (вид, срок, идентичност) → срокът остава; иначе старият се отменя и се планира новият. */
  #syncTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    if (entry.timer !== null && entry.timer.key === dueKey(due)) {
      this.#stats.timersKept += 1
      return
    }
    this.#cancelTimer(entry)
    this.#armTimer(entry, due, now)
  }

  /** Нов Node таймер за дължимото действие. Хвърля САМО ако scheduler-ът откаже (тогава мачът остава без срок — извикващият решава). */
  #armTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    if (this.#stopped || entry.timer !== null) throw new RuntimeInconsistency('a match can have only one game timer')
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    const handle = this.#scheduler.setTimer(() => this.#onTimer(matchId, generation), Math.max(0, due.dueAt - now))
    entry.timer = { handle, queued: false, key: dueKey(due), kind: due.kind, dueAt: due.dueAt, generation }
    this.#activeGameTimers += 1
    this.#stats.timersArmed += 1
  }

  /** Отмяна на срока (Node таймер или място в опашката). Не хвърля: грешка на clearTimer е безвредна — поколението прави callback-а остарял. */
  #cancelTimer(entry: MatchEntry): void {
    const timer = entry.timer
    if (timer === null) return
    entry.timer = null
    this.#activeGameTimers -= 1
    this.#stats.timersCancelled += 1
    if (timer.queued) {
      const index = this.#overdue.indexOf(entry)
      if (index >= 0) this.#overdue.splice(index, 1)
      return
    }
    try {
      this.#scheduler.clearTimer(timer.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  /**
   * Callback на игровия таймер — изцяло защитен (изключение не стига до event loop). Остарял (отменен, но вече поставен за изпълнение; след
   * спиране; за освободен мач) — без ефект. Над системния бюджет, по време на друг преход или при непразна опашка — срокът влиза в подредената
   * опашка на просрочените срокове (без нов таймер на мач). Иначе — изпълнява се веднага.
   */
  #onTimer(matchId: string, generation: number): void {
    try {
      this.#stats.timerCallbacks += 1
      this.#recoverScheduling()
      const entry = this.#matches.get(matchId)
      if (this.#stopped || entry === undefined || entry.timer === null || entry.timer.queued || entry.timer.generation !== generation) {
        this.#stats.staleCallbacks += 1
        return
      }
      const fired = entry.timer
      if (this.#busy || this.#overdue.length > 0 || this.#turnSystemCount >= this.#limits.maxSystemActionsPerTurn) {
        this.#enqueueOverdue(entry, fired)
        return
      }
      entry.timer = null
      this.#activeGameTimers -= 1
      this.#runDue(entry, fired)
    } catch {
      this.#onCallbackError(matchId)
    }
  }

  /** Неочаквана грешка в callback: засегнатият активен мач става fail-closed; runtime продължава. Не хвърля. */
  #onCallbackError(matchId: string): void {
    this.#stats.callbackErrors += 1
    try {
      const entry = this.#matches.get(matchId)
      if (entry !== undefined && entry.lifecycle === 'active' && !this.#stopped) this.#faultAndNotify([entry], 'unexpected-error')
    } catch {
      // #faultAndNotify не хвърля; защита на event loop от неочаквано.
    }
  }

  /** Изпълнение на дължимото действие (срокът е изтекъл и е взет от таймера или от опашката). */
  #runDue(entry: MatchEntry, fired: GameTimer): void {
    let due: DominoDueAction | null
    try {
      due = getDominoNextDueAction(entry.state)
      if (due === null) throw new RuntimeInconsistency('an active match has no due action')
    } catch (error) {
      this.#faultAndNotify([entry], faultCodeOf(error))
      return
    }
    const now = this.#takeNow(entry)
    if (dueKey(due) !== fired.key || now < due.dueAt) {
      // Преждевременно (или — защитно — разминаване с дължимото действие): действието не се губи, планира се отново.
      this.#stats.prematureCallbacks += 1
      try {
        this.#armTimer(entry, due, now)
      } catch {
        this.#stats.schedulerErrors += 1
        this.#faultAndNotify([entry], SCHEDULER_FAILURE)
      }
      return
    }
    this.#noteTurn()
    this.#turnSystemCount += 1
    if (this.#turnSystemCount > this.#stats.maxTurnSystemLoad) this.#stats.maxTurnSystemLoad = this.#turnSystemCount
    const command = due.command
    const env: DominoMatchEnv = this.#botStrategy === undefined ? { now, random: this.#random } : { now, random: this.#random, botStrategy: this.#botStrategy }
    const result = this.#transact(entry, 'system', due.kind, now, () => applyDominoSystemCommand(entry.state, command, env))
    // Дължимото действие, изведено от текущото състояние и подадено след срока си, трябва да бъде прието: всичко друго е несъответствие → fail-closed.
    if (result.status === 'rejected' && entry.lifecycle === 'active') this.#faultAndNotify([entry], 'runtime-inconsistency')
  }

  // ── Опашка на просрочените срокове (R1) ──

  /**
   * Срокът влиза в опашката по реда на изтичане (при равни — по реда на постъпване). Мачът запазва ЕДИН срок (мястото в опашката заменя
   * Node таймера): без дублиране, без загуба, без нов таймер на мач. Опашката се обработва от ЕДИН общ таймер (#onDrain).
   */
  #enqueueOverdue(entry: MatchEntry, fired: GameTimer): void {
    this.#stats.deferredCallbacks += 1
    this.#generation += 1
    entry.timer = { handle: null, queued: true, key: fired.key, kind: fired.kind, dueAt: fired.dueAt, generation: this.#generation }
    const queue = this.#overdue
    let low = 0
    let high = queue.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const other = queue[middle]!.timer!
      if (other.dueAt < fired.dueAt || (other.dueAt === fired.dueAt && other.generation < this.#generation)) low = middle + 1
      else high = middle
    }
    queue.splice(low, 0, entry)
    if (queue.length > this.#stats.maxOverdueQueue) this.#stats.maxOverdueQueue = queue.length
    this.#noteTurn()
    this.#armDrain()
  }

  /** Общият извикващ механизъм на опашката: setTimer(0), резервно setImmediate. */
  #armDrain(): void {
    if (this.#drainTimer !== null || this.#stopped || this.#overdue.length === 0) return
    this.#generation += 1
    const generation = this.#generation
    const call = this.#scheduleSoon(() => this.#onDrain(generation), 'timer-first')
    if (call !== null) {
      this.#drainTimer = { ...call, generation }
      return
    }
    // И двата механизма отказаха. Сроковете остават в опашката (без загуба и без дублиране) и се обработват при следващата активност, ако
    // има вътрешен повод за нов опит (зареден Node таймер на runtime). Без такъв повод изпълнението не може да бъде гарантирано →
    // явен fail-closed на чакащите мачове ('scheduler-failure').
    if (!this.#hasInternalTrigger()) this.#faultAndNotify([...this.#overdue], SCHEDULER_FAILURE)
  }

  /** Има ли зареден таймер на runtime, чийто callback ще опита отново (игрови Node таймер, таймер за освобождаване, подновяване на бюджета). */
  #hasInternalTrigger(): boolean {
    return this.#activeGameTimers > this.#overdue.length || this.#releaseTimers > 0 || this.#turnReset !== null
  }

  #cancelDrain(): void {
    const drain = this.#drainTimer
    if (drain === null) return
    this.#drainTimer = null
    this.#cancelSoon(drain)
  }

  /** Обработка на опашката: най-старите срокове първи, до системния бюджет на цикъла; остатъкът — в следващия цикъл (един общ таймер). */
  #onDrain(generation: number): void {
    try {
      if (this.#drainTimer === null || this.#drainTimer.generation !== generation) return
      this.#drainTimer = null
      if (this.#stopped) return
      if (!this.#busy) {
        while (this.#overdue.length > 0 && this.#turnSystemCount < this.#limits.maxSystemActionsPerTurn && !this.#stopped) {
          const entry = this.#overdue.shift()!
          const marker = entry.timer
          if (marker === null || !marker.queued) continue // защитно: в опашката е само мач с чакащ срок (#cancelTimer го маха)
          entry.timer = null
          this.#activeGameTimers -= 1
          try {
            this.#runDue(entry, marker)
          } catch {
            this.#onCallbackError(entry.matchId)
          }
        }
      }
      this.#armDrain()
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  // ── Освобождаване на потвърден резултат ──

  /** Таймер за освобождаване на потвърден резултат. Не хвърля: при грешка резултатът остава (изрично releaseMatch или изместване). */
  #scheduleRelease(entry: MatchEntry): void {
    if (this.#stopped || entry.releaseTimer !== null || entry.lifecycle !== 'finished' || entry.delivery !== 'confirmed' || this.#matches.get(entry.matchId) !== entry) return
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    try {
      const handle = this.#scheduler.setTimer(() => this.#onRelease(matchId, generation), this.#limits.finishedRetentionMs)
      entry.releaseTimer = { handle, generation }
      this.#releaseTimers += 1
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  #cancelRelease(entry: MatchEntry): void {
    const timer = entry.releaseTimer
    if (timer === null) return
    entry.releaseTimer = null
    this.#releaseTimers -= 1
    try {
      this.#scheduler.clearTimer(timer.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  #onRelease(matchId: string, generation: number): void {
    try {
      this.#recoverScheduling()
      const entry = this.#matches.get(matchId)
      if (this.#stopped || entry === undefined || entry.releaseTimer === null || entry.releaseTimer.generation !== generation) return
      entry.releaseTimer = null
      this.#releaseTimers -= 1
      if (entry.lifecycle === 'finished' && entry.delivery === 'confirmed') this.#remove(entry)
    } catch {
      this.#stats.callbackErrors += 1
    }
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

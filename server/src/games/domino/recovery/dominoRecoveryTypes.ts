// Домино — типовете на възстановяването при старт (Етап 4Г). Само типове и малки константи; без база, часовник и таймери.
import type { DominoMatchStore, DominoStoreEffect, DominoTableRecord } from '../store/index.js'
import type { DominoRuntime } from '../runtime/index.js'

/**
 * Готовността на модула (startup barrier). Докато не е `ready`, runtime не приема нови мачове (`module-not-ready`), а команда към още
 * невъзстановен мач е отказана. `failed` и `disabled` са fail-closed: бариерата остава затворена. Състоянието НЕ е „готов“, докато има мач,
 * чието възстановяване се повтаря заради временна недостъпност на базата — такъв мач не се анулира, не се пропуска и не се приема за готов.
 */
export type DominoReadiness = 'initialization' | 'recovering' | 'ready' | 'failed' | 'disabled'

/**
 * Състоянието на един мач във възстановяването:
 *  - queued / recovering — още се обработва (включително повторения при временна недостъпност или неясен COMMIT);
 *  - recovered — изместеното състояние е записано трайно (ревизия +1) и мачът е регистриран в runtime;
 *  - cancelled — ДОКАЗАНО невъзстановим (повреден snapshot): анулиран автоматично, `match-cancelled` е в outbox, участниците са освободени;
 *  - held — не се стартира и не се анулира (по-нова версия, фиксиран резултат, несъответствие, повредена база, отказ на runtime …); участието на
 *    профилите остава (защитата срещу участие в друга игра се пази); нужно е внимание на оператор/по-нов код, НЕ автоматично решение;
 *  - missing — мач, който се споменава (напр. от активно участие), но няма ред в хранилището (различно от недостъпен мач);
 *  - closed — приключил или анулиран междувременно: не се стартира; резултатът, outbox и непоказаните резултати не се пипат.
 */
export type DominoRecoveryMatchStatus = 'queued' | 'recovering' | 'recovered' | 'cancelled' | 'held' | 'missing' | 'closed'

export type DominoRecoveryHoldReason =
  | 'newer-version'
  | 'result-fixed'
  | 'inconsistent-table'
  | 'inconsistent-participants'
  | 'time-out-of-range'
  | 'revision-conflict'
  | 'store-refused'
  | 'database-corrupt'
  | 'runtime-refused'
  | 'cancel-refused'
  | 'effects-failed'
  | 'internal-error'

export type DominoRecoveryMatchReport = {
  matchId: string
  status: DominoRecoveryMatchStatus
  /** Причина за `held` / `closed` / `recovering` (последната временна грешка); иначе null. */
  reason: string | null
  /** Брой временни повторения (backoff) за този мач. */
  attempts: number
  /** Ревизията СЛЕД възстановяването (прочетената + 1) за `recovered`. */
  revision: number | null
  anchor: 'stopped-at' | 'saved-at' | null
  /** Компенсираният престой и изместването на игровите времена (отрицателно само при часовник назад). */
  downtimeMs: number | null
  shiftMs: number | null
  clockRegressionMs: number | null
  /** Участниците по места (за интеграцията при Етап 5). */
  participants: readonly string[]
  /** Данните на масата (за интеграцията при Етап 5). */
  table: DominoTableRecord | null
  /** Реално време на синхронната работа за мача (ms) — за измерване. */
  workMs: number
}

export type DominoRecoveryReport = {
  readiness: DominoReadiness
  /** Код на повредата при `failed`. */
  failureCode: string | null
  startedAt: number | null
  readyAt: number | null
  total: number
  queued: number
  recovering: number
  recovered: number
  cancelled: number
  held: number
  missing: number
  closed: number
  turns: number
  /** Най-дългата синхронна работа на цикъл на event loop-а (ms). */
  maxTurnWorkMs: number
  totalWorkMs: number
  /** Временни повторения (backoff), събуждания след първия успех и неясни COMMIT на записа за възстановяване. */
  retries: number
  wakeups: number
  unclearCommits: number
  matches: readonly DominoRecoveryMatchReport[]
}

export type DominoRecoveryLimits = {
  /**
   * Мек бюджет на синхронната работа на възстановяването в един цикъл на event loop-а (ms): нов мач не се започва след изчерпването му, но поне един
   * мач на цикъл винаги се обработва. Не може да скъси една синхронна SQLite операция. Не е окончателна стойност — потвърждава се на VPS.
   */
  maxWorkMsPerTurn: number
}

export const DOMINO_RECOVERY_DEFAULT_LIMITS: Readonly<DominoRecoveryLimits> = Object.freeze({ maxWorkMsPerTurn: 10 })
export const DOMINO_RECOVERY_LIMIT_BOUNDS: Readonly<Record<keyof DominoRecoveryLimits, readonly [number, number]>> = Object.freeze({ maxWorkMsPerTurn: [1, 1000] as const })

/** Контекстът за ефектите при анулиране (Етап 6: връщане на реално удържаните входове) — изпълняват се в САМАТА транзакция на анулирането. */
export type DominoRecoveryCancelContext = { matchId: string; detail: string }

export type DominoRecoveryOptions = {
  limits?: Partial<DominoRecoveryLimits>
  /** false — модулът е изключен (`disabled`): бариерата остава затворена, нищо не се чете и не се променя. */
  enabled?: boolean
  /** Ефекти в транзакцията на автоматичното анулиране (бъдещо връщане на реално удържаните входове). Изключение → мачът се задържа, не се анулира. */
  effectsForCancel?: (context: DominoRecoveryCancelContext) => readonly DominoStoreEffect[] | undefined
  /** Промяна на готовността (не хвърля към модула: изключението се пренебрегва). */
  onReadinessChange?: (readiness: DominoReadiness, report: DominoRecoveryReport) => void
}

/** Частта от store-а, която ползва възстановяването (структурно; `DominoMatchStore` я изпълнява). */
export type DominoRecoveryStore = Pick<
  DominoMatchStore,
  'listActiveMatchIds' | 'listActiveCommitments' | 'loadMatch' | 'getTableRecord' | 'listParticipants' | 'saveTransition' | 'resolveUnconfirmed' | 'cancelMatch'
>

/** Частта от runtime, която ползва възстановяването. */
export type DominoRecoveryRuntime = Pick<DominoRuntime, 'closeAdmission' | 'openAdmission' | 'restoreMatch' | 'trustedNow'>

export interface DominoRecoveryScheduler {
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
  setImmediate(callback: () => void): unknown
  clearImmediate(handle: unknown): void
}

export type DominoRecoveryDependencies = {
  store: DominoRecoveryStore
  runtime: DominoRecoveryRuntime
  scheduler: DominoRecoveryScheduler
  /** Реалното време за измерване на синхронната работа (по подразбиране performance.now) — НЕ е игрово време. */
  workClock?: () => number
}

export interface DominoRecovery {
  /** `initialization → recovering`: затваря бариерата и започва възстановяването (идемпотентно). */
  start(): void
  getReadiness(): DominoReadiness
  getReport(): DominoRecoveryReport
  /** Отменя таймерите. Бариерата остава както е (затворена, ако възстановяването не е приключило). */
  stop(): void
}


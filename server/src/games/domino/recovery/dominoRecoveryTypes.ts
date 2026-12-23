// Домино — типовете на възстановяването при старт (Етап 4Г). Само типове и малки константи; без база, часовник и таймери.
import type { DominoMatchStore, DominoStoreEffect, DominoTableRecord } from '../store/index.js'
import type { DominoRuntime } from '../runtime/index.js'

/**
 * Готовността на модула (startup barrier). Докато не е `ready`, runtime не приема нови мачове (`module-not-ready`), а команда към още
 * невъзстановен мач е отказана. `failed` и `disabled` са fail-closed: бариерата остава затворена. Състоянието НЕ е „готов“, докато има мач,
 * чието възстановяване се повтаря заради временна недостъпност на базата или неясен COMMIT — такъв мач не се анулира, не се пропуска и не се
 * приема за готов. Мач, който не може да бъде прочетен от ТАЗИ версия на кода (`waiting`), не блокира модула и се повтаря автоматично.
 */
export type DominoReadiness = 'initialization' | 'recovering' | 'ready' | 'failed' | 'disabled'

/**
 * Състоянието на един мач във възстановяването (всички са автоматични — няма решение за администратор):
 *  - queued / recovering — още се обработва (включително повторения при временна недостъпност или неясен COMMIT); БЛОКИРА готовността;
 *  - recovered — изместеното състояние е записано трайно (ревизия +1) и мачът е регистриран в runtime;
 *  - cancelled — ДОКАЗАНО невъзстановим незавършен мач: анулиран автоматично, `match-cancelled` е в outbox, участниците са освободени;
 *  - waiting — мачът не може да бъде възстановен СЕГА (по-нова версия на формата, повредена база при четене, неуспешен ефект, конфликт …), но това не е
 *    основание за анулиране: повтаря се автоматично във фонов режим (0,5 → 60 s) и НЕ блокира готовността; участието на профилите остава;
 *  - missing — мач, споменат от активно участие, но без ред в хранилището (различен от недостъпен мач);
 *  - closed — приключил или анулиран: не се стартира; вече фиксиран краен резултат се запазва (с предвиденото уреждане), входове не се връщат.
 */
export type DominoRecoveryMatchStatus = 'queued' | 'recovering' | 'recovered' | 'cancelled' | 'waiting' | 'missing' | 'closed'

export type DominoRecoveryWaitReason =
  | 'newer-version'
  | 'database-corrupt'
  | 'store-refused'
  | 'runtime-refused'
  | 'cancel-refused'
  | 'effects-failed'
  | 'revision-conflict'
  | 'time-out-of-range'
  | 'internal-error'

export type DominoRecoveryMatchReport = {
  matchId: string
  /** 'startup' — мач от трайното хранилище при старт; 'runtime' — повреден в работещ процес и предаден за автоматично възстановяване (Етап 4Ж, D1). */
  source: 'startup' | 'runtime'
  /** Кодът на последната повреда в работещия процес (за 'runtime'), иначе null; общ брой такива повреди на мача. */
  faultCode: string | null
  faults: number
  status: DominoRecoveryMatchStatus
  /** Причина за `waiting` / `closed` / `cancelled` / `recovering` (последната временна грешка); иначе null. */
  reason: string | null
  /** Брой временни повторения (backoff) за този мач и фонови повторения (`waiting`). */
  attempts: number
  waits: number
  /** Ревизията СЛЕД възстановяването (прочетената + 1) за `recovered`. */
  revision: number | null
  anchor: 'stopped-at' | 'saved-at' | null
  /** Компенсираният престой и изместването на игровите времена (отрицателно само при часовник назад). */
  downtimeMs: number | null
  shiftMs: number | null
  clockRegressionMs: number | null
  /** Различия между snapshot-а, участниците и масата, които са сверени от надеждния snapshot (виж dominoRecoveryReconcile.ts). */
  reconciled: readonly string[]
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
  waiting: number
  missing: number
  closed: number
  turns: number
  /** Най-дългата синхронна работа на цикъл на event loop-а (ms). */
  maxTurnWorkMs: number
  totalWorkMs: number
  /** Временни повторения (backoff), фонови повторения на `waiting`, събуждания след първия успех и неясни COMMIT на записа за възстановяване. */
  retries: number
  backgroundRetries: number
  wakeups: number
  unclearCommits: number
  /** Повреди на мачове в работещия процес, предадени от runtime (Етап 4Ж, D1). */
  runtimeFaults: number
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

/** Контекстът за ефектите при довършване на приключване от читав snapshot (Етап 6: предвиденото уреждане) — в САМАТА транзакция. */
export type DominoRecoveryFinishContext = { matchId: string }

export type DominoRecoveryOptions = {
  limits?: Partial<DominoRecoveryLimits>
  /** false — модулът е изключен (`disabled`): бариерата остава затворена, нищо не се чете и не се променя. */
  enabled?: boolean
  /** Ефекти в транзакцията на автоматичното анулиране (бъдещо връщане на реално удържаните входове). Изключение → мачът чака и се повтаря, не се анулира. */
  effectsForCancel?: (context: DominoRecoveryCancelContext) => readonly DominoStoreEffect[] | undefined
  /** Ефекти (предвиденото уреждане) при довършване на приключване от читав snapshot без ред за резултат. Не се викат, когато резултатът вече е фиксиран. */
  effectsForFinish?: (context: DominoRecoveryFinishContext) => readonly DominoStoreEffect[] | undefined
  /** Промяна на готовността (не хвърля към модула: изключението се пренебрегва). */
  onReadinessChange?: (readiness: DominoReadiness, report: DominoRecoveryReport) => void
}

/** Частта от store-а, която ползва възстановяването (структурно; `DominoMatchStore` я изпълнява). */
export type DominoRecoveryStore = Pick<
  DominoMatchStore,
  'listActiveMatchIds' | 'listActiveCommitments' | 'loadMatch' | 'getTableRecord' | 'getMatchResult' | 'listParticipants' | 'saveTransition' | 'resolveUnconfirmed' | 'cancelMatch' | 'finalizeFixedResult' | 'releaseClosedParticipations'
>

/** Частта от runtime, която ползва възстановяването. */
export type DominoRecoveryRuntime = Pick<
  DominoRuntime,
  'closeAdmission' | 'openAdmission' | 'restoreMatch' | 'trustedNow' | 'getMatchInfo' | 'releaseMatch' | 'setFaultHandler' | 'listFaultedMatches' | 'stopped'
>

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
  /** Отменя таймерите (включително фоновите повторения). Бариерата остава както е (затворена, ако възстановяването не е приключило). */
  stop(): void
}

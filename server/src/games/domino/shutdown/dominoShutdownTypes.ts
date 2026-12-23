// Домино — типовете на контролираното спиране (Етап 4Д). Само типове и малки константи; без база, часовник и таймери.
import type { DominoMatchStore } from '../store/index.js'
import type { DominoRuntime } from '../runtime/index.js'

/** Състоянието на спирането: `running` → `stopping` (приемът е затворен, маркерите се записват) → `stopped` (краят е окончателен; нищо не може да пише). */
export type DominoShutdownState = 'running' | 'stopping' | 'stopped'

/**
 * Какво е станало с маркера `stoppedAt` на един активен мач:
 *  - marked / already-marked — маркерът е записан (или вече същият/по-късен е записан) върху ТОЧНАТА ревизия, без промяна на ревизията и `savedAt`;
 *  - skipped-unconfirmed — неясен COMMIT, който не се доказа до края на времето: маркер НЕ се записва върху непотвърдена или остаряла ревизия;
 *  - skipped-conflict — ревизията в хранилището е различна от тази в паметта (не се слага маркер върху остаряла ревизия);
 *  - skipped-unavailable — хранилището остана недостъпно до изтичането на ограниченото време;
 *  - skipped-closed / skipped-missing / skipped-unreadable / skipped-invalid-time — мачът е приключил/анулиран, липсва, е нечетим или маркерът би бил по-ранен от `savedAt`.
 * Всички `skipped-*` са безопасни: следващият старт възстановява мача по `savedAt` (без анулиране; оставащото време е по котвата `savedAt`).
 */
export type DominoShutdownMatchOutcome =
  | 'marked'
  | 'already-marked'
  | 'skipped-unconfirmed'
  | 'skipped-conflict'
  | 'skipped-unavailable'
  | 'skipped-closed'
  | 'skipped-missing'
  | 'skipped-unreadable'
  | 'skipped-invalid-time'

export type DominoShutdownMatchReport = {
  matchId: string
  outcome: DominoShutdownMatchOutcome
  /** Записаният маркер (ms) или null; ревизията, към която е записан (или е била очаквана). */
  stoppedAt: number | null
  revision: number | null
  /** true — игровото време е замразено по-рано от спирането (блокиран запис / неясен COMMIT): маркерът е `blockedSince`, не моментът на спирането. */
  frozenEarlier: boolean
}

export type DominoShutdownReport = {
  /** `complete` — всеки активен мач има маркер; `partial` — поне един няма (възстановяване по `savedAt`; без анулиране). */
  status: 'complete' | 'partial'
  /** Моментът (довереното време на runtime), в който приемът е затворен и игровото време е замразено. */
  stoppedAt: number
  /** true — ограниченото време изтече преди всичко да е записано. */
  timedOut: boolean
  elapsedMs: number
  /** Опити за запис на маркерите (всеки е една транзакция за всички чакащи мачове). */
  attempts: number
  /** Неясни записи, довършени по време на спирането (проверени от store-а). */
  settled: { written: number; notWritten: number; unknown: number; faulted: number }
  marked: number
  skipped: number
  /** Активните мачове в манифеста; приключилите и повредените не получават маркер. */
  active: number
  /** Непотвърдени крайни резултати в runtime (остават в outbox; НЕ се пипат). */
  undeliveredResults: number
  /** Неочаквана грешка по време на спирането (спирането не хвърля; мачовете без маркер се възстановяват по `savedAt`). */
  error: string | null
  matches: readonly DominoShutdownMatchReport[]
}

export type DominoShutdownLimits = {
  /** Ограниченото максимално време на цялото контролирано спиране (ms): без безкрайно чакане за недостъпна база. */
  maxStopMs: number
  /**
   * Етап 4Ж (R6): най-много маркери `stoppedAt` в ЕДНА транзакция. По-голям брой активни мачове се записва на порции (всяка е една транзакция, една след друга в рамките на `maxStopMs`)
   * — няма горна граница на едновременните мачове. Горната граница на опция (5000) е максималният пакет на store-а (`DOMINO_STORE_MAX_MARK_BATCH`).
   */
  maxMarkersPerTransaction: number
}

export const DOMINO_SHUTDOWN_DEFAULT_LIMITS: Readonly<DominoShutdownLimits> = Object.freeze({ maxStopMs: 5000, maxMarkersPerTransaction: 250 })
export const DOMINO_SHUTDOWN_LIMIT_BOUNDS: Readonly<Record<keyof DominoShutdownLimits, readonly [number, number]>> = Object.freeze({ maxStopMs: [50, 120_000] as const, maxMarkersPerTransaction: [1, 5000] as const })

/** График на повторенията при недостъпна база по време на спирането (кратък — спирането е ограничено по време). */
export const DOMINO_SHUTDOWN_RETRY_DELAYS_MS: readonly number[] = Object.freeze([50, 100, 250, 500, 1000, 2000])

export type DominoShutdownOptions = {
  limits?: Partial<DominoShutdownLimits>
  /** Допълнителни модули, които се спират ПЪРВИ, преди затварянето на приема (възстановяването е ЗАДЪЛЖИТЕЛНА зависимост `recovery`, не се подава тук). */
  stopFirst?: ReadonlyArray<{ stop(): void }>
}

/** Частта от runtime, която ползва спирането. */
export type DominoShutdownRuntime = Pick<DominoRuntime, 'beginStop' | 'settleForStop' | 'getStopManifest' | 'stop' | 'listUndeliveredResults'>

/** Частта от store-а, която ползва спирането: само маркерът (атомарно обновяване на snapshot и контролна сума в един запис). */
export type DominoShutdownStore = Pick<DominoMatchStore, 'markStopped'>

export interface DominoShutdownScheduler {
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
  setImmediate(callback: () => void): unknown
  clearImmediate(handle: unknown): void
}

/** Възстановяването при старт (Етап 4Ж, R5): спирането го спира ПЪРВО и изрично — след финалния маркер не може да има нов запис от него. */
export type DominoShutdownRecovery = { stop(): void }

export type DominoShutdownDependencies = {
  runtime: DominoShutdownRuntime
  store: DominoShutdownStore
  /** ЗАДЪЛЖИТЕЛНА (R5): интеграторът не може да забрави да я спре — отсъствието е грешка в конфигурацията. */
  recovery: DominoShutdownRecovery
  scheduler: DominoShutdownScheduler
  /** Монотонно реално време (ms) за ограниченото време на спирането (по подразбиране performance.now) — НЕ е игрово време. */
  now?: () => number
}

export interface DominoShutdown {
  /**
   * Контролирано спиране: затваря приема, довършва неясните записи, отменя таймерите и повторенията, записва `stoppedAt` и спира runtime-а. Идемпотентно:
   * повторен SIGTERM/stop връща СЪЩИЯ Promise и не създава допълнителни ефекти. Никога не хвърля; винаги приключва в `maxStopMs`.
   */
  stop(): Promise<DominoShutdownReport>
  getState(): DominoShutdownState
  /** Отчетът след края на спирането; null преди това. */
  getReport(): DominoShutdownReport | null
}

// Домино — чисти помощници за възстановяване и повторение (Етап 4Б): без база, часовник и таймери. Оркестрацията при старт е Етап 4Г,
// планирането на повторенията — Етап 4В; тук са само правилата, решени от собственика (раздел 27.10), за да се тестват отделно.
import { restoreDominoSnapshotTime, type DominoSnapshotTimeRestore } from '../persistence/index.js'
import type { DominoLoadResult, DominoTransitionInput } from './dominoStoreTypes.js'

/**
 * График на неблокиращите повторни опити при временна грешка на базата (BUSY, LOCKED, IOERR, пълен диск, неясен COMMIT, който не може да се
 * провери): 0,5 → 1 → 2 → 4 → 8 → 15 s (таван), до успех. Същият модел като при Свара (9Д.6). Времето между опитите е асинхронно — никога
 * синхронно изчакване в event loop.
 */
export const DOMINO_STORE_RETRY_DELAYS_MS: readonly number[] = Object.freeze([500, 1000, 2000, 4000, 8000, 15_000])

/**
 * ПРЕДЛОЖЕН времеви бюджет на трайните системни действия в един цикъл на event loop-а (Етап 4В го прилага; стойността се потвърждава на VPS).
 * Основание (bench:domino-store, локално): трайно действие (двигател + запис, WAL + FULL) ≈ p50 2,5 / p95 4,3 / p99 7,1 ms; 64 последователни
 * действия блокират event loop-а ≈ 160–180 ms — затова броят на действията (сега 64) трябва да се ограничи ПО ВРЕМЕ: най-много 20 ms синхронна работа
 * на цикъл (≈ 4 действия по p95), но най-малко едно действие на цикъл (срок никога не се губи); броячният таван остава само като защита.
 * Гаранциите за трайност не се намаляват — бюджетът само разпределя работата върху повече цикли.
 */
export const DOMINO_PERSISTED_SYSTEM_WORK_BUDGET_MS = 20

/** Пауза преди опит номер `attempt` (0 е първото повторение); над последния елемент — таванът. */
export function dominoStoreRetryDelayMs(attempt: number): number {
  const index = Number.isSafeInteger(attempt) && attempt > 0 ? Math.min(attempt, DOMINO_STORE_RETRY_DELAYS_MS.length - 1) : 0
  return DOMINO_STORE_RETRY_DELAYS_MS[index]!
}

/**
 * Решението на собственика (27.10): основание за автоматично анулиране е САМО доказано невъзстановим мач — записът е прочетен и е повреден
 * (несъвпадение на контролната сума, невалиден snapshot, несъответствие със състоянието на реда). НЕ са основание: по-нова версия на формата
 * (`newer-version`), временна недостъпност на базата (`unavailable`), липсващ ред, неясен COMMIT и вътрешна грешка. Решението за самото
 * анулиране е на recovery слоя (4Г), не на store-а.
 */
export function isDominoLoadProvenUnrecoverable(result: DominoLoadResult): boolean {
  return result.status === 'rejected' && result.category === 'corrupted'
}

export type DominoRecoveryCandidate =
  | { status: 'ready'; input: DominoTransitionInput; restore: Extract<DominoSnapshotTimeRestore, { status: 'restored' }> }
  | { status: 'rejected'; reason: 'not-in-progress' | 'invalid-recovery-time' | 'invalid-snapshot' | 'time-out-of-range' }

/**
 * Кандидатът за запис при възстановяване (решение 27.10): компенсацията на престоя (`restoreDominoSnapshotTime`), ревизия +1, `savedAt` = времето
 * на възстановяването, `stoppedAt` = null. Записът минава през `saveTransition` с `expectedRevision` = ревизията на прочетения ред:
 * вторият опит от същото прочетено състояние е `revision-conflict` — компенсацията не може да се приложи повторно; следващо възстановяване
 * има за котва новия `savedAt`. Приключил или анулиран мач не се възстановява.
 */
export function prepareDominoRecoveryCandidate(loaded: Extract<DominoLoadResult, { status: 'loaded' }>, recoveryAt: number): DominoRecoveryCandidate {
  if (loaded.matchStatus !== 'in-progress') return { status: 'rejected', reason: 'not-in-progress' }
  const restore = restoreDominoSnapshotTime(loaded.snapshot, recoveryAt)
  if (restore.status === 'rejected') return { status: 'rejected', reason: restore.reason }
  return {
    status: 'ready',
    restore,
    input: { snapshot: { revision: loaded.revision + 1, savedAt: recoveryAt, stoppedAt: null, state: restore.state }, expectedRevision: loaded.revision },
  }
}

// Домино — типовете на устойчивото съхранение (Етап 4Б). Само типове и малки чисти помощници; без база.
import type { DominoMatchResult, DominoPlayerStatus } from '../engine/index.js'
import type { DominoMatchSnapshot, DominoSnapshotInput, DominoSnapshotRejection, DominoSnapshotRejectionCategory } from '../persistence/index.js'

export type DominoStoreMatchStatus = 'in-progress' | 'finished' | 'cancelled'

/**
 * Резултат на НЕУСПЕШЕН запис:
 *  - 'not-written' — СИГУРНО нищо не е записано (грешка преди COMMIT, COMMIT върнат или отказ преди записа);
 *  - 'unknown'     — COMMIT е бил изпълнен, но резултатът е неясен (транзакцията е затворена) → редът може да е записан; кандидатът е запазен в
 *                    store-а и се проверява автоматично (ревизия + контролна сума) — виж `resolveUnconfirmed`.
 */
export type DominoStoreWriteOutcome = 'not-written' | 'unknown'

export type DominoStoreFailureReason =
  // Временна недостъпност на базата (повторение с неблокиращо изчакване; НЕ е основание за анулиране).
  | 'busy'
  | 'locked'
  | 'disk-full'
  | 'io-error'
  | 'database-error'
  | 'database-corrupt'
  // Откази по правилата на store-а (детерминирани; повторението на същия запис дава същия отказ).
  | 'revision-conflict'
  | 'match-not-found'
  | 'match-exists'
  | 'table-already-started'
  | 'match-closed'
  | 'result-fixed'
  | 'participant-active-elsewhere'
  | 'participants-mismatch'
  | 'unconfirmed-pending'
  | 'effect-failed'

export type DominoStoreCommitted = {
  status: 'committed'
  matchId: string
  revision: number
  /** SHA-256 (hex) на точния записан текст. */
  sha256: string
  /** true — COMMIT беше неясен и проверката потвърди, че редът е записан (записът НЕ е повторен). */
  verifiedAfterUnknown: boolean
}

export type DominoStoreFailed = {
  status: 'failed'
  reason: DominoStoreFailureReason
  outcome: DominoStoreWriteOutcome
  /** true — временна грешка на базата: повторение по-късно (с backoff) е безопасно; false — детерминиран отказ или повредена база. */
  retryable: boolean
  /** При `participant-active-elsewhere` — профилите с друго активно участие. */
  profileIds?: readonly string[]
}

export type DominoStoreWriteResult = DominoStoreCommitted | DominoStoreFailed

// ── Ефекти в същата транзакция (бъдещите финансови операции — Етап 6) ───────

export type DominoStoreSqlParam = string | number | null
export type DominoStoreRow = Readonly<Record<string, unknown>>

/**
 * Достъп до ТЕКУЩАТА транзакция на store-а. Ефектът не може да управлява транзакцията: BEGIN / COMMIT / ROLLBACK / SAVEPOINT / RELEASE / ATTACH /
 * DETACH / PRAGMA се отказват (грешка → ROLLBACK на цялата транзакция).
 */
export type DominoStoreTransaction = {
  run(sql: string, ...params: DominoStoreSqlParam[]): { changes: number; lastInsertRowid: number }
  get(sql: string, ...params: DominoStoreSqlParam[]): DominoStoreRow | undefined
  all(sql: string, ...params: DominoStoreSqlParam[]): DominoStoreRow[]
}

export type DominoStoreEffectKind = 'create' | 'transition' | 'finish' | 'cancel'

export type DominoStoreEffectContext = {
  kind: DominoStoreEffectKind
  matchId: string
  /** Ревизията, която се записва (за 'cancel' — текущата непроменена). */
  revision: number
  /** Участниците по места. */
  participants: readonly string[]
  /** Фиксираният краен резултат — само за 'finish'. */
  result: Readonly<DominoMatchResult> | null
  /** Доверено време на прехода (за 'cancel' — подаденото `at`). */
  at: number
}

/** Изпълнява се във вътрешността на транзакцията, СЛЕД записа на snapshot-а, участниците, резултата и outbox, и ПРЕДИ COMMIT. Хвърляне → ROLLBACK на всичко. */
export type DominoStoreEffect = (transaction: DominoStoreTransaction, context: DominoStoreEffectContext) => void

// ── Маса ────────────────────────────────────────────────────────────────────

export type DominoTableSettingValue = string | number | boolean | null

/** Данните на масата на започнал мач — трайно, ИЗВЪН игровия snapshot. */
export type DominoTableRecord = {
  matchId: string
  /** Идентичността на масата в лобито (непрозрачна; уникална — една маса започва най-много един мач). */
  tableId: string
  creatorProfileId: string
  /** Входът в жълтици (0 — без вход). Сумите на уреждането са от финансовите записи (Етап 6), не оттук. */
  entryFee: number
  capacity: 2 | 4
  turnSeconds: 5 | 10 | 15 | 20 | 30
  targetScore: number
  /** Допълнителни настройки на интеграцията (достъп, глас …): плоски, ограничени по брой и размер. */
  settings: Readonly<Record<string, DominoTableSettingValue>>
  startedAt: number
}

export type DominoTableRecordInput = Omit<DominoTableRecord, 'settings'> & { settings?: Readonly<Record<string, DominoTableSettingValue>> }

// ── Запис ───────────────────────────────────────────────────────────────────

export type DominoCreateMatchInput = {
  /** Ревизия 1; състоянието е от `startDominoMatch`. */
  snapshot: DominoSnapshotInput
  table: DominoTableRecordInput
  effects?: readonly DominoStoreEffect[]
}

export type DominoTransitionInput = {
  /** `revision` е точно `expectedRevision + 1`. */
  snapshot: DominoSnapshotInput
  expectedRevision: number
  effects?: readonly DominoStoreEffect[]
}

export type DominoCancelReason = 'unrecoverable'

export type DominoCancelInput = {
  matchId: string
  reason: DominoCancelReason
  /** Доверено време на анулирането. */
  at: number
  /** По избор: кратък код на причината за диагностика (малки букви, цифри, тире). */
  detail?: string
  effects?: readonly DominoStoreEffect[]
}

export type DominoCancelResult =
  | { status: 'cancelled'; matchId: string; participants: readonly string[]; outboxId: number; verifiedAfterUnknown: boolean }
  | { status: 'already-cancelled'; matchId: string }
  | DominoStoreFailed

export type DominoUnconfirmedResolution =
  | { status: 'none' }
  | { status: 'written'; kind: 'create' | 'transition' | 'cancel'; matchId: string; revision: number; sha256: string | null; snapshot: DominoMatchSnapshot | null }
  | { status: 'not-written'; kind: 'create' | 'transition' | 'cancel'; matchId: string; expectedRevision: number }
  | { status: 'unknown'; kind: 'create' | 'transition' | 'cancel'; matchId: string }

// ── Маркер за контролирано спиране (4Д) ────────────────────────────────────

export type DominoStoppedEntryStatus =
  | 'marked'
  | 'already-marked'
  | 'revision-conflict'
  | 'not-found'
  | 'closed'
  | 'unreadable'
  | 'invalid-time'
  | 'unconfirmed-pending'

export type DominoMarkStoppedResult =
  | { status: 'done'; entries: ReadonlyArray<{ matchId: string; status: DominoStoppedEntryStatus; revision: number | null; sha256: string | null }>; verifiedAfterUnknown: boolean }
  | DominoStoreFailed

// ── Четене и възстановяване ────────────────────────────────────────────────

export type DominoStoreUnavailable = { status: 'unavailable'; reason: DominoStoreFailureReason; retryable: boolean }

export type DominoLoadRejectionReason = 'unsupported-version' | 'checksum-mismatch' | 'status-mismatch' | DominoSnapshotRejection['reason']

export type DominoLoadResult =
  | { status: 'loaded'; matchId: string; matchStatus: DominoStoreMatchStatus; revision: number; sha256: string; text: string; snapshot: DominoMatchSnapshot }
  | { status: 'rejected'; matchId: string; category: DominoSnapshotRejectionCategory; reason: DominoLoadRejectionReason; rejection: DominoSnapshotRejection | null }
  | { status: 'not-found'; matchId: string }
  | ({ matchId: string } & DominoStoreUnavailable)

export type DominoLoadActiveResult =
  | { status: 'ok'; results: readonly DominoLoadResult[] }
  | DominoStoreUnavailable

export type DominoStoredParticipant = {
  matchId: string
  profileId: string
  seat: number
  status: DominoPlayerStatus
  committed: boolean
  finalScore: number | null
  resultDue: boolean
  resultSeenAt: number | null
}

export type DominoStoredResult = {
  matchId: string
  winnerProfileId: string
  reason: 'target' | 'last-remaining'
  winnerControlledByBot: boolean
  initialPlayerCount: 2 | 4
  finalRevision: number
  finishedAt: number
}

export type DominoUnseenResult = {
  matchId: string
  result: DominoStoredResult
  participant: DominoStoredParticipant
}

export type DominoOutboxEventType = 'match-finished' | 'match-cancelled'

export type DominoOutboxEvent = {
  outboxId: number
  matchId: string
  eventType: DominoOutboxEventType
  idempotencyKey: string
  payload: unknown
  createdAt: number
  deliveredAt: number | null
  deliveryAttempts: number
}

export type DominoMarkResultSeen = 'marked' | 'already-seen' | 'not-due' | 'not-found'
export type DominoMarkOutboxDelivered = 'delivered' | 'already-delivered' | 'not-found'

export type DominoStoreRead<T> = { status: 'ok'; value: T } | DominoStoreUnavailable

export type DominoStoreAudit = { ok: boolean; problems: readonly string[]; matches: number; inProgress: number; finished: number; cancelled: number }

export type DominoStoreStats = {
  writes: number
  committed: number
  failed: number
  unknownCommits: number
  verifiedWritten: number
  verifiedNotWritten: number
  verifiedUnknown: number
  serializeMs: number
  sqliteMs: number
  maxSqliteMs: number
  lastBytes: number
  pending: number
}

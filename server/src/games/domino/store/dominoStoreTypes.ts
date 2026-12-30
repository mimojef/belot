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
  /** `finalizeFixedResult`: мачът няма фиксиран краен резултат (нито ред за резултат, нито приключено състояние в читав snapshot). */
  | 'no-fixed-result'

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

/**
 * Изпълнява се във вътрешността на транзакцията, СЛЕД записа на snapshot-а, участниците, резултата и outbox, и ПРЕДИ COMMIT. Хвърляне → ROLLBACK на всичко.
 * Етап 4Ж2, N2: ефектът е СИНХРОНЕН — върнато обещание се отказва (пълно връщане); манипулаторът е валиден само докато ефектът се изпълнява (запазен и ползван после хвърля);
 * подменянето на транзакцията през суровата връзка (COMMIT/ROLLBACK + BEGIN) се открива преди COMMIT и е fail-stop с проверка на трайното състояние.
 */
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

/** Участник по места от НАДЕЖНИЯ източник (snapshot с проверена контролна сума), когато редовете на участниците не са надеждни. */
export type DominoCancelParticipant = { profileId: string; seat: number; status: string }

export type DominoCancelInput = {
  matchId: string
  reason: DominoCancelReason
  /** Доверено време на анулирането. */
  at: number
  /** По избор: кратък код на причината за диагностика (малки букви, цифри, тире). */
  detail?: string
  /**
   * По избор: участниците от НАДЕЖНИЯ snapshot, когато редовете на `domino_match_players` не съвпадат с него (Етап 4Г, корекция): използват се за
   * outbox събитието и за контекста на ефектите вместо редовете на таблицата. Освобождаването на участията е винаги върху редовете на мача.
   */
  participants?: readonly DominoCancelParticipant[]
  effects?: readonly DominoStoreEffect[]
}

export type DominoCancelResult =
  | { status: 'cancelled'; matchId: string; participants: readonly string[]; outboxId: number; verifiedAfterUnknown: boolean }
  | { status: 'already-cancelled'; matchId: string }
  | DominoStoreFailed

/**
 * Затваряне на мач с ВЕЧЕ ФИКСИРАН краен резултат, който още е записан като „в ход“ (Етап 4Г, корекция): резултатът и предвиденото уреждане се ЗАПАЗВАТ,
 * мачът се приключва, участията се освобождават; НЕ се анулира и НЕ се връщат входове. Ефектите (`effects`) се изпълняват само когато приключването
 * трябва да бъде довършено от читавия snapshot (липсва ред за резултат), в същата транзакция.
 */
export type DominoFinalizeInput = {
  matchId: string
  /** Доверено време на операцията (за `updated_at` и outbox, когато събитието липсва). */
  at: number
  effects?: readonly DominoStoreEffect[]
}

export type DominoFinalizeResult =
  | { status: 'finalized'; matchId: string; source: 'result-row' | 'snapshot'; verifiedAfterUnknown: boolean }
  | { status: 'already-finished'; matchId: string }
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

/** Запис за маркера на контролираното спиране: `stoppedAt` по запис е по-ранният момент на замразяване (блокиран запис), иначе общият. */
export type DominoMarkStoppedEntry = { matchId: string; expectedRevision: number; stoppedAt?: number }

export type DominoMarkStoppedResult =
  | { status: 'done'; entries: ReadonlyArray<{ matchId: string; status: DominoStoppedEntryStatus; revision: number | null; sha256: string | null }>; verifiedAfterUnknown: boolean }
  | DominoStoreFailed

// ── Четене и възстановяване ────────────────────────────────────────────────

export type DominoStoreUnavailable = { status: 'unavailable'; reason: DominoStoreFailureReason; retryable: boolean }

export type DominoLoadRejectionReason = 'unsupported-version' | 'checksum-mismatch' | 'status-mismatch' | DominoSnapshotRejection['reason']

export type DominoLoadResult =
  /** `versionColumnMismatch` (Етап 4Ж, D3): колоната `format_version` (извън контролната сума) се различава от версията в самия запис; записът е валиден, а колоната се поправя при следващия запис. */
  | { status: 'loaded'; matchId: string; matchStatus: DominoStoreMatchStatus; revision: number; sha256: string; text: string; snapshot: DominoMatchSnapshot; versionColumnMismatch?: boolean }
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
  /**
   * Реално изплатената награда на профила за този мач — сумата от ФИНАНСОВИЯ леджър (`domino_winner_payout` на профила в мача, след комисионата на сайта), записана в същата транзакция с резултата.
   * Само победителят има такъв ред; загубил, безплатен мач (без финансови редове) и стара база без финансови таблици → `null`. Само четене — не променя финансите.
   */
  prizeAmount: number | null
}

/**
 * Етап 9А: непотвърдено известие за анулиран мач на профил. `refunded`/`amount` са от ФИНАНСОВИЯ ledger (`domino_stake_refund` на профила в мача), не от предположение или копие: безплатен мач (без финансов ред) →
 * `refunded: false, amount: 0`; платен → реално върнатата сума.
 */
export type DominoUnseenCancellation = {
  matchId: string
  cancelledAt: number
  refunded: boolean
  amount: number
}

export type DominoMarkCancellationSeen = 'marked' | 'already-seen' | 'not-due' | 'not-found'

/**
 * Раздели „Играещи“ / „Приключили“ в лобито: само публичните данни на мач (без snapshot, ръце, купчина и вътрешно състояние). Само четене.
 * `finishedAt` и `winnerProfileId` са само за приключил мач (от фиксирания краен резултат); анулираните мачове никога не са тук.
 */
export type DominoLobbyMatchSummary = {
  matchId: string
  entryFee: number
  capacity: 2 | 4
  startedAt: number
  finishedAt: number | null
  winnerProfileId: string | null
  /** Настройките на масата (от тях модулът чете само знака „гласов чат“; идентификаторът на гласовата маса не напуска сървъра). */
  settings: Readonly<Record<string, DominoTableSettingValue>>
  /** По места. */
  players: ReadonlyArray<{ profileId: string; seat: number }>
}

/** `in-progress` — играещите; `finished` — приключилите, чийто край е НЕ по-рано от `finishedSince` (ms). */
export type DominoLobbyMatchQuery = { status: 'in-progress' } | { status: 'finished'; finishedSince: number }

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

/** Етап 4Ж, D2: освобождаване на осиротели участия на приключил/анулиран мач (идемпотентно). */
export type DominoReleaseResult =
  | { status: 'released'; matchId: string; released: number }
  | { status: 'nothing'; matchId: string }
  | { status: 'in-progress'; matchId: string }
  | { status: 'not-found'; matchId: string }
  | DominoStoreFailed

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

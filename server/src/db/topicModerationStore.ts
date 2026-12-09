import { randomUUID } from 'node:crypto'
import { dbDateToUtc } from './dbDate.js'
import { withBusyTimeout } from './sqliteBusyTimeout.js'
import { commitTransaction, failStopProcess, rollbackAfterFailure } from './sqliteTransactionGuard.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type TopicModeratorRole = 'admin' | 'subadmin' | 'pika_team' | 'top_chat_admin'
export type TopicModerationAction = 'topic_lock' | 'topic_unlock' | 'topic_mute' | 'topic_unmute' | 'topic_delete'

/**
 * "Current lock state" snapshot — derived at READ time от topics.locked_*
 * колоните, огледално на vipStore.toStatusSnapshot (isActive computed от
 * expiry comparison, никога persisted boolean). null lockedUntil/reason
 * значи темата никога не е била заключвана (или lock-ът е бил ръчно
 * премахнат — виж unlockTopic, който explicit NULL-ва колоните).
 */
export type TopicLockSnapshot = {
  isLocked: boolean
  lockedUntil: string | null
  lockedByAccountId: string | null
  lockedReason: string | null
}

export type TopicMuteSnapshot = {
  isMuted: boolean
  mutedUntil: string | null
  mutedByAccountId: string | null
  reason: string | null
}

/**
 * Global Topics-section mute snapshot — виж topic_section_mutes migration
 * коментара за пълния rationale. Shape-ово идентичен на TopicMuteSnapshot
 * (per-topic legacy) нарочно, за да reuse-ва максимално client-side
 * форматиращата логика (formatModerationExpiry и т.н.) без промяна.
 */
export type TopicSectionMuteSnapshot = {
  isMuted: boolean
  mutedUntil: string | null
  mutedByAccountId: string | null
  reason: string | null
}

export type TopicModerationAuditEntry = {
  logId: string
  actorAccountId: string | null
  actorRole: TopicModeratorRole
  action: TopicModerationAction
  topicId: string
  targetProfileId: string | null
  reason: string | null
  expiresAt: string | null
  createdAt: string
}

export type TopicMuteEvidenceSourceKind = 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified'
export type TopicMuteEvidenceStatus = 'active' | 'expired' | 'manually_unmuted'
export type TopicMuteEvidenceReasonCategory =
  | 'insults'
  | 'provocation'
  | 'spam'
  | 'inappropriate_content'
  | 'other'

/**
 * Пълен snapshot — internal/moderator изглед (носи moderator identity, виж
 * §6/§8 в брифа: "На потребителя НЕ показвай кой конкретен moderator го е
 * наложил"). User-facing изгледът маха muted_by_account_id/unmuted_by_account_id
 * на API response ниво (виж handleTopicMuteEvidenceForSelfRequest в index.ts),
 * НЕ отделен store shape — една authoritative заявка, два response mapping-а.
 */
export type TopicMuteEvidenceEntry = {
  muteHistoryId: string
  muteAuditLogId: string
  profileId: string
  sourceTopicId: string
  sourceMessageId: string | null
  sourceKind: TopicMuteEvidenceSourceKind
  sourceBodySnapshot: string
  sourceAttachment: { storageFilename: string; width: number; height: number; isEvidenceCopy: boolean } | null
  sourceCreatedAt: string | null
  originalMessageDeletedAt: string | null
  mutedByAccountId: string | null
  mutedByRole: TopicModeratorRole
  reasonText: string | null
  reasonCategory: TopicMuteEvidenceReasonCategory | null
  durationMs: number
  mutedUntil: string
  status: TopicMuteEvidenceStatus
  unmutedAt: string | null
  unmutedByAccountId: string | null
  createdAt: string
}

/**
 * Известие за ПРИКЛЮЧВАНЕ на мют (виж topic_mute_end_notices migration) —
 * 'expired' = естествено изтичане (открито от sweepExpiredSectionMutes),
 * 'unmuted' = предсрочно премахване от модератор. noticeId е стабилен за
 * доставка/потвърждение от всички устройства на профила.
 */
export type TopicMuteEndNoticeKind = 'expired' | 'unmuted'

export type TopicMuteEndNotice = {
  noticeId: string
  profileId: string
  kind: TopicMuteEndNoticeKind
  mutedUntil: string | null
  endedAt: string
}

export type TopicReportStatus = 'pending' | 'reviewed' | 'dismissed'

export type TopicReportSnapshot = {
  reportId: string
  topicId: string
  /** null — подателят е изтрил профила си (Етап 4E6B); сигналът остава. */
  reporterProfileId: string | null
  reason: string
  status: TopicReportStatus
  reviewedByAccountId: string | null
  reviewedAt: string | null
  createdAt: string
}

export type CreateTopicReportResult =
  | { ok: true; report: TopicReportSnapshot }
  | { ok: false; code: 'duplicate' }

export type TopicModerationStore = {
  // ─── Lock/Unlock (temporary topic write restriction) ───────────────────
  lockTopic: (input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    durationMs: number
  }) => TopicLockSnapshot
  /** No-op idempotent ако темата вече не е заключена (виж брифа т.12) — все пак append-ва audit ред само ако РЕАЛНО е имало активен lock. */
  unlockTopic: (input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }) => { changed: boolean; snapshot: TopicLockSnapshot }
  getTopicLockSnapshot: (topicId: string) => TopicLockSnapshot | null

  // ─── Mute/Unmute (topic-specific, profile_id + topic_id) ────────────────
  muteProfileInTopic: (input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    durationMs: number
  }) => TopicMuteSnapshot
  unmuteProfileInTopic: (input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }) => { changed: boolean }
  getMuteSnapshot: (topicId: string, profileId: string) => TopicMuteSnapshot
  /** Server-authoritative enforcement lookup за send_topic_message/send_topic_reply — expiry checked at read time. */
  isProfileMutedInTopic: (topicId: string, profileId: string) => boolean

  // ─── Global Topics-section mute (enforcement source of truth след GLOBAL
  // TOPICS MUTE брифа) — topicId остава само audit/source context, НЕ
  // enforcement scope. Виж topic_section_mutes migration коментара. ────────
  /**
   * `topicId` е ЕДИНСТВЕНО за audit context ("moderator-ът е задействал
   * действието от тази конкретна тема") — enforcement-ът важи навсякъде в
   * Теми, независимо от коя тема е бил натиснат бутонът.
   */
  /**
   * `sourceMessageId`/`sourceKind` — server-side snapshot evidence (Лафче
   * mute-evidence брифа §1/§3): ЗАДЪЛЖИТЕЛНО извиквано ATOMIC заедно с
   * mute state update-а (обвито в СЪЩАТА BEGIN IMMEDIATE транзакция) — не е
   * позволено mute да се приложи без evidence запис. sourceMessageId е
   * null-able (мутиране без конкретен triggering post, напр. от profile
   * popup) → sourceKind='unspecified', snapshot полетата остават празни.
   */
  muteProfileInTopics: (input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    reasonCategory?: TopicMuteEvidenceReasonCategory | null
    durationMs: number
    sourceMessageId?: string | null
    sourceKind?: TopicMuteEvidenceSourceKind
  }) => TopicSectionMuteSnapshot
  /**
   * Същото като muteProfileInTopics, но отказва (без никаква промяна в
   * mute/audit/evidence), ако профилът ВЕЧЕ има активен мют — проверката е
   * вътре в СЪЩАТА транзакция (не двоен мют при concurrent заявки). За
   * profile-popup входа ("Не позволявай втори мют, докато първият е активен").
   */
  muteProfileInTopicsIfNotMuted: (input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    reasonCategory?: TopicMuteEvidenceReasonCategory | null
    durationMs: number
  }) => { ok: true; snapshot: TopicSectionMuteSnapshot } | { ok: false; code: 'already_muted'; snapshot: TopicSectionMuteSnapshot }
  /**
   * При реално предсрочно премахване създава (в същата транзакция) и
   * 'unmuted' известие за потребителя — `notice` е null само при changed=false.
   */
  unmuteProfileInTopics: (input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }) => { changed: boolean; notice: TopicMuteEndNotice | null }
  /**
   * Открива естествено изтеклите мютове (muted_until <= now), приключва ги
   * атомарно (трие topic_section_mutes реда, evidence -> 'expired') и създава
   * по едно 'expired' известие на приключване. Idempotent: повторно
   * извикване/рестарт не дава дубликати (UNIQUE end_key). Връща само НОВО
   * създадените известия.
   */
  sweepExpiredSectionMutes: (now?: number) => TopicMuteEndNotice[]
  /**
   * Етап 9Д.5 — sweep за периодичния таймер, БЕЗ блокиращо чакане: четене без
   * транзакция (няма изтекли → 'idle', write lock не се докосва); иначе
   * BEGIN IMMEDIATE с busy_timeout 0 само за тази синхронна операция
   * (възстановява се във finally). BUSY/LOCKED/… се хвърлят към викащия
   * (той решава допустимост/backoff); неясен COMMIT се проверява по end_key
   * (без изгубени и без дублирани известия). Срокът на мюта не се променя.
   */
  sweepExpiredSectionMutesBounded: (now?: number) => { status: 'idle' } | { status: 'swept'; notices: TopicMuteEndNotice[] }
  listPendingMuteEndNotices: (profileId: string) => TopicMuteEndNotice[]
  /** Маркира всички pending известия на профила като 'superseded' (има нов активен мют). Връща noticeId-тата. */
  supersedePendingMuteEndNotices: (profileId: string) => string[]
  /** OK от което и да е устройство — само собствено pending известие. */
  acknowledgeMuteEndNotice: (profileId: string, noticeId: string) => boolean
  getSectionMuteSnapshot: (profileId: string) => TopicSectionMuteSnapshot
  /** Server-authoritative enforcement lookup за ВСИЧКИ 5 Topics write paths — expiry checked at read time, никога persisted boolean. */
  isProfileMutedInTopicsSection: (profileId: string) => boolean
  /**
   * Batch version на isProfileMutedInTopicsSection — ЕДНА заявка за целия
   * batch profile IDs (mute indicator icon брифа), не N+1 lookup по
   * sender/message. Връща само profile ID-тата с РЕАЛНО активен (still
   * unexpired) section mute в момента на извикването — expired/manually
   * unmuted профили никога не влизат в резултата.
   */
  getActiveSectionMutedProfileIds: (profileIds: readonly string[]) => Set<string>

  // ─── Mute evidence/history (Лафче mute-evidence брифа) ──────────────────
  /** Internal/moderator изглед — пълен (носи moderator identity). User-facing mapping-ът маха identity полетата на HTTP response ниво (виж index.ts). */
  listMuteEvidenceForProfile: (profileId: string, limit: number) => TopicMuteEvidenceEntry[]
  /**
   * Lafche retention hotfix — за подаден batch storage filenames, връща кои
   * от тях са реферирани от поне един ЖИВ (source_attachment_is_evidence_copy
   * = 0, все още сочещ към споделения normal attachment storage, не към
   * protected evidence copy) mute evidence ред. Retention (index.ts
   * enforceLafcheRetention) ползва това ПРЕДИ да hard-delete-не source поста
   * — ако филм е referenced, файлът трябва да се copy-не в protected evidence
   * storage first (виж copyTopicAttachmentToEvidenceStorage), за да не стане
   * evidence-ът orphan/broken.
   */
  getActiveEvidenceAttachmentReferences: (storageFilenames: readonly string[]) => Map<string, string[]>
  /**
   * Repoint-ва ВСИЧКИ ЖИВИ (is_evidence_copy=0) evidence redove, реферирали
   * `oldFilename`, към `newFilename` в protected evidence storage, и маркира
   * source_attachment_is_evidence_copy=1 — извиква се ТОЧНО ПРЕДИ retention
   * hard-delete-ва source поста (index.ts enforceLafcheRetention). Връща
   * броя обновени redove (за dry-run/logging).
   */
  repointMuteEvidenceAttachmentToEvidenceCopy: (oldFilename: string, newFilename: string) => number
  /** Authorization guard за protected evidence-copy download endpoint — виж имплементацията. */
  isRegisteredEvidenceAttachmentCopy: (storageFilename: string) => boolean

  // ─── Delete (attachments hard-delete + queue insertion, topic/messages
  // soft-delete — всичко в ЕДНА транзакция вътре в deleteTopic) ────────────
  /** Връща storage filenames-ите на ВСИЧКИ attachments в темата — reusable helper (тестове/diagnostics), НЕ нужен за normal delete flow (deleteTopic вече го извиква вътрешно). */
  getAttachmentFilenamesForTopic: (topicId: string) => string[]
  /**
   * Atomic whole-topic SOFT delete — В ЕДНА BEGIN IMMEDIATE транзакция: hard-delete
   * на всички topic_message_attachments redovete + insert на съответните
   * cleanup queue jobs (topic_message_attachment_deletions), после topic/
   * messages soft-delete + audit ред. `deletedAttachmentFilenames` връща
   * точно кои filenames са били hard-deleted (за caller-ово logging/broadcast,
   * queue insertion-ът вече е станал вътре в транзакцията, caller-ът НЕ
   * трябва да enqueue-ва повторно).
   *
   * ЗАБЕЛЕЖКА (corrective pass): manual "кошче" root-topic delete в index.ts
   * (handleTopicDeleteRequest) вече НЕ вика тази функция — вика директно
   * topicHardDeleteService.hardDeleteTopic() (единна транзакция, без
   * persisted status='removed' intermediate state, виж коментара там).
   * Тази функция остава валиден primitive за: (а) съществуващите store-level
   * тестове, (б) евентуален бъдещ soft-delete-first caller, ако продуктово
   * потрябва такъв. purgeRemovedTopicsBefore() по-долу остава authoritative
   * fallback purge за legacy/друг legitimate 'removed' redове.
   */
  deleteTopic: (input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
  }) => { ok: true; deletedAttachmentFilenames: string[] } | { ok: false; code: 'not_found' | 'already_removed' }

  // ─── Reports ─────────────────────────────────────────────────────────────
  createReport: (input: {
    topicId: string
    reporterProfileId: string
    reason: string
  }) => CreateTopicReportResult
  listReports: (status: TopicReportStatus | null, limit: number) => TopicReportSnapshot[]
  countPendingReports: () => number
  reviewReport: (input: {
    reportId: string
    status: 'reviewed' | 'dismissed'
    actorAccountId: string
  }) => { ok: true; report: TopicReportSnapshot } | { ok: false; code: 'not_found' }

  // ─── Audit log ───────────────────────────────────────────────────────────
  listAuditLogForTopic: (topicId: string, limit: number) => TopicModerationAuditEntry[]

  /**
   * 180-дневен final purge — hard-DELETE на removed topics, чийто
   * `removed_at` <= cutoff. Bounded batch (без OFFSET), idempotent/safe за
   * повторни и cross-instance извиквания. Връща брой реално purge-нати
   * теми. Виж имплементацията за пълен FK cascade rationale.
   */
  purgeRemovedTopicsBefore: (cutoff: Date, batchSize: number) => number

  close: () => void
}

type TopicLockRow = {
  status: string
  locked_until: string | null
  locked_by_account_id: string | null
  locked_reason: string | null
}

function toLockSnapshot(row: TopicLockRow, now: number): TopicLockSnapshot {
  if (row.locked_until === null) {
    return { isLocked: false, lockedUntil: null, lockedByAccountId: null, lockedReason: null }
  }
  const lockedUntilIso = dbDateToUtc(row.locked_until)
  const isLocked = new Date(lockedUntilIso).getTime() > now
  return {
    isLocked,
    lockedUntil: lockedUntilIso,
    lockedByAccountId: row.locked_by_account_id,
    lockedReason: row.locked_reason,
  }
}

type TopicMuteRow = {
  muted_until: string
  muted_by_account_id: string | null
  reason: string | null
}

function toMuteSnapshot(row: TopicMuteRow | undefined, now: number): TopicMuteSnapshot {
  if (!row) {
    return { isMuted: false, mutedUntil: null, mutedByAccountId: null, reason: null }
  }
  const mutedUntilIso = dbDateToUtc(row.muted_until)
  return {
    isMuted: new Date(mutedUntilIso).getTime() > now,
    mutedUntil: mutedUntilIso,
    mutedByAccountId: row.muted_by_account_id,
    reason: row.reason,
  }
}

type TopicSectionMuteRow = {
  muted_until: string
  muted_by_account_id: string | null
  reason: string | null
}

function toSectionMuteSnapshot(row: TopicSectionMuteRow | undefined, now: number): TopicSectionMuteSnapshot {
  if (!row) {
    return { isMuted: false, mutedUntil: null, mutedByAccountId: null, reason: null }
  }
  const mutedUntilIso = dbDateToUtc(row.muted_until)
  return {
    isMuted: new Date(mutedUntilIso).getTime() > now,
    mutedUntil: mutedUntilIso,
    mutedByAccountId: row.muted_by_account_id,
    reason: row.reason,
  }
}

function toSqliteDateTimeString(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

type TopicReportRow = {
  report_id: string
  topic_id: string
  reporter_profile_id: string | null
  reason: string
  status: TopicReportStatus
  reviewed_by_account_id: string | null
  reviewed_at: string | null
  created_at: string
}

function toReportSnapshot(row: TopicReportRow): TopicReportSnapshot {
  return {
    reportId: row.report_id,
    topicId: row.topic_id,
    reporterProfileId: row.reporter_profile_id,
    reason: row.reason,
    status: row.status,
    reviewedByAccountId: row.reviewed_by_account_id,
    reviewedAt: row.reviewed_at ? dbDateToUtc(row.reviewed_at) : null,
    createdAt: dbDateToUtc(row.created_at),
  }
}

type AuditRow = {
  log_id: string
  actor_account_id: string | null
  actor_role: TopicModeratorRole
  action: TopicModerationAction
  topic_id: string
  target_profile_id: string | null
  reason: string | null
  expires_at: string | null
  created_at: string
}

function toAuditEntry(row: AuditRow): TopicModerationAuditEntry {
  return {
    logId: row.log_id,
    actorAccountId: row.actor_account_id,
    actorRole: row.actor_role,
    action: row.action,
    topicId: row.topic_id,
    targetProfileId: row.target_profile_id,
    reason: row.reason,
    expiresAt: row.expires_at ? dbDateToUtc(row.expires_at) : null,
    createdAt: dbDateToUtc(row.created_at),
  }
}

// Duplicate/spam guard прозорец за report-и — един и същ (reporter, topic)
// не може да докладва повторно в рамките на този прозорец. Persisted DB
// query (не in-memory Map), restart-safe, следва established
// duplicate-guard семантика (виж isDuplicateTopicMessage в index.ts), но
// тук е по-дълъг прозорец (report-ите са рядко, преднамерено действие, не
// chat спам) — минути, не секунди.
const TOPIC_REPORT_DUPLICATE_WINDOW_MS = 10 * 60 * 1000

// Обичайният busy_timeout на връзката (непроменен). Етап 9Д.5 го понижава до 0
// САМО вътре в sweepExpiredSectionMutesBounded и го връща във finally.
const TOPIC_MODERATION_BUSY_TIMEOUT_MS = 5000

export async function createTopicModerationStore(databaseFilePath: string): Promise<TopicModerationStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec(`PRAGMA busy_timeout = ${TOPIC_MODERATION_BUSY_TIMEOUT_MS};`)

  // ─── Lock/Unlock ──────────────────────────────────────────────────────────

  const selectTopicLockStatement = database.prepare(`
    SELECT status, locked_until, locked_by_account_id, locked_reason FROM topics WHERE topic_id = ? LIMIT 1;
  `)

  const updateTopicLockStatement = database.prepare(`
    UPDATE topics SET status = 'locked', locked_until = ?, locked_by_account_id = ?, locked_reason = ?
    WHERE topic_id = ?;
  `)

  const insertAuditStatement = database.prepare(`
    INSERT INTO topic_moderation_audit_log (
      log_id, actor_account_id, actor_role, action, topic_id, target_profile_id, reason, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
  `)

  // Връща генерирания log_id (нужно за topic_mute_evidence cross-reference,
  // виж insertMuteEvidence по-долу) — съществуващите 8 call sites просто
  // игнорират връщаната стойност (backward-compatible additive промяна).
  function appendAudit(input: {
    actorAccountId: string
    actorRole: TopicModeratorRole
    action: TopicModerationAction
    topicId: string
    targetProfileId: string | null
    reason: string | null
    expiresAt: string | null
  }): string {
    const logId = randomUUID()
    insertAuditStatement.run(
      logId,
      input.actorAccountId,
      input.actorRole,
      input.action,
      input.topicId,
      input.targetProfileId,
      input.reason,
      input.expiresAt,
    )
    return logId
  }

  function lockTopic(input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    durationMs: number
  }): TopicLockSnapshot {
    const now = Date.now()
    const lockedUntil = toSqliteDateTimeString(new Date(now + input.durationMs))

    database.exec('BEGIN IMMEDIATE;')
    try {
      updateTopicLockStatement.run(lockedUntil, input.actorAccountId, input.reason, input.topicId)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_lock',
        topicId: input.topicId,
        targetProfileId: null,
        reason: input.reason,
        expiresAt: lockedUntil,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    const row = selectTopicLockStatement.get(input.topicId) as TopicLockRow
    return toLockSnapshot(row, now)
  }

  // Ръчен unlock връща status обратно на 'active' (НЕ 'removed' — темата не
  // е била премахната) и NULL-ва locked_* колоните directno (не overwrite с
  // минала дата) — виж migration коментара за rationale (семпъл lookup, без
  // допълнителен is_active флаг). Idempotent: ако темата вече не е заключена
  // (locked_until е NULL ИЛИ вече е изтекла естествено), връща changed=false
  // и НЕ append-ва излишен audit ред за "unlock на нищо" (брифа т.12: "не
  // връщай generic server error при harmless repeated action" — тук просто
  // no-op, без грешка).
  const clearTopicLockStatement = database.prepare(`
    UPDATE topics SET status = 'active', locked_until = NULL, locked_by_account_id = NULL, locked_reason = NULL
    WHERE topic_id = ?;
  `)

  function unlockTopic(input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }): { changed: boolean; snapshot: TopicLockSnapshot } {
    const now = Date.now()
    const row = selectTopicLockStatement.get(input.topicId) as TopicLockRow | undefined
    if (row === undefined) {
      return { changed: false, snapshot: { isLocked: false, lockedUntil: null, lockedByAccountId: null, lockedReason: null } }
    }
    const currentSnapshot = toLockSnapshot(row, now)
    if (!currentSnapshot.isLocked) {
      return { changed: false, snapshot: currentSnapshot }
    }

    database.exec('BEGIN IMMEDIATE;')
    try {
      clearTopicLockStatement.run(input.topicId)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_unlock',
        topicId: input.topicId,
        targetProfileId: null,
        reason: null,
        expiresAt: null,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    return { changed: true, snapshot: { isLocked: false, lockedUntil: null, lockedByAccountId: null, lockedReason: null } }
  }

  function getTopicLockSnapshot(topicId: string): TopicLockSnapshot | null {
    const row = selectTopicLockStatement.get(topicId) as TopicLockRow | undefined
    if (row === undefined) return null
    return toLockSnapshot(row, Date.now())
  }

  // ─── Mute/Unmute ──────────────────────────────────────────────────────────

  const upsertMuteStatement = database.prepare(`
    INSERT INTO topic_mutes (topic_id, profile_id, muted_until, muted_by_account_id, reason)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(topic_id, profile_id) DO UPDATE SET
      muted_until = excluded.muted_until,
      muted_by_account_id = excluded.muted_by_account_id,
      reason = excluded.reason,
      created_at = CURRENT_TIMESTAMP;
  `)

  const selectMuteStatement = database.prepare(`
    SELECT muted_until, muted_by_account_id, reason FROM topic_mutes WHERE topic_id = ? AND profile_id = ? LIMIT 1;
  `)

  function muteProfileInTopic(input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    durationMs: number
  }): TopicMuteSnapshot {
    const now = Date.now()
    const mutedUntil = toSqliteDateTimeString(new Date(now + input.durationMs))

    database.exec('BEGIN IMMEDIATE;')
    try {
      upsertMuteStatement.run(input.topicId, input.profileId, mutedUntil, input.actorAccountId, input.reason)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_mute',
        topicId: input.topicId,
        targetProfileId: input.profileId,
        reason: input.reason,
        expiresAt: mutedUntil,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    const row = selectMuteStatement.get(input.topicId, input.profileId) as TopicMuteRow
    return toMuteSnapshot(row, now)
  }

  // Ръчен unmute ТРИЕ реда (не overwrite с минала дата) — семпъл lookup
  // (PRIMARY KEY presence = active mute) без нужда от expiry comparison за
  // "изтрит ли е записа логически". Idempotent: DELETE на несъществуващ ред
  // просто changes=0, без грешка (брифа т.12).
  const deleteMuteStatement = database.prepare(`
    DELETE FROM topic_mutes WHERE topic_id = ? AND profile_id = ?;
  `)

  function unmuteProfileInTopic(input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }): { changed: boolean } {
    const row = selectMuteStatement.get(input.topicId, input.profileId) as TopicMuteRow | undefined
    const wasActive = row !== undefined && toMuteSnapshot(row, Date.now()).isMuted
    if (!wasActive) {
      return { changed: false }
    }

    database.exec('BEGIN IMMEDIATE;')
    try {
      deleteMuteStatement.run(input.topicId, input.profileId)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_unmute',
        topicId: input.topicId,
        targetProfileId: input.profileId,
        reason: null,
        expiresAt: null,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    return { changed: true }
  }

  function getMuteSnapshot(topicId: string, profileId: string): TopicMuteSnapshot {
    const row = selectMuteStatement.get(topicId, profileId) as TopicMuteRow | undefined
    return toMuteSnapshot(row, Date.now())
  }

  function isProfileMutedInTopic(topicId: string, profileId: string): boolean {
    return getMuteSnapshot(topicId, profileId).isMuted
  }

  // ─── Global Topics-section mute (enforcement source of truth) ──────────
  //
  // Reuse-ва идентичен UPSERT/DELETE/BEGIN IMMEDIATE pattern като горния
  // per-topic mute/unmute — единствената разлика е PRIMARY KEY(profile_id)
  // вместо (topic_id, profile_id). `topicId`, подаден на входа, се пази
  // САМО в audit log-а (appendAudit по-долу) като source context — никога
  // не участва в самата topic_section_mutes заявка.

  const upsertSectionMuteStatement = database.prepare(`
    INSERT INTO topic_section_mutes (profile_id, muted_until, muted_by_account_id, reason)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(profile_id) DO UPDATE SET
      muted_until = excluded.muted_until,
      muted_by_account_id = excluded.muted_by_account_id,
      reason = excluded.reason,
      created_at = CURRENT_TIMESTAMP;
  `)

  const selectSectionMuteStatement = database.prepare(`
    SELECT muted_until, muted_by_account_id, reason FROM topic_section_mutes WHERE profile_id = ? LIMIT 1;
  `)

  // ─── Mute evidence/history (Лафче mute-evidence брифа) ────────────────────
  //
  // ЗАЩО query-ваме topic_messages/topic_message_attachments ДИРЕКТНО тук
  // (не през topicMessageStore): established прецедент в тоя файл —
  // selectAttachmentFilenamesForTopicStatement/deleteAttachmentsForTopicStatement
  // по-долу вече правят точно това (deleteTopic flow-а). Всеки store има
  // собствена DatabaseSync connection към СЪЩИЯ физически .sqlite файл —
  // cross-table четене в рамките на ЕДНА транзакция изисква ЕДНА connection
  // (BEGIN IMMEDIATE тук трябва да покрие и snapshot SELECT-а, и evidence
  // INSERT-а atomically), затова не може да делегираме snapshot fetch-а на
  // отделен topicMessageStore instance с друга connection.
  const selectSourceMessageForEvidenceStatement = database.prepare(`
    SELECT body, created_at, deleted_at, topic_id FROM topic_messages WHERE message_id = ? LIMIT 1;
  `)
  const selectSourceAttachmentForEvidenceStatement = database.prepare(`
    SELECT storage_filename, width, height FROM topic_message_attachments WHERE message_id = ? LIMIT 1;
  `)
  const insertMuteEvidenceStatement = database.prepare(`
    INSERT INTO topic_mute_evidence (
      mute_history_id, mute_audit_log_id, profile_id, source_topic_id, source_message_id, source_kind,
      source_body_snapshot, source_attachment_storage_filename, source_attachment_width, source_attachment_height,
      source_created_at, original_message_deleted_at, muted_by_account_id, muted_by_role,
      reason_text, reason_category, duration_ms, muted_until
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `)

  /**
   * Server-side snapshot (Лафче mute-evidence брифа §1/§3: "Snapshot-ът
   * трябва да се създава server-side от DB данните", "Не вярвай на content,
   * изпратен от клиента") — зарежда source_body_snapshot/attachment
   * ИЗКЛЮЧИТЕЛНО от topic_messages/topic_message_attachments в момента на
   * mute-а, никога от client payload. sourceMessageId===null означава mute
   * без конкретен triggering post → snapshot полетата остават празни,
   * sourceKind принудително 'unspecified'.
   */
  function insertMuteEvidence(input: {
    muteAuditLogId: string
    profileId: string
    topicId: string
    sourceMessageId: string | null
    sourceKind: TopicMuteEvidenceSourceKind
    mutedByAccountId: string
    mutedByRole: TopicModeratorRole
    reasonText: string
    reasonCategory: TopicMuteEvidenceReasonCategory | null
    durationMs: number
    mutedUntil: string
  }): void {
    const sourceRow = input.sourceMessageId !== null
      ? (selectSourceMessageForEvidenceStatement.get(input.sourceMessageId) as
          { body: string; created_at: string; deleted_at: string | null; topic_id: string } | undefined)
      : undefined
    const attachmentRow = input.sourceMessageId !== null
      ? (selectSourceAttachmentForEvidenceStatement.get(input.sourceMessageId) as
          { storage_filename: string; width: number; height: number } | undefined)
      : undefined

    insertMuteEvidenceStatement.run(
      randomUUID(),
      input.muteAuditLogId,
      input.profileId,
      input.topicId,
      input.sourceMessageId,
      sourceRow ? input.sourceKind : 'unspecified',
      sourceRow?.body ?? '',
      attachmentRow?.storage_filename ?? null,
      attachmentRow?.width ?? null,
      attachmentRow?.height ?? null,
      sourceRow?.created_at ?? null,
      sourceRow?.deleted_at ?? null,
      input.mutedByAccountId,
      input.mutedByRole,
      input.reasonText,
      input.reasonCategory,
      input.durationMs,
      input.mutedUntil,
    )
  }

  function muteProfileInTopics(input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    reasonCategory?: TopicMuteEvidenceReasonCategory | null
    durationMs: number
    sourceMessageId?: string | null
    sourceKind?: TopicMuteEvidenceSourceKind
  }): TopicSectionMuteSnapshot {
    const result = applySectionMute(input, false)
    return result.snapshot
  }

  function muteProfileInTopicsIfNotMuted(input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
    reasonCategory?: TopicMuteEvidenceReasonCategory | null
    durationMs: number
  }): { ok: true; snapshot: TopicSectionMuteSnapshot } | { ok: false; code: 'already_muted'; snapshot: TopicSectionMuteSnapshot } {
    const result = applySectionMute({ ...input, sourceMessageId: null, sourceKind: 'unspecified' }, true)
    return result.applied
      ? { ok: true, snapshot: result.snapshot }
      : { ok: false, code: 'already_muted', snapshot: result.snapshot }
  }

  function applySectionMute(
    input: {
      topicId: string
      profileId: string
      actorAccountId: string
      actorRole: TopicModeratorRole
      reason: string
      reasonCategory?: TopicMuteEvidenceReasonCategory | null
      durationMs: number
      sourceMessageId?: string | null
      sourceKind?: TopicMuteEvidenceSourceKind
    },
    requireNotActive: boolean,
  ): { applied: boolean; snapshot: TopicSectionMuteSnapshot } {
    const now = Date.now()
    const mutedUntil = toSqliteDateTimeString(new Date(now + input.durationMs))

    database.exec('BEGIN IMMEDIATE;')
    try {
      if (requireNotActive) {
        const existing = selectSectionMuteStatement.get(input.profileId) as TopicSectionMuteRow | undefined
        if (toSectionMuteSnapshot(existing, now).isMuted) {
          database.exec('ROLLBACK;')
          return { applied: false, snapshot: toSectionMuteSnapshot(existing, now) }
        }
      }
      // Нов мют -> всяко още непотвърдено "Вече можете да пишете" известие
      // става подвеждащо (случаи C/G) — супресира се в СЪЩАТА транзакция.
      supersedePendingNoticesStatement.run(input.profileId)
      upsertSectionMuteStatement.run(input.profileId, mutedUntil, input.actorAccountId, input.reason)
      const auditLogId = appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_mute',
        topicId: input.topicId,
        targetProfileId: input.profileId,
        reason: input.reason,
        expiresAt: mutedUntil,
      })
      // ЗАДЪЛЖИТЕЛНО в СЪЩАТА транзакция — mute state update без evidence
      // insert е недопустимо (Лафче mute-evidence брифа §3: "Не допускай
      // ситуация: mute е наложен; но evidence/history record липсва").
      insertMuteEvidence({
        muteAuditLogId: auditLogId,
        profileId: input.profileId,
        topicId: input.topicId,
        sourceMessageId: input.sourceMessageId ?? null,
        sourceKind: input.sourceKind ?? 'unspecified',
        mutedByAccountId: input.actorAccountId,
        mutedByRole: input.actorRole,
        reasonText: input.reason,
        reasonCategory: input.reasonCategory ?? null,
        durationMs: input.durationMs,
        mutedUntil,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    const row = selectSectionMuteStatement.get(input.profileId) as TopicSectionMuteRow
    return { applied: true, snapshot: toSectionMuteSnapshot(row, now) }
  }

  // Ръчен unmute ТРИЕ реда (не overwrite с минала дата) — same rationale
  // като deleteMuteStatement по-горе. Idempotent: DELETE на несъществуващ
  // ред просто changes=0, без грешка.
  const deleteSectionMuteStatement = database.prepare(`
    DELETE FROM topic_section_mutes WHERE profile_id = ?;
  `)

  // Маркира НАЙ-СКОРОШНИЯ 'active' evidence ред на профила като
  // manually_unmuted (Лафче mute-evidence брифа §2: "дата/час на предсрочно
  // unmute", "кой е направил unmute"). "Най-скорошен active" вместо "всички
  // active" — по дизайн максимум 1 евентуален active evidence ред на
  // профил в даден момент (mute-ът е section-wide UPSERT, нов mute
  // презаписва предишния state ред, значи предишният evidence ред би
  // трябвало вече да е expired/manually_unmuted от предходно действие; LIMIT
  // 1 е defensive, не разчита на тази инвариантност строго).
  // rowid DESC е tie-break за два mute-а в една и съща секунда (created_at е
  // с точност до секунда) — "последният наложен" остава детерминистичен.
  const selectLatestActiveMuteEvidenceIdStatement = database.prepare(`
    SELECT mute_history_id FROM topic_mute_evidence
    WHERE profile_id = ? AND status = 'active'
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1;
  `)
  const markMuteEvidenceUnmutedStatement = database.prepare(`
    UPDATE topic_mute_evidence
    SET status = 'manually_unmuted', unmuted_at = CURRENT_TIMESTAMP, unmuted_by_account_id = ?
    WHERE mute_history_id = ?;
  `)

  // ─── Известия за приключване на мют (topic_mute_end_notices) ─────────────
  const insertMuteEndNoticeStatement = database.prepare(`
    INSERT OR IGNORE INTO topic_mute_end_notices (
      notice_id, profile_id, end_key, mute_history_id, kind, muted_until, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?);
  `)
  const selectNoticeByEndKeyStatement = database.prepare(`
    SELECT notice_id, profile_id, kind, muted_until, ended_at FROM topic_mute_end_notices WHERE end_key = ?;
  `)
  const supersedePendingNoticesStatement = database.prepare(`
    UPDATE topic_mute_end_notices SET status = 'superseded'
    WHERE profile_id = ? AND status = 'pending';
  `)
  const selectPendingNoticesStatement = database.prepare(`
    SELECT notice_id, profile_id, kind, muted_until, ended_at FROM topic_mute_end_notices
    WHERE profile_id = ? AND status = 'pending'
    ORDER BY created_at ASC, rowid ASC;
  `)
  const acknowledgeNoticeStatement = database.prepare(`
    UPDATE topic_mute_end_notices SET status = 'acknowledged', acknowledged_at = CURRENT_TIMESTAMP
    WHERE notice_id = ? AND profile_id = ? AND status = 'pending';
  `)
  const selectExpiredSectionMutesStatement = database.prepare(`
    SELECT profile_id, muted_until FROM topic_section_mutes WHERE muted_until <= ?;
  `)
  // Точно съвпадение по muted_until — ако междувременно е наложен нов мют
  // (UPSERT с бъдещ muted_until), DELETE-ът не засяга нищо и известие НЕ се
  // създава (случай C: никакво фалшиво "приключи").
  const deleteExpiredSectionMuteStatement = database.prepare(`
    DELETE FROM topic_section_mutes WHERE profile_id = ? AND muted_until = ?;
  `)
  const markExpiredActiveEvidenceStatement = database.prepare(`
    UPDATE topic_mute_evidence SET status = 'expired'
    WHERE profile_id = ? AND status = 'active' AND muted_until <= ?;
  `)

  function insertMuteEndNotice(input: {
    profileId: string
    endKey: string
    muteHistoryId: string | null
    kind: TopicMuteEndNoticeKind
    mutedUntil: string | null
    endedAt: string
  }): TopicMuteEndNotice | null {
    const noticeId = randomUUID()
    const result = insertMuteEndNoticeStatement.run(
      noticeId,
      input.profileId,
      input.endKey,
      input.muteHistoryId,
      input.kind,
      input.mutedUntil,
      input.endedAt,
    )
    if (Number(result.changes) === 0) return null
    return {
      noticeId,
      profileId: input.profileId,
      kind: input.kind,
      mutedUntil: input.mutedUntil !== null ? dbDateToUtc(input.mutedUntil) : null,
      endedAt: dbDateToUtc(input.endedAt),
    }
  }

  function unmuteProfileInTopics(input: {
    topicId: string
    profileId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
  }): { changed: boolean; notice: TopicMuteEndNotice | null } {
    database.exec('BEGIN IMMEDIATE;')
    let notice: TopicMuteEndNotice | null = null
    try {
      // Проверката "активен ли е" е ВЪТРЕ в транзакцията — мют, изтекъл
      // точно сега, се третира като естествено изтичане (sweep-ът ще създаде
      // 'expired' известие), никога като предсрочно премахване.
      const now = Date.now()
      const row = selectSectionMuteStatement.get(input.profileId) as TopicSectionMuteRow | undefined
      if (row === undefined || !toSectionMuteSnapshot(row, now).isMuted) {
        database.exec('ROLLBACK;')
        return { changed: false, notice: null }
      }
      deleteSectionMuteStatement.run(input.profileId)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_unmute',
        topicId: input.topicId,
        targetProfileId: input.profileId,
        reason: null,
        expiresAt: null,
      })
      const latestEvidence = selectLatestActiveMuteEvidenceIdStatement.get(input.profileId) as
        | { mute_history_id: string }
        | undefined
      if (latestEvidence) {
        markMuteEvidenceUnmutedStatement.run(input.actorAccountId, latestEvidence.mute_history_id)
      }
      notice = insertMuteEndNotice({
        profileId: input.profileId,
        endKey: latestEvidence?.mute_history_id ?? `section:${input.profileId}:${row.muted_until}`,
        muteHistoryId: latestEvidence?.mute_history_id ?? null,
        kind: 'unmuted',
        mutedUntil: row.muted_until,
        endedAt: toSqliteDateTimeString(new Date(now)),
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    return { changed: true, notice }
  }

  function sweepExpiredSectionMutes(now: number = Date.now()): TopicMuteEndNotice[] {
    const nowSql = toSqliteDateTimeString(new Date(now))
    const created: TopicMuteEndNotice[] = []

    database.exec('BEGIN IMMEDIATE;')
    try {
      const expiredRows = selectExpiredSectionMutesStatement.all(nowSql) as Array<{ profile_id: string; muted_until: string }>
      for (const row of expiredRows) {
        const latestEvidence = selectLatestActiveMuteEvidenceIdStatement.get(row.profile_id) as
          | { mute_history_id: string }
          | undefined
        const deleted = deleteExpiredSectionMuteStatement.run(row.profile_id, row.muted_until)
        if (Number(deleted.changes) === 0) continue
        markExpiredActiveEvidenceStatement.run(row.profile_id, nowSql)
        const notice = insertMuteEndNotice({
          profileId: row.profile_id,
          endKey: latestEvidence?.mute_history_id ?? `section:${row.profile_id}:${row.muted_until}`,
          muteHistoryId: latestEvidence?.mute_history_id ?? null,
          kind: 'expired',
          mutedUntil: row.muted_until,
          endedAt: row.muted_until,
        })
        if (notice !== null) created.push(notice)
      }
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    return created
  }

  // Етап 9Д.5: ключовете на известията от последния COMMIT с НЕЯСЕН резултат.
  // Докато не са проверени, нов sweep не се изпълнява — иначе при записан
  // COMMIT изтеклите редове вече ги няма и онлайн доставката би се изгубила.
  let unverifiedSweepEndKeys: string[] | null = null

  function noticeFromRow(row: { notice_id: string; profile_id: string; kind: TopicMuteEndNoticeKind; muted_until: string | null; ended_at: string }): TopicMuteEndNotice {
    return {
      noticeId: row.notice_id,
      profileId: row.profile_id,
      kind: row.kind,
      mutedUntil: row.muted_until !== null ? dbDateToUtc(row.muted_until) : null,
      endedAt: dbDateToUtc(row.ended_at),
    }
  }

  function sweepExpiredSectionMutesBounded(now: number = Date.now()): { status: 'idle' } | { status: 'swept'; notices: TopicMuteEndNotice[] } {
    return withBusyTimeout(database, 0, TOPIC_MODERATION_BUSY_TIMEOUT_MS, 'topicModeration.muteExpirySweep', failStopProcess, () => {
      // 1) Неразрешен неясен COMMIT от предишен опит: четене по end_key.
      if (unverifiedSweepEndKeys !== null) {
        const found: TopicMuteEndNotice[] = []
        for (const endKey of unverifiedSweepEndKeys) {
          const row = selectNoticeByEndKeyStatement.get(endKey) as Parameters<typeof noticeFromRow>[0] | undefined
          if (row !== undefined) found.push(noticeFromRow(row))
        }
        // Транзакцията е атомарна: поне едно известие → COMMIT е минал (доставяме
        // ги сега); нито едно → върнато е (изтеклите редове са пак там).
        unverifiedSweepEndKeys = null
        if (found.length > 0) return { status: 'swept' as const, notices: found }
      }

      // 2) Четене без транзакция: в WAL не взема write lock и не получава BUSY.
      const nowSql = toSqliteDateTimeString(new Date(now))
      if ((selectExpiredSectionMutesStatement.all(nowSql) as unknown[]).length === 0) return { status: 'idle' as const }

      // 3) Има работа → write lock (timeout 0: BUSY веднага, без чакане).
      database.exec('BEGIN IMMEDIATE;')
      const created: TopicMuteEndNotice[] = []
      const createdEndKeys: string[] = []
      try {
        const expiredRows = selectExpiredSectionMutesStatement.all(nowSql) as Array<{ profile_id: string; muted_until: string }>
        for (const row of expiredRows) {
          const latestEvidence = selectLatestActiveMuteEvidenceIdStatement.get(row.profile_id) as
            | { mute_history_id: string }
            | undefined
          const deleted = deleteExpiredSectionMuteStatement.run(row.profile_id, row.muted_until)
          if (Number(deleted.changes) === 0) continue
          markExpiredActiveEvidenceStatement.run(row.profile_id, nowSql)
          const endKey = latestEvidence?.mute_history_id ?? `section:${row.profile_id}:${row.muted_until}`
          const notice = insertMuteEndNotice({
            profileId: row.profile_id,
            endKey,
            muteHistoryId: latestEvidence?.mute_history_id ?? null,
            kind: 'expired',
            mutedUntil: row.muted_until,
            endedAt: row.muted_until,
          })
          if (notice !== null) {
            created.push(notice)
            createdEndKeys.push(endKey)
          }
        }
      } catch (error) {
        rollbackAfterFailure(database, 'topicModeration.muteExpirySweep', failStopProcess)
        throw error
      }
      const commit = commitTransaction(database, 'topicModeration.muteExpirySweep', failStopProcess)
      if (commit.status === 'committed') return { status: 'swept' as const, notices: created }
      if (commit.status === 'unknown' && createdEndKeys.length > 0) unverifiedSweepEndKeys = createdEndKeys
      throw commit.error
    })
  }

  type MuteEndNoticeRow = {
    notice_id: string
    profile_id: string
    kind: TopicMuteEndNoticeKind
    muted_until: string | null
    ended_at: string
  }

  function listPendingMuteEndNotices(profileId: string): TopicMuteEndNotice[] {
    const rows = selectPendingNoticesStatement.all(profileId) as MuteEndNoticeRow[]
    return rows.map((row) => ({
      noticeId: row.notice_id,
      profileId: row.profile_id,
      kind: row.kind,
      mutedUntil: row.muted_until !== null ? dbDateToUtc(row.muted_until) : null,
      endedAt: dbDateToUtc(row.ended_at),
    }))
  }

  function supersedePendingMuteEndNotices(profileId: string): string[] {
    const pendingIds = listPendingMuteEndNotices(profileId).map((notice) => notice.noticeId)
    if (pendingIds.length > 0) {
      supersedePendingNoticesStatement.run(profileId)
    }
    return pendingIds
  }

  function acknowledgeMuteEndNotice(profileId: string, noticeId: string): boolean {
    const result = acknowledgeNoticeStatement.run(noticeId, profileId)
    return Number(result.changes) > 0
  }

  function getSectionMuteSnapshot(profileId: string): TopicSectionMuteSnapshot {
    const row = selectSectionMuteStatement.get(profileId) as TopicSectionMuteRow | undefined
    return toSectionMuteSnapshot(row, Date.now())
  }

  function isProfileMutedInTopicsSection(profileId: string): boolean {
    return getSectionMuteSnapshot(profileId).isMuted
  }

  // Batch lookup за mute indicator icon-а — ЕДНА заявка за целия batch
  // sender profile IDs (mirror на topicReadStateStore.getUnreadCountsByTopicIds
  // batch pattern), не N+1 query по sender. isMuted е derived at read time
  // (muted_until > now), никога persisted boolean — идентична семантика на
  // toSectionMuteSnapshot по-горе.
  function getActiveSectionMutedProfileIds(profileIds: readonly string[]): Set<string> {
    const uniqueProfileIds = [...new Set(profileIds.filter((id) => id.trim().length > 0))]
    const result = new Set<string>()
    if (uniqueProfileIds.length === 0) return result

    const placeholders = uniqueProfileIds.map(() => '?').join(',')
    const statement = database.prepare(`
      SELECT profile_id, muted_until FROM topic_section_mutes WHERE profile_id IN (${placeholders});
    `)
    const rows = statement.all(...uniqueProfileIds) as Array<{ profile_id: string; muted_until: string }>
    const now = Date.now()
    for (const row of rows) {
      if (new Date(dbDateToUtc(row.muted_until)).getTime() > now) {
        result.add(row.profile_id)
      }
    }
    return result
  }

  // LEFT JOIN topic_messages за LIVE deleted_at (не само snapshot-натия
  // original_message_deleted_at, взет В МОМЕНТА на mute-а) — ако постът
  // бъде изтрит СЛЕД като evidence реда вече съществува, COALESCE-ът тук
  // хваща тази по-късна промяна at READ time (established pattern в целия
  // файл — isMuted/isLocked никога не са persisted transitions). m.deleted_at
  // е NULL и след hard-purge (редът вече не съществува), в който случай
  // COALESCE пада обратно към snapshot-натата стойност от момента на mute-а.
  const selectMuteEvidenceForProfileStatement = database.prepare(`
    SELECT
      e.mute_history_id, e.mute_audit_log_id, e.profile_id, e.source_topic_id, e.source_message_id, e.source_kind,
      e.source_body_snapshot, e.source_attachment_storage_filename, e.source_attachment_width, e.source_attachment_height,
      e.source_attachment_is_evidence_copy,
      e.source_created_at, COALESCE(m.deleted_at, e.original_message_deleted_at) AS original_message_deleted_at,
      e.muted_by_account_id, e.muted_by_role,
      e.reason_text, e.reason_category, e.duration_ms, e.muted_until, e.status, e.unmuted_at, e.unmuted_by_account_id, e.created_at
    FROM topic_mute_evidence e
    LEFT JOIN topic_messages m ON m.message_id = e.source_message_id
    WHERE e.profile_id = ?
    ORDER BY e.created_at DESC
    LIMIT ?;
  `)

  type TopicMuteEvidenceRow = {
    mute_history_id: string
    mute_audit_log_id: string
    profile_id: string
    source_topic_id: string
    source_message_id: string | null
    source_kind: TopicMuteEvidenceSourceKind
    source_body_snapshot: string
    source_attachment_storage_filename: string | null
    source_attachment_width: number | null
    source_attachment_height: number | null
    source_attachment_is_evidence_copy: number
    source_created_at: string | null
    original_message_deleted_at: string | null
    muted_by_account_id: string | null
    muted_by_role: TopicModeratorRole
    reason_text: string | null
    reason_category: TopicMuteEvidenceReasonCategory | null
    duration_ms: number
    muted_until: string
    status: TopicMuteEvidenceStatus
    unmuted_at: string | null
    unmuted_by_account_id: string | null
    created_at: string
  }

  // status='active' в DB е computed at WRITE time (кога mute-ът е наложен),
  // НЕ auto-transition-ва към 'expired' при естествено изтичане (няма
  // background job) — presentation layer тук computed-ва ефективния status
  // at READ time (mirror на established isMuted/isLocked pattern в целия
  // файл: expiry сравнение при четене, никога persisted transition).
  // 'manually_unmuted' статус в DB е authoritative, НЕ се пренаписва.
  function toMuteEvidenceEntry(row: TopicMuteEvidenceRow, now: number): TopicMuteEvidenceEntry {
    const effectiveStatus: TopicMuteEvidenceStatus = row.status === 'active' && new Date(dbDateToUtc(row.muted_until)).getTime() <= now
      ? 'expired'
      : row.status
    return {
      muteHistoryId: row.mute_history_id,
      muteAuditLogId: row.mute_audit_log_id,
      profileId: row.profile_id,
      sourceTopicId: row.source_topic_id,
      sourceMessageId: row.source_message_id,
      sourceKind: row.source_kind,
      sourceBodySnapshot: row.source_body_snapshot,
      sourceAttachment: row.source_attachment_storage_filename !== null && row.source_attachment_width !== null && row.source_attachment_height !== null
        ? { storageFilename: row.source_attachment_storage_filename, width: row.source_attachment_width, height: row.source_attachment_height, isEvidenceCopy: row.source_attachment_is_evidence_copy === 1 }
        : null,
      sourceCreatedAt: row.source_created_at !== null ? dbDateToUtc(row.source_created_at) : null,
      originalMessageDeletedAt: row.original_message_deleted_at !== null ? dbDateToUtc(row.original_message_deleted_at) : null,
      mutedByAccountId: row.muted_by_account_id,
      mutedByRole: row.muted_by_role,
      reasonText: row.reason_text,
      reasonCategory: row.reason_category,
      durationMs: row.duration_ms,
      mutedUntil: dbDateToUtc(row.muted_until),
      status: effectiveStatus,
      unmutedAt: row.unmuted_at !== null ? dbDateToUtc(row.unmuted_at) : null,
      unmutedByAccountId: row.unmuted_by_account_id,
      createdAt: dbDateToUtc(row.created_at),
    }
  }

  function listMuteEvidenceForProfile(profileId: string, limit: number): TopicMuteEvidenceEntry[] {
    const normalizedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
    const rows = selectMuteEvidenceForProfileStatement.all(profileId, normalizedLimit) as TopicMuteEvidenceRow[]
    const now = Date.now()
    return rows.map((row) => toMuteEvidenceEntry(row, now))
  }

  // ─── Lafche retention — evidence attachment independence (production
  // hotfix, виж 20260818_005_add_topic_mute_evidence_attachment_copy.sql) ──

  function getActiveEvidenceAttachmentReferences(storageFilenames: readonly string[]): Map<string, string[]> {
    const result = new Map<string, string[]>()
    const uniqueFilenames = [...new Set(storageFilenames.filter((f) => f.trim().length > 0))]
    if (uniqueFilenames.length === 0) return result

    const placeholders = uniqueFilenames.map(() => '?').join(',')
    const rows = database.prepare(`
      SELECT mute_history_id, source_attachment_storage_filename FROM topic_mute_evidence
      WHERE source_attachment_is_evidence_copy = 0 AND source_attachment_storage_filename IN (${placeholders});
    `).all(...uniqueFilenames) as Array<{ mute_history_id: string; source_attachment_storage_filename: string }>

    for (const row of rows) {
      const existing = result.get(row.source_attachment_storage_filename) ?? []
      existing.push(row.mute_history_id)
      result.set(row.source_attachment_storage_filename, existing)
    }
    return result
  }

  const repointMuteEvidenceAttachmentStatement = database.prepare(`
    UPDATE topic_mute_evidence
    SET source_attachment_storage_filename = ?, source_attachment_is_evidence_copy = 1
    WHERE source_attachment_storage_filename = ? AND source_attachment_is_evidence_copy = 0;
  `)

  function repointMuteEvidenceAttachmentToEvidenceCopy(oldFilename: string, newFilename: string): number {
    const result = repointMuteEvidenceAttachmentStatement.run(newFilename, oldFilename)
    return result.changes as number
  }

  const selectEvidenceCopyExistsStatement = database.prepare(`
    SELECT 1 FROM topic_mute_evidence
    WHERE source_attachment_storage_filename = ? AND source_attachment_is_evidence_copy = 1
    LIMIT 1;
  `)

  /**
   * Authorization guard за protected evidence-copy download endpoint
   * (index.ts handleTopicMuteEvidenceAttachmentDownloadRequest) — филмът
   * трябва действително да е регистриран evidence copy (is_evidence_copy=1)
   * на поне един evidence ред, иначе 404. Предотвратява enumeration на
   * произволни файлове в protected evidence storage чрез познат UUID.webp.
   */
  function isRegisteredEvidenceAttachmentCopy(storageFilename: string): boolean {
    return selectEvidenceCopyExistsStatement.get(storageFilename) !== undefined
  }

  // ─── Delete (soft-delete + eager attachment cleanup) ────────────────────

  const selectAttachmentFilenamesForTopicStatement = database.prepare(`
    SELECT a.storage_filename
    FROM topic_message_attachments a
    INNER JOIN topic_messages m ON m.message_id = a.message_id
    WHERE m.topic_id = ?;
  `)

  function getAttachmentFilenamesForTopic(topicId: string): string[] {
    const rows = selectAttachmentFilenamesForTopicStatement.all(topicId) as Array<{ storage_filename: string }>
    return rows.map((row) => row.storage_filename)
  }

  const selectTopicStatusStatement = database.prepare(`
    SELECT status FROM topics WHERE topic_id = ? LIMIT 1;
  `)

  const updateTopicRemovedStatement = database.prepare(`
    UPDATE topics SET status = 'removed', removed_by_account_id = ?, removed_reason = ?, removed_at = CURRENT_TIMESTAMP
    WHERE topic_id = ?;
  `)

  const softDeleteTopicMessagesStatement = database.prepare(`
    UPDATE topic_messages SET deleted_at = CURRENT_TIMESTAMP WHERE topic_id = ? AND deleted_at IS NULL;
  `)

  // Attachment hard-delete при whole-topic delete (продуктово решение:
  // attachments НЕ се пазят 180 дни, за разлика от text съдържанието) —
  // filenames вече се събират чрез getAttachmentFilenamesForTopic по-горе,
  // ПРЕДИ да ги трием, за да можем да ги enqueue-нем за физически cleanup в
  // СЪЩАТА транзакция (виж deleteTopic по-долу).
  const deleteAttachmentsForTopicStatement = database.prepare(`
    DELETE FROM topic_message_attachments
    WHERE message_id IN (SELECT message_id FROM topic_messages WHERE topic_id = ?);
  `)

  // Mirror на topicMessageStore.enqueueAttachmentDeletion insert statement-а
  // (СЪЩАТА таблица, СЪЩАТА SQLite база — topic_message_attachment_deletions
  // няма FK към нищо, чисто operational queue) — вмъкнат тук directno, за да
  // може insertion-ът да е ЧАСТ от deleteTopic транзакцията по-долу
  // (canonical transaction owner, виж коментара там), не отделно извикване
  // от caller-a след COMMIT.
  const insertAttachmentDeletionStatement = database.prepare(`
    INSERT INTO topic_message_attachment_deletions (storage_filename) VALUES (?);
  `)

  // Soft-delete за topic/messages (текстовото съдържание се пази за 180-дневен
  // retention прозорец, виж purgeRemovedTopicsBefore) — темата остава четима
  // за audit/history цели, но всички read пътища (listActiveTopics/
  // handleTopicsRequest) вече третират status='removed' идентично на "не
  // съществува" (Етап 1-3 established convention).
  //
  // Attachments са ДРУГ lifecycle от text съдържанието (продуктово решение —
  // не се пазят 180 дни): topic_message_attachments редовете се HARD-DELETE-
  // ват веднага (не soft-delete), физическото cleanup queue insertion е
  // ЧАСТ от СЪЩАТА BEGIN IMMEDIATE транзакция като topics/topic_messages
  // update-ите — единствен canonical transaction owner тук в store-а, за да
  // няма прозорец между "DB reference изтрит" и "queue job insert-нат",
  // където process crash би оставил physical файл без cleanup job (виж
  // corrective pass брифа §4).
  function deleteTopic(input: {
    topicId: string
    actorAccountId: string
    actorRole: TopicModeratorRole
    reason: string
  }): { ok: true; deletedAttachmentFilenames: string[] } | { ok: false; code: 'not_found' | 'already_removed' } {
    const statusRow = selectTopicStatusStatement.get(input.topicId) as { status: string } | undefined
    if (statusRow === undefined) {
      return { ok: false, code: 'not_found' }
    }
    if (statusRow.status === 'removed') {
      return { ok: false, code: 'already_removed' }
    }

    let deletedAttachmentFilenames: string[] = []

    database.exec('BEGIN IMMEDIATE;')
    try {
      deletedAttachmentFilenames = getAttachmentFilenamesForTopic(input.topicId)
      for (const filename of deletedAttachmentFilenames) {
        insertAttachmentDeletionStatement.run(filename)
      }
      deleteAttachmentsForTopicStatement.run(input.topicId)
      updateTopicRemovedStatement.run(input.actorAccountId, input.reason, input.topicId)
      softDeleteTopicMessagesStatement.run(input.topicId)
      appendAudit({
        actorAccountId: input.actorAccountId,
        actorRole: input.actorRole,
        action: 'topic_delete',
        topicId: input.topicId,
        targetProfileId: null,
        reason: input.reason,
        expiresAt: null,
      })
      database.exec('COMMIT;')
    } catch (error) {
      database.exec('ROLLBACK;')
      throw error
    }

    return { ok: true, deletedAttachmentFilenames }
  }

  // ─── Reports ─────────────────────────────────────────────────────────────

  const selectRecentReportStatement = database.prepare(`
    SELECT 1 FROM topic_reports
    WHERE reporter_profile_id = ? AND topic_id = ? AND created_at > ?
    LIMIT 1;
  `)

  const insertReportStatement = database.prepare(`
    INSERT INTO topic_reports (report_id, topic_id, reporter_profile_id, reason)
    VALUES (?, ?, ?, ?);
  `)

  const selectReportByIdStatement = database.prepare(`
    SELECT report_id, topic_id, reporter_profile_id, reason, status, reviewed_by_account_id, reviewed_at, created_at
    FROM topic_reports WHERE report_id = ? LIMIT 1;
  `)

  function createReport(input: {
    topicId: string
    reporterProfileId: string
    reason: string
  }): CreateTopicReportResult {
    const cutoff = toSqliteDateTimeString(new Date(Date.now() - TOPIC_REPORT_DUPLICATE_WINDOW_MS))
    const existing = selectRecentReportStatement.get(input.reporterProfileId, input.topicId, cutoff)
    if (existing !== undefined) {
      return { ok: false, code: 'duplicate' }
    }

    const reportId = randomUUID()
    insertReportStatement.run(reportId, input.topicId, input.reporterProfileId, input.reason)
    const row = selectReportByIdStatement.get(reportId) as TopicReportRow
    return { ok: true, report: toReportSnapshot(row) }
  }

  const selectReportsByStatusStatement = database.prepare(`
    SELECT report_id, topic_id, reporter_profile_id, reason, status, reviewed_by_account_id, reviewed_at, created_at
    FROM topic_reports WHERE status = ? ORDER BY created_at DESC LIMIT ?;
  `)

  const selectAllReportsStatement = database.prepare(`
    SELECT report_id, topic_id, reporter_profile_id, reason, status, reviewed_by_account_id, reviewed_at, created_at
    FROM topic_reports ORDER BY created_at DESC LIMIT ?;
  `)

  function listReports(status: TopicReportStatus | null, limit: number): TopicReportSnapshot[] {
    const rows = (status === null
      ? selectAllReportsStatement.all(limit)
      : selectReportsByStatusStatement.all(status, limit)) as TopicReportRow[]
    return rows.map(toReportSnapshot)
  }

  const countPendingReportsStatement = database.prepare(`
    SELECT COUNT(*) as cnt FROM topic_reports WHERE status = 'pending';
  `)

  function countPendingReports(): number {
    const row = countPendingReportsStatement.get() as { cnt: number }
    return row.cnt
  }

  const updateReportStatusStatement = database.prepare(`
    UPDATE topic_reports SET status = ?, reviewed_by_account_id = ?, reviewed_at = CURRENT_TIMESTAMP WHERE report_id = ?;
  `)

  function reviewReport(input: {
    reportId: string
    status: 'reviewed' | 'dismissed'
    actorAccountId: string
  }): { ok: true; report: TopicReportSnapshot } | { ok: false; code: 'not_found' } {
    const existing = selectReportByIdStatement.get(input.reportId) as TopicReportRow | undefined
    if (existing === undefined) {
      return { ok: false, code: 'not_found' }
    }
    updateReportStatusStatement.run(input.status, input.actorAccountId, input.reportId)
    const row = selectReportByIdStatement.get(input.reportId) as TopicReportRow
    return { ok: true, report: toReportSnapshot(row) }
  }

  // ─── Audit log ───────────────────────────────────────────────────────────

  const selectAuditForTopicStatement = database.prepare(`
    SELECT log_id, actor_account_id, actor_role, action, topic_id, target_profile_id, reason, expires_at, created_at
    FROM topic_moderation_audit_log
    WHERE topic_id = ?
    ORDER BY created_at DESC
    LIMIT ?;
  `)

  function listAuditLogForTopic(topicId: string, limit: number): TopicModerationAuditEntry[] {
    const rows = selectAuditForTopicStatement.all(topicId, limit) as AuditRow[]
    return rows.map(toAuditEntry)
  }

  // ─── 180-day retention final purge ──────────────────────────────────────
  //
  // Bounded batch DELETE, mirror на lobbyChatStore.purgeOlderThanDays/
  // topicMessageStore.purgeDoneAttachmentDeletions established convention —
  // SELECT topic_id ... ORDER BY topic_id ASC LIMIT ? (без OFFSET), после
  // DELETE FROM topics WHERE topic_id IN (...). `topics.removed_at` е
  // authoritative retention anchor (НЕ created_at, НЕ message deleted_at —
  // виж корективния брифа §8/§10).
  //
  // Boundary policy (продуктово решение, corrective pass #2): "след като са
  // навършени 180 дни от removed_at, темата е eligible" → removed_at <=
  // cutoff (НЕ строго <). 179 дни: НЕ eligible. Точно 180 дни: eligible.
  // 181 дни: eligible.
  //
  // FK cascade inventory (проверено срещу миграциите, виж финалния отчет):
  //   topic_messages          → ON DELETE CASCADE от topics (изтрива root+replies)
  //   topic_message_likes     → ON DELETE CASCADE от topic_messages (двойна каскада)
  //   topic_mutes             → ON DELETE CASCADE от topics
  //   topic_reports           → ON DELETE CASCADE от topics
  //   topic_moderation_audit_log.topic_id → БЕЗ FK (умишлено, виж migration
  //     коментара: "audit логът трябва да преживее topic_delete действието
  //     самото" — това important за immediate delete, за да оцелее lock/
  //     mute/delete audit history до финалния purge). Тъй като FK липсва,
  //     redовете НЕ се трият автоматично при DELETE FROM topics — explicit
  //     DELETE FROM topic_moderation_audit_log WHERE topic_id = ? се прави
  //     ТУК, в СЪЩАТА транзакция, ПРЕДИ topics delete-а (продуктово решение
  //     #2: audit history също е с 180-дневен retention, не безсрочен).
  //   topic_message_attachments/topic_message_attachment_deletions — вече
  //     hard-deleted/enqueue-нати при самия immediate delete (deleteTopic),
  //     нищо не остава за тях тук; cleanup queue-то е operational
  //     инфраструктура и НЕ се трие от topic purge-а.
  const selectPurgeEligibleTopicIdsStatement = database.prepare(`
    SELECT topic_id FROM topics
    WHERE status = 'removed' AND removed_at IS NOT NULL AND removed_at <= ?
    ORDER BY topic_id ASC
    LIMIT ?;
  `)

  const deleteTopicsByIdStatementCache = new Map<number, ReturnType<typeof database.prepare>>()
  function getDeleteTopicsByIdsStatement(count: number): ReturnType<typeof database.prepare> {
    const cached = deleteTopicsByIdStatementCache.get(count)
    if (cached) return cached
    const placeholders = Array.from({ length: count }, () => '?').join(',')
    const statement = database.prepare(`DELETE FROM topics WHERE topic_id IN (${placeholders});`)
    deleteTopicsByIdStatementCache.set(count, statement)
    return statement
  }

  const deleteAuditLogByIdStatementCache = new Map<number, ReturnType<typeof database.prepare>>()
  function getDeleteAuditLogByTopicIdsStatement(count: number): ReturnType<typeof database.prepare> {
    const cached = deleteAuditLogByIdStatementCache.get(count)
    if (cached) return cached
    const placeholders = Array.from({ length: count }, () => '?').join(',')
    const statement = database.prepare(`DELETE FROM topic_moderation_audit_log WHERE topic_id IN (${placeholders});`)
    deleteAuditLogByIdStatementCache.set(count, statement)
    return statement
  }

  /**
   * Purge-ва removed topics, чийто `removed_at` е >= 180 дни в миналото
   * (cutoff се подава от caller-а — index.ts computed-ва точния UTC cutoff;
   * removed_at <= cutoff, виж boundary policy по-горе), заедно с topic-
   * specific moderation audit history-то им. Всеки batch (SELECT eligible
   * ids → DELETE audit log редове за тези ids → DELETE topics редове) е
   * ЕДНА BEGIN IMMEDIATE/COMMIT транзакция — atomic по batch, никога
   * "topics изтрити, audit останал" или обратното при crash/грешка
   * (ROLLBACK при exception, нищо от batch-а не се прилага частично).
   * Bounded batch (без OFFSET) — safe за повторни/cross-instance извиквания:
   * ако няма eligible редове, no-op; ако два instance-а покрият частично
   * застъпващ се batch, SQLite row-level DELETE semantics не corrupt-ва
   * нищо (втория instance просто ще завари вече изтрити topic_id-та,
   * DELETE...WHERE IN на несъществуващ id е no-op).
   */
  function purgeRemovedTopicsBefore(cutoff: Date, batchSize: number): number {
    const cutoffStr = toSqliteDateTimeString(cutoff)
    let totalDeleted = 0
    for (;;) {
      const rows = selectPurgeEligibleTopicIdsStatement.all(cutoffStr, batchSize) as Array<{ topic_id: string }>
      if (rows.length === 0) break
      const ids = rows.map((row) => row.topic_id)
      database.exec('BEGIN IMMEDIATE;')
      try {
        getDeleteAuditLogByTopicIdsStatement(ids.length).run(...ids)
        getDeleteTopicsByIdsStatement(ids.length).run(...ids)
        database.exec('COMMIT;')
      } catch (error) {
        database.exec('ROLLBACK;')
        throw error
      }
      totalDeleted += ids.length
      if (rows.length < batchSize) break
    }
    return totalDeleted
  }

  function close(): void {
    database.close()
  }

  return {
    lockTopic,
    unlockTopic,
    getTopicLockSnapshot,
    muteProfileInTopic,
    unmuteProfileInTopic,
    getMuteSnapshot,
    isProfileMutedInTopic,
    muteProfileInTopics,
    muteProfileInTopicsIfNotMuted,
    unmuteProfileInTopics,
    sweepExpiredSectionMutes,
    sweepExpiredSectionMutesBounded,
    listPendingMuteEndNotices,
    supersedePendingMuteEndNotices,
    acknowledgeMuteEndNotice,
    getSectionMuteSnapshot,
    isProfileMutedInTopicsSection,
    getActiveSectionMutedProfileIds,
    listMuteEvidenceForProfile,
    getActiveEvidenceAttachmentReferences,
    repointMuteEvidenceAttachmentToEvidenceCopy,
    isRegisteredEvidenceAttachmentCopy,
    getAttachmentFilenamesForTopic,
    deleteTopic,
    createReport,
    listReports,
    countPendingReports,
    reviewReport,
    listAuditLogForTopic,
    purgeRemovedTopicsBefore,
    close,
  }
}

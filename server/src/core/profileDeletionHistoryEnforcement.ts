// Етап 9Д.8 — надеждно отнемане на достъпа на профили, които регистърът доказва
// като изтрити (profileDeletionHistoryGuard.blockedProfileIds).
//
// Проблемът (потвърден): профилът се добавяше в множеството на блокираните ПРЕДИ
// authStore.revokeAllSessionsForProfile. Ако отнемането на сесиите се провалеше
// (SQLite BUSY/IOERR…), профилът оставаше „блокиран“ само за НОВ вход, а старите
// сесии продължаваха да минават през getSession() (HTTP и нови WebSocket връзки),
// и нов опит нямаше — профилът вече беше в множеството.
//
// Решение (без миграции, без PRAGMA):
//  1. Блокът е в паметта и важи ВЕДНАГА за всяка сесия (authStore.getSession
//     го проверява) — независимо дали записът в базата е успял.
//  2. Отнемането на сесиите е идемпотентна автоматична задача: профилът остава
//     в `pending`, докато UPDATE-ът не успее; всеки цикъл опитва пак.
//  3. Блокът не се сваля при неясна оценка (нечетим регистър / грешка при оценката)
//     — само при пълноценна оценка, която вече не съдържа профила.
//  4. Недопустима SQLite грешка (повреда, не-SQLite) се хвърля нагоре — както
//     досега (fail-closed: процесът спира, рестартът повтаря оценката).

import type { ProfileDeletionHistoryAssessment } from './profileDeletionHistoryGuard.js'

export type ProfileDeletionHistoryEnforcer = {
  /** true → всички сесии/нови връзки на профила се отказват (в паметта, веднага). */
  isBlocked: (profileId: string) => boolean
  /** Прилага оценка: блокира, затваря връзките, отнема сесиите (с повторение). */
  apply: (assessment: ProfileDeletionHistoryAssessment) => void
  /** Профили, чиито сесии още не са потвърдено отнети в базата. */
  pendingRevocations: () => string[]
}

export type ProfileDeletionHistoryEnforcerDeps = {
  /** authStore.revokeAllSessionsForProfile — идемпотентен UPDATE (autocommit). */
  revokeSessions: (profileId: string) => unknown
  /** Затваря живите WS връзки на профила (само памет). */
  closeConnections: (profileId: string) => void
  /** true → допустима SQLite грешка (записана): задачата се повтаря в следващия цикъл. */
  tolerateRevokeError: (error: unknown) => boolean
  /** Успешно отнемане след предходен неуспех (затваря серията в диагностиката). */
  onRevokeSucceeded?: () => void
}

/** Оценката не е пълноценна: блокираните ID-та не са изчислени, а подразбрани празни. */
export function isAssessmentAuthoritativeForBlockedProfiles(assessment: ProfileDeletionHistoryAssessment): boolean {
  return !assessment.reasons.some((reason) => reason === 'ledger_unreadable' || reason.startsWith('assess_failed:'))
}

export function createProfileDeletionHistoryEnforcer(deps: ProfileDeletionHistoryEnforcerDeps): ProfileDeletionHistoryEnforcer {
  const blocked = new Set<string>()
  const pending = new Set<string>()

  function apply(assessment: ProfileDeletionHistoryAssessment): void {
    for (const profileId of assessment.blockedProfileIds) {
      if (blocked.has(profileId)) continue
      // Първо блокът (в паметта, не може да се провали), после всичко останало.
      blocked.add(profileId)
      pending.add(profileId)
      try { deps.closeConnections(profileId) } catch { /* няма връзки / регистър още не е създаден */ }
    }
    if (isAssessmentAuthoritativeForBlockedProfiles(assessment)) {
      for (const profileId of [...blocked]) {
        if (assessment.blockedProfileIds.includes(profileId)) continue
        blocked.delete(profileId)
        pending.delete(profileId)
      }
    }
    for (const profileId of [...pending]) {
      try {
        deps.revokeSessions(profileId)
        pending.delete(profileId)
        deps.onRevokeSucceeded?.()
      } catch (error) {
        if (!deps.tolerateRevokeError(error)) throw error
        // Блокът остава; следващият цикъл опитва пак. Спираме тук, за да не
        // повтаряме същата чакаща операция за всеки профил в един цикъл.
        break
      }
    }
  }

  return {
    isBlocked: (profileId) => blocked.has(profileId),
    apply,
    pendingRevocations: () => [...pending],
  }
}

// ─── Етап 9Д.8 (допълнение): fail-closed студен старт ──────────────────────────
// Блокираните профили са само в паметта и се изчисляват от първата оценка. Ако тя
// е ненадеждна (assess_failed / ledger_unreadable), множеството е празно по
// подразбиране и профил, доказан като изтрит, би получил достъп. Затова сървърът
// не слуша, докато няма първа НАДЕЖДНА оценка. „Надеждна“ ≠ „чиста“: оценка с
// установени блокирани профили (verified=false, restoreHold, unreconciled_*) е
// надеждна — блокът се прилага и стартът продължава без забавяне.

export const PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS = 20_000
export const PROFILE_DELETION_HISTORY_STARTUP_BACKOFF_MS: readonly number[] = [100, 200, 400, 800, 1600, 2000]

export class ProfileDeletionHistoryStartupError extends Error {
  readonly code = 'profile_deletion_history_unreliable'
  readonly lastReasons: string[]
  constructor(message: string, lastReasons: string[]) {
    super(`profile_deletion_history_unreliable: ${message}`)
    this.name = 'ProfileDeletionHistoryStartupError'
    this.lastReasons = lastReasons
  }
}

export async function awaitReliableProfileDeletionHistoryAssessment(options: {
  /** Пълна оценка + прилагане (refreshProfileDeletionHistory). Не хвърля за ненадеждна оценка. */
  assess: () => ProfileDeletionHistoryAssessment
  /** Преди всеки повторен опит (напр. повторно обвързване на регистъра). */
  beforeRetry?: () => void
  onRetry?: (info: { attempt: number; elapsedMs: number; waitMs: number; reasons: string[] }) => void
  waitMs?: number
  backoffMs?: readonly number[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): Promise<ProfileDeletionHistoryAssessment> {
  const waitMs = options.waitMs ?? PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS
  const backoff = options.backoffMs ?? PROFILE_DELETION_HISTORY_STARTUP_BACKOFF_MS
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const startedAt = now()
  let attempt = 0
  for (;;) {
    const assessment = options.assess()
    if (isAssessmentAuthoritativeForBlockedProfiles(assessment)) return assessment
    const elapsedMs = now() - startedAt
    if (elapsedMs >= waitMs) {
      throw new ProfileDeletionHistoryStartupError(
        `първата надеждна оценка не е получена за ${waitMs} ms (последна причина: ${assessment.reasons.slice(0, 5).join(', ')})`,
        assessment.reasons,
      )
    }
    const delay = Math.min(backoff[Math.min(attempt, backoff.length - 1)] ?? 2000, waitMs - elapsedMs)
    attempt += 1
    options.onRetry?.({ attempt, elapsedMs, waitMs: delay, reasons: assessment.reasons })
    await sleep(delay)
    options.beforeRetry?.()
  }
}

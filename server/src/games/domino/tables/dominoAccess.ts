// Обща server-authoritative проверка за достъп до „Домино“ (Етап 5А) — ЕДИНСТВЕНИЯТ източник на истина за „може ли този профил да ползва Домино“.
//
// Следващите подетапи (5В–5Е) ТРЯБВА да я викат при създаване на маса, присъединяване, игрови действия, повторно свързване и възстановяване — никога inline сравнения на роли.
// Ролята се чете от авторитетната сесия (authStore.getSession — валидна, неотменена сесия на активен акаунт), никога от клиентски payload.
//
// Само затворен режим (раздел 1 и 38.1): флагът DOMINO_TEST_ENABLED + роли admin, subadmin, pika_team, marketing, top_chat_admin. Публичен достъп няма и не се предвижда
// преди Етапи 11–12 (публично активиране от админ — отделно нареждане); затова тук НЯМА настройка „достъпна за всички“.

import { isDominoTestFeatureEnabled } from './dominoFeatureFlag.js'

export const DOMINO_ALLOWED_ROLES = ['admin', 'subadmin', 'pika_team', 'marketing', 'top_chat_admin'] as const

export type DominoAllowedRole = (typeof DOMINO_ALLOWED_ROLES)[number]

export type DominoAccessDenialReason = 'feature_disabled' | 'unauthenticated' | 'forbidden_role'

export type DominoAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: DominoAccessDenialReason }

/** Минималната форма на авторитетна сесия, нужна за решението (същата като на Свара). */
export type DominoAccessSession = {
  account: { role: string }
  profile: { profileId: string | null }
} | null

export function isDominoAllowedRole(role: unknown): role is DominoAllowedRole {
  return typeof role === 'string' && (DOMINO_ALLOWED_ROLES as readonly string[]).includes(role)
}

/** Грешка при четене на флага → изключен (fail-closed). */
function readFeatureFlag(isFeatureEnabled: () => boolean): boolean {
  try {
    return isFeatureEnabled() === true
  } catch {
    return false
  }
}

export function evaluateDominoAccess(
  session: DominoAccessSession,
  isFeatureEnabled: () => boolean = isDominoTestFeatureEnabled,
): DominoAccessDecision {
  // Флагът е първи: при OFF отказът е еднакъв за всички, без значение от ролята или дали има сесия.
  if (!readFeatureFlag(isFeatureEnabled)) return { allowed: false, reason: 'feature_disabled' }
  if (session === null || session.profile.profileId === null) return { allowed: false, reason: 'unauthenticated' }
  if (isDominoAllowedRole(session.account.role)) return { allowed: true }
  return { allowed: false, reason: 'forbidden_role' }
}

export function canSessionAccessDomino(session: DominoAccessSession): boolean {
  return evaluateDominoAccess(session).allowed
}

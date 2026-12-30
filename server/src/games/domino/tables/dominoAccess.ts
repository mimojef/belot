// Обща server-authoritative проверка за достъп до „Домино“ (Етап 5А) — ЕДИНСТВЕНИЯТ източник на истина за „може ли този профил да ползва Домино“.
//
// Следващите подетапи (5В–5Е) ТРЯБВА да я викат при създаване на маса, присъединяване, игрови действия, повторно свързване и възстановяване — никога inline сравнения на роли.
// Ролята се чете от авторитетната сесия (authStore.getSession — валидна, неотменена сесия на активен акаунт), никога от клиентски payload.
//
// Два режима (след флага DOMINO_TEST_ENABLED), по образеца на games/svara/svaraAccess.ts:
//   • затворен (по подразбиране) — само роли admin, subadmin, pika_team, marketing, top_chat_admin (раздел 1 и 38.1);
//   • публичен — всички регистрирани профили: админ настройката „Домино — Достъпно за всички“ (admin_settings.domino_public_access_enabled; Етап 9А, раздел 53). index.ts я подава през
//     setDominoPublicAccessProvider (кеш в паметта, обновява се при запис) — важи веднага, без deploy/рестарт. Настройката е ИЗКЛЮЧЕНА по подразбиране; самото включване (публичното активиране) е отделно решение
//     на собственика (Етапи 11–12) и НЕ активира платени мачове: преградата DOMINO_PAID_MATCHES_AVAILABLE остава затворена, докато не бъде отворена отделно.
// Флагът е винаги ПЪРВИ: при OFF отказът е еднакъв за всички (включително в публичен режим).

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

let publicAccessProvider: () => boolean = () => false

/** Подава текущата стойност на „Домино — Достъпно за всички“ (по подразбиране — изключено). */
export function setDominoPublicAccessProvider(provider: () => boolean): void {
  publicAccessProvider = provider
}

/** Грешка при четене → затворен режим (fail-closed). */
export function isDominoPublicAccessEnabled(): boolean {
  try { return publicAccessProvider() === true } catch { return false }
}

/** Грешка при четене на флага → изключен (fail-closed). */
function readFeatureFlag(isFeatureEnabled: () => boolean): boolean {
  try {
    return isFeatureEnabled() === true
  } catch {
    return false
  }
}

/**
 * „Домино е достъпно за всички регистрирани профили“ = флагът DOMINO_TEST_ENABLED И настройката „Достъпно за всички“ (флагът е първи, както в evaluateDominoAccess).
 * Единственият сигнал, който се показва и на ГОСТИ (GET /api/settings/public → dominoOpenToAll) — само за банера в „Игри“ и прозореца „нужен е профил“;
 * не дава никакъв достъп (играта, масите и съобщенията си проверяват сесията и ролята както преди). Грешка при четене → false (fail-closed).
 */
export function isDominoOpenToAllRegistered(
  isFeatureEnabled: () => boolean = isDominoTestFeatureEnabled,
  isPublicAccess: () => boolean = isDominoPublicAccessEnabled,
): boolean {
  return readFeatureFlag(isFeatureEnabled) && readFeatureFlag(isPublicAccess)
}

export function evaluateDominoAccess(
  session: DominoAccessSession,
  isFeatureEnabled: () => boolean = isDominoTestFeatureEnabled,
  isPublicAccess: () => boolean = isDominoPublicAccessEnabled,
): DominoAccessDecision {
  // Флагът е първи: при OFF отказът е еднакъв за всички, без значение от ролята или дали има сесия.
  if (!readFeatureFlag(isFeatureEnabled)) return { allowed: false, reason: 'feature_disabled' }
  if (session === null || session.profile.profileId === null) return { allowed: false, reason: 'unauthenticated' }
  if (isDominoAllowedRole(session.account.role) || readFeatureFlag(isPublicAccess)) return { allowed: true }
  return { allowed: false, reason: 'forbidden_role' }
}

export function canSessionAccessDomino(session: DominoAccessSession): boolean {
  return evaluateDominoAccess(session).allowed
}

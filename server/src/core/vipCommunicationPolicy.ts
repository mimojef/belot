// „VIP ограничения за общуване“ — чиста политика (без I/O, без глобално състояние).
//
// Администраторът може да ИЗКЛЮЧИ ограниченията: тогава всички РЕГИСТРИРАНИ
// профили без VIP пишат в Лафче и Теми (публикация и отговор), говорят в
// гласови маси и сами създават гласови маси (лимитът на слотовете/LiveKit е
// непроменен). Не се променя нищо друго: VIP статусът на профилите,
// „Гледай“, създаването на нова тема (остава VIP),
// наказанията/мутовете/бановете,
// гостите, модерацията и защитите от спам.
//
// Две стойности в admin_settings (key/value, без миграция):
//   vip_communication_restrictions_enabled — само точно '0' ИЗКЛЮЧВА
//     ограниченията; липсваща или всяка друга стойност = ВКЛЮЧЕНИ (fail-closed);
//   vip_communication_restore_at — незадължителна дата на автоматично
//     възстановяване (UTC ISO). Празна/липсваща = изключени до ръчно включване.
//     Налична, но невалидна (или извън 365 дни напред) = ВКЛЮЧЕНИ (fail-closed).
//
// Ефективното състояние се ИЗЧИСЛЯВА при всяко четене спрямо часовника
// (както срокът на мют/заключване) — рестартът не го променя и автоматичното
// възстановяване не изисква таймер, deploy или запис.

export const VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY = 'vip_communication_restrictions_enabled'
export const VIP_COMMUNICATION_RESTORE_AT_KEY = 'vip_communication_restore_at'
export const VIP_COMMUNICATION_RESTORE_MAX_DAYS = 365

const DAY_MS = 86_400_000
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export type VipCommunicationPolicy = {
  /** true = ограниченията действат (състоянието по подразбиране). */
  restrictionsEnabled: boolean
  /** true = общуването е отворено за регистрирани без VIP (винаги !restrictionsEnabled). */
  open: boolean
  /** Само при open: UTC ISO на автоматичното възстановяване; null = до ръчно включване. */
  restoreAt: string | null
}

const RESTRICTIONS_ON: VipCommunicationPolicy = Object.freeze({ restrictionsEnabled: true, open: false, restoreAt: null })

/** Строг разбор на UTC ISO ("…Z"); null при всичко друго. */
export function parseVipCommunicationRestoreAtMs(raw: string): number | null {
  if (!ISO_UTC_PATTERN.test(raw)) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

export function resolveVipCommunicationPolicy(input: {
  enabledRaw: string | undefined
  restoreAtRaw: string | undefined
  nowMs: number
}): VipCommunicationPolicy {
  // Само точно '0' изключва ограниченията; всичко друго е „включени“.
  if (input.enabledRaw !== '0') return RESTRICTIONS_ON
  const restoreAtRaw = input.restoreAtRaw ?? ''
  if (restoreAtRaw === '') return { restrictionsEnabled: false, open: true, restoreAt: null }
  const restoreAtMs = parseVipCommunicationRestoreAtMs(restoreAtRaw)
  // Невалидна дата, или по-далеч от максималния срок (ръчна редакция) → fail-closed.
  if (restoreAtMs === null || restoreAtMs - input.nowMs > VIP_COMMUNICATION_RESTORE_MAX_DAYS * DAY_MS) return RESTRICTIONS_ON
  if (input.nowMs >= restoreAtMs) return RESTRICTIONS_ON
  return { restrictionsEnabled: false, open: true, restoreAt: new Date(restoreAtMs).toISOString() }
}

export type VipCommunicationRestoreAtValidation =
  | { ok: true; restoreAt: string }
  | { ok: false; message: string }

/** Валидация на задаваната от администратора дата: UTC ISO, в бъдещето, най-много 365 дни напред. */
export function validateVipCommunicationRestoreAt(value: unknown, nowMs: number): VipCommunicationRestoreAtValidation {
  if (typeof value !== 'string') return { ok: false, message: 'Датата за автоматично възстановяване е невалидна.' }
  const ms = parseVipCommunicationRestoreAtMs(value)
  if (ms === null) return { ok: false, message: 'Датата за автоматично възстановяване е невалидна.' }
  if (ms <= nowMs) return { ok: false, message: 'Датата за автоматично възстановяване трябва да е в бъдещето.' }
  if (ms - nowMs > VIP_COMMUNICATION_RESTORE_MAX_DAYS * DAY_MS) {
    return { ok: false, message: `Датата за автоматично възстановяване може да е най-много ${VIP_COMMUNICATION_RESTORE_MAX_DAYS} дни напред.` }
  }
  return { ok: true, restoreAt: new Date(ms).toISOString() }
}

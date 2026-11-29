// Време за изчакване на играчи в частните маси (Етап 3Б на общата система за
// маси) — общите стойности за Свара и Човече. Същите като в Белот
// (PrivateRoomWaitMinutes / parsePrivateRoomWaitMinutes в parseClientMessage.ts),
// който остава със своя код без промяна.
//
// Срокът тече от създаването на масата (не от последното сядане), проверява се
// и се прилага само от сървъра. Отпада единствено при реален старт на мача.
// Само ИЗРИЧНО подаден срок се прилага (решение на собственика: сегашните
// клиенти не го изпращат и не бива да губят масите си без избор и обяснение).

export const TABLE_WAIT_MINUTES = [5, 10, 15, 30] as const
export type TableWaitMinutes = (typeof TABLE_WAIT_MINUTES)[number]
/**
 * Предварително избраната стойност в бъдещата обща форма „Нова маса“ — тя ще я
 * изпраща ИЗРИЧНО. Сървърът НЕ я прилага сам: заявка без waitMinutes (сегашните
 * клиенти на Свара и Човече) създава маса без срок — досегашното поведение.
 */
export const DEFAULT_TABLE_WAIT_MINUTES: TableWaitMinutes = 15

export function isTableWaitMinutes(value: unknown): value is TableWaitMinutes {
  return typeof value === 'number' && (TABLE_WAIT_MINUTES as readonly number[]).includes(value)
}

/**
 * Липсващо поле → { ok: true } без минути (без срок — сегашните клиенти);
 * разрешена стойност → { ok: true, minutes }; всяка друга изрично подадена
 * стойност → null (цялата заявка се отказва, без тихо коригиране).
 */
export function parseTableWaitMinutes(value: unknown): { ok: true; minutes?: TableWaitMinutes } | null {
  if (value === undefined) return { ok: true }
  return isTableWaitMinutes(value) ? { ok: true, minutes: value } : null
}

export function tableWaitMs(minutes: TableWaitMinutes): number {
  return minutes * 60_000
}

// Време за действие на играч, когато е негов ред (Етап 3В на общата система за
// маси) — общите стойности за Свара и Човече. Общ е само изборът и проверката
// на стойността; всяка игра сама решава към кой свой таймер я прилага:
//   Свара  — срокът 'turn' (действие в залагането), нищо друго;
//   Човече — срокът за избор на ход (awaiting_move_selection); зарът остава 5 s.
//
// Изборът е от създаването на масата, пази се в записа на мача и не се сменя
// до края му. Срокът се смята и прилага само от сървъра.

export const TABLE_TURN_SECONDS = [15, 20, 30] as const
export type TableTurnSeconds = (typeof TABLE_TURN_SECONDS)[number]
/**
 * Досегашното време (и стойността по подразбиране в бъдещата форма „Нова
 * маса“). За разлика от срока за изчакване, тук липсата на поле НЕ значи „без
 * срок“: заявка без turnSeconds (сегашните клиенти) получава точно 15 s.
 */
export const DEFAULT_TABLE_TURN_SECONDS: TableTurnSeconds = 15

export function isTableTurnSeconds(value: unknown): value is TableTurnSeconds {
  return typeof value === 'number' && (TABLE_TURN_SECONDS as readonly number[]).includes(value)
}

/**
 * Липсващо поле → { ok: true } без стойност (сървърът прилага 15 s — сегашните
 * клиенти); разрешена стойност → { ok: true, seconds }; всяка друга изрично
 * подадена стойност → null (цялата заявка се отказва, без тихо коригиране).
 */
export function parseTableTurnSeconds(value: unknown): { ok: true; seconds?: TableTurnSeconds } | null {
  if (value === undefined) return { ok: true }
  return isTableTurnSeconds(value) ? { ok: true, seconds: value } : null
}

/**
 * За записи: липсва (стар мач/маса по подразбиране) → 15; повредена стойност →
 * също 15 — досегашното правило, без да блокира мача.
 */
export function tableTurnSecondsOrDefault(value: unknown): TableTurnSeconds {
  return isTableTurnSeconds(value) ? value : DEFAULT_TABLE_TURN_SECONDS
}

export function tableTurnMs(seconds: TableTurnSeconds): number {
  return seconds * 1_000
}

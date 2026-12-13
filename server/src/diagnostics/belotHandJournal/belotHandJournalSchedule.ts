// Разписание на тежката поддръжка на belot hand журнала.
//
// Тежката работа (архивиране на ден ≈ 130k реда, изтриване на архивираните
// редове, incremental_vacuum) върви само в нощния прозорец 03:00–06:00
// българско време (Europe/Sofia, с лятно/зимно часово време) и никога по време
// на почасовия backup (системният таймер стартира в минута :41; пълният backup
// приключва до ≈:46, затова пазим :40–:46). Извън прозореца поддръжката е
// „лека“ (виж runBelotHandJournalMaintenance.ts) — без архивиране.
//
// Минутата на backup-а е еднаква във всяка часова зона с цял час отместване
// (UTC и Europe/Sofia), затова се мери по UTC.

export const MAINTENANCE_NIGHT_START_HOUR = 3
export const MAINTENANCE_NIGHT_END_HOUR = 6
export const MAINTENANCE_TIME_ZONE = 'Europe/Sofia'

// Backup: минути [40, 47) от всеки час.
export const BACKUP_WINDOW_START_MINUTE = 40
export const BACKUP_WINDOW_END_MINUTE = 47

// Почасови слотове на планираната поддръжка: минута :05 (не съвпада със
// backup-а и с другите периодични job-ове — виж server/src/index.ts).
export const MAINTENANCE_SLOT_OFFSET_MS = 5 * 60 * 1000

export type BelotHandJournalMaintenanceMode = 'full' | 'light'

const hourFormatters = new Map<string, Intl.DateTimeFormat>()

function localHour(nowMs: number, timeZone: string): number {
  let formatter = hourFormatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' })
    hourFormatters.set(timeZone, formatter)
  }
  const part = formatter.formatToParts(new Date(nowMs)).find((item) => item.type === 'hour')
  const hour = part === undefined ? NaN : Number(part.value)
  return Number.isFinite(hour) ? hour % 24 : NaN
}

/** true в [startHour, endHour) местно време (по подразбиране 03:00–06:00 в България). */
export function isInMaintenanceNightWindow(
  nowMs: number,
  startHour: number = MAINTENANCE_NIGHT_START_HOUR,
  endHour: number = MAINTENANCE_NIGHT_END_HOUR,
  timeZone: string = MAINTENANCE_TIME_ZONE,
): boolean {
  const hour = localHour(nowMs, timeZone)
  // Невалидна зона/формат -> НЕ е нощ (тежката работа се отлага, а не се върши в пика).
  return Number.isFinite(hour) && hour >= startHour && hour < endHour
}

/** true в минутите :40–:46 от часа (почасовият backup). */
export function isInBackupWindow(nowMs: number): boolean {
  const minute = new Date(nowMs).getUTCMinutes()
  return minute >= BACKUP_WINDOW_START_MINUTE && minute < BACKUP_WINDOW_END_MINUTE
}

/** Режим на планирана поддръжка в дадения момент: пълна само нощем и извън backup-а. */
export function resolveScheduledMaintenanceMode(nowMs: number): BelotHandJournalMaintenanceMode {
  return isInMaintenanceNightWindow(nowMs) && !isInBackupWindow(nowMs) ? 'full' : 'light'
}

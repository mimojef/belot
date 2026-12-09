import type { ServerRoom } from '../core/serverTypes.js'
import { SERVER_SEAT_ORDER } from '../core/serverTypes.js'

/**
 * Етап 9Д.4Б — чисти помощни функции за строгия запис на стаите при Белот
 * (използват се от index.ts; тестват се в checkBelotRoomWriteGuard.ts).
 */

export type RoomVerifyOutcome = 'written' | 'absent' | 'unknown'

export type StoredRoomRow = {
  stateVersion: number
  snapshotJson: string
  /** Етап 9Д.4В: 'finished' = траен маркер за финала на мача. */
  roomStatus?: string
}

/**
 * Записан ли е ТОЧНО този кандидат според трайния ред.
 *  - финал на мача (преход към status=finished) — условно изтриване: липсващ
 *    ред е НЕЯСНО, не „записан“; виж по-долу;
 *  - липсващ ред → `absent` (UPSERT-ът би го създал);
 *  - същата state_version и същият JSON → `written`;
 *  - по-стара state_version → `absent`;
 *  - кандидат със СЪЩАТА версия като предишното състояние (глас, изход в
 *    края) и ред, различен от кандидата → `absent` (стаята е замразена за
 *    други записи, значи редът не е бил презаписан след опита);
 *  - иначе (по-нова версия в базата, противоречиво съдържание) → `unknown`.
 */
export function classifyStoredRoomRow(
  row: StoredRoomRow | null,
  candidate: ServerRoom,
  candidateJson: string,
  previous: ServerRoom,
): RoomVerifyOutcome {
  const candidateVersion = candidate.game.stateVersion
  // Финал на мача (преход към status=finished) се записва като условно
  // ИЗТРИВАНЕ на реда. Липсващ ред НЕ е доказателство за траен финал (редът
  // може да е липсвал и преди това) → неясно (замразяване, без payout и
  // onApplied). Ред, който още носи предишното състояние → изтриването не е
  // станало (сигурно незаписан). Всичко друго → неясно.
  if (candidate.status === 'finished' && previous.status !== 'finished') {
    // Етап 9Д.4В: финалът е траен маркер (ред с room_status='finished' и
    // ТОЧНО кандидата) — единственото доказателство за записан финал.
    if (row !== null && row.roomStatus === 'finished' && row.stateVersion === candidateVersion && row.snapshotJson === candidateJson) return 'written'
    if (row === null) return 'unknown'
    return row.roomStatus !== 'finished' && row.stateVersion === previous.game.stateVersion ? 'absent' : 'unknown'
  }
  // Действие в вече приключил мач (глас, изход): финалът е доказан по-рано,
  // редът вече е изтрит — няма какво да се запише.
  if (candidate.status === 'finished') {
    if (row === null) return 'written'
    return row.stateVersion <= candidateVersion ? 'absent' : 'unknown'
  }
  if (row === null) return 'absent'
  if (row.stateVersion === candidateVersion && row.snapshotJson === candidateJson) return 'written'
  if (row.stateVersion < candidateVersion) return 'absent'
  if (row.stateVersion === candidateVersion && candidateVersion === previous.game.stateVersion) return 'absent'
  return 'unknown'
}

/**
 * Потвърден кандидат при вече променена в RAM стая (само докато е замразена:
 * присъствие, аватар, турнирни банери — те не пишат в базата). Тристранно
 * сливане: каквото кандидатът е променил спрямо предишното — от кандидата;
 * останалото — от текущата RAM стая. Игровото състояние (`game`) винаги е на
 * кандидата, когато кандидатът го е променил. Без промяна в RAM → самият
 * кандидат (същата референция).
 */
export function mergeConfirmedRoomCandidate(candidate: ServerRoom, previous: ServerRoom, current: ServerRoom): ServerRoom {
  if (current === previous) return candidate
  const merged: Record<string, unknown> = { ...current }
  const candidateRecord = candidate as unknown as Record<string, unknown>
  const previousRecord = previous as unknown as Record<string, unknown>
  for (const key of new Set([...Object.keys(candidateRecord), ...Object.keys(previousRecord)])) {
    if (key === 'seats') continue
    if (candidateRecord[key] !== previousRecord[key]) merged[key] = candidateRecord[key]
  }
  const seats = { ...current.seats }
  for (const seat of SERVER_SEAT_ORDER) {
    const candidateSeat = candidate.seats[seat]
    const previousSeat = previous.seats[seat]
    const currentSeat = current.seats[seat]
    if (candidateSeat === previousSeat) continue
    const cp = candidateSeat.participant
    const pp = previousSeat.participant
    const rp = currentSeat.participant
    if (currentSeat === previousSeat || cp?.kind !== 'human' || pp?.kind !== 'human' || rp?.kind !== 'human'
      || cp.playerId !== pp.playerId || rp.playerId !== pp.playerId) {
      seats[seat] = candidateSeat
      continue
    }
    const participant: Record<string, unknown> = { ...rp }
    const cpRecord = cp as unknown as Record<string, unknown>
    const ppRecord = pp as unknown as Record<string, unknown>
    for (const key of new Set([...Object.keys(cpRecord), ...Object.keys(ppRecord)])) {
      if (cpRecord[key] !== ppRecord[key]) participant[key] = cpRecord[key]
    }
    seats[seat] = { ...currentSeat, participant: participant as unknown as typeof rp }
  }
  merged.seats = seats
  return merged as unknown as ServerRoom
}

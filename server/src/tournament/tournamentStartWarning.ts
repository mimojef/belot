// Етап 2 на „приоритет на турнирите“: чисто правило „кога да предупредим
// играч, който се опитва да започне НОВА игра, а скоро започва турнир, в
// който е записан“. Без достъп до БД и без странични ефекти — редовете ги
// подава координаторът (getUpcomingTournamentRowsForProfile).

import { dbDateToUtc } from '../db/dbDate.js'

// Продуктово решение: предупреждаваме, когато до насрочения старт остават
// СТРОГО под 20 минути (при точно 20:00 още не се предупреждава).
export const TOURNAMENT_START_WARNING_WINDOW_MS = 20 * 60_000

export type UpcomingTournamentRow = {
  tournamentId: string
  tournamentName: string
  startMode: 'fill' | 'scheduled'
  scheduledStartAt: string | null
  fillExpiresAt: string | null
}

export type TournamentStartWarning = {
  tournamentId: string
  tournamentName: string
  startMode: 'fill' | 'scheduled'
  // ISO момент на насрочения старт; null при турнир, който стартира при
  // запълване на местата (там няма таймер).
  startsAt: string | null
}

function parseDbMs(value: string | null): number | null {
  if (value === null || value === '') return null
  const ms = Date.parse(dbDateToUtc(value))
  return Number.isFinite(ms) ? ms : null
}

// Редовете са само за 'open' турнири с потвърдено записване на профила
// (отменени/приключили/започнали не се подават и не предупреждават).
// Ако има няколко кандидата, предимство има най-близкият насрочен старт;
// fill-mode предупреждение се връща само когато няма насрочен кандидат.
export function pickTournamentStartWarning(
  rows: readonly UpcomingTournamentRow[],
  nowMs: number,
): TournamentStartWarning | null {
  let bestScheduled: { startMs: number; row: UpcomingTournamentRow } | null = null
  let fillCandidate: UpcomingTournamentRow | null = null

  for (const row of rows) {
    if (row.startMode === 'scheduled') {
      const startMs = parseDbMs(row.scheduledStartAt)
      if (startMs === null) continue
      if (startMs - nowMs >= TOURNAMENT_START_WARNING_WINDOW_MS) continue
      if (bestScheduled === null || startMs < bestScheduled.startMs) {
        bestScheduled = { startMs, row }
      }
      continue
    }
    // fill: стартира при запълване — моментът не е известен, затова без
    // таймер. Изтекъл срок за запълване означава, че турнирът ще се
    // отмени, а не че ще започне.
    const fillExpiresMs = parseDbMs(row.fillExpiresAt)
    if (fillExpiresMs !== null && fillExpiresMs <= nowMs) continue
    if (fillCandidate === null) fillCandidate = row
  }

  if (bestScheduled !== null) {
    return {
      tournamentId: bestScheduled.row.tournamentId,
      tournamentName: bestScheduled.row.tournamentName,
      startMode: 'scheduled',
      startsAt: new Date(bestScheduled.startMs).toISOString(),
    }
  }
  if (fillCandidate !== null) {
    return {
      tournamentId: fillCandidate.tournamentId,
      tournamentName: fillCandidate.tournamentName,
      startMode: 'fill',
      startsAt: null,
    }
  }
  return null
}

// Съобщенията, с които играч опитва да започне НОВА игра (или да приеме
// покана за Белот / реванш). Връщането във вече започната игра (resume_room,
// ludo/domino „върни се“) умишлено НЕ е тук.
//
// Покана за маса на Човече/Свара/Домино (respond_table_invite) също умишлено НЕ
// е тук: приемането ѝ само дава право за сядане и не вкарва играча в игра —
// клиентът отваря масата, а влизането е отделното join_ludo_room /
// join_svara_table / join_domino_room, което вече е обхванато. Така един опит
// за влизане дава ЕДНО предупреждение и няма маркер, който да се преизползва:
// всеки нов опит за сядане (и след „Отказ“) предупреждава наново.
export const TOURNAMENT_START_WARNING_GUARDED_TYPES: ReadonlySet<string> = new Set([
  // Белот
  'join_matchmaking',
  'create_room',
  'join_room',
  'create_private_room',
  'join_private_room',
  'respond_private_room_invite',
  'request_replay',
  // Човече
  'create_ludo_room',
  'join_ludo_room',
  // Свара
  'create_svara_table',
  'join_svara_table',
  // Домино
  'create_domino_room',
  'join_domino_room',
])

// Отказът от покана за частна маса не започва игра — предупреждение има само при приемане.
export function isGuardedNewGameRequest(message: { type: string; accept?: unknown }): boolean {
  if (!TOURNAMENT_START_WARNING_GUARDED_TYPES.has(message.type)) return false
  if (message.type === 'respond_private_room_invite') return message.accept === true
  return true
}

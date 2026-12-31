// Етап 2 на „приоритет на турнирите“: чисто правило „кога да предупредим
// играч, който се опитва да започне НОВА игра, а скоро започва турнир, в
// който е записан“. Без достъп до БД и без странични ефекти — редовете ги
// подава координаторът (getUpcomingTournamentRowsForProfile).

import { dbDateToUtc } from '../db/dbDate.js'
import type { ServerMessage } from '../protocol/messageTypes.js'

// ─── Съвместимост със стар (кеширан) клиент ──────────────────────────────────
// Клиентът, който познава tournament_start_warning / tournament_participation_blocked,
// заявява това в URL на WebSocket връзката: ?tp=<версия>. Стар клиент не праща параметъра
// (а стар сървър просто го игнорира — `ws` сравнява пътя без query низа). За връзка БЕЗ
// заявена възможност сървърът не задържа заявката и не праща непознатите съобщения, а връща
// обичайния за играта отказ с текст на български — така старият клиент освобождава бутоните
// си и показва текста. Турнирните ограничения са същите (заявката никога не се изпълнява).
export const TOURNAMENT_PRIORITY_PROTOCOL_PARAM = 'tp'
export const TOURNAMENT_PRIORITY_PROTOCOL_VERSION = 1

/** Дали връзката е заявила протокола „приоритет на турнирите“ (параметър tp ≥ 1 в URL на WS). */
export function clientSupportsTournamentPriorityProtocol(requestUrl: string | undefined): boolean {
  try {
    const raw = new URL(requestUrl ?? '/', 'http://localhost').searchParams.get(TOURNAMENT_PRIORITY_PROTOCOL_PARAM)
    if (raw === null || !/^\d{1,4}$/.test(raw)) return false
    return Number.parseInt(raw, 10) >= TOURNAMENT_PRIORITY_PROTOCOL_VERSION
  } catch {
    return false
  }
}

/** Текстът на забраната за нови игри (участник в започнал турнир) — един и същ за нов и стар клиент. */
export const TOURNAMENT_PARTICIPATION_BLOCKED_MESSAGE =
  'Участвате в турнир, който вече е започнал. Не можете да започвате други игри, докато не отпаднете или не приключи участието ви.'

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

/**
 * Текст на отказа към СТАР клиент вместо предупреждението (той не може да го покаже и да събере
 * съгласието). Казва какво да направи играчът — обновяване на страницата, след което получава
 * предупреждението с бутони „Отказ“ / „Продължи“.
 */
export function buildTournamentStartWarningLegacyText(warning: TournamentStartWarning, nowMs: number): string {
  const startsAtMs = warning.startMode === 'scheduled' && warning.startsAt !== null ? Date.parse(warning.startsAt) : Number.NaN
  const when = Number.isFinite(startsAtMs) && startsAtMs > nowMs
    ? `започва след около ${Math.max(1, Math.ceil((startsAtMs - nowMs) / 60_000))} мин.`
    : 'може да започне всеки момент.'
  return `Турнир, в който сте записани, ${when} За да започнете нова игра, обновете страницата (F5) и потвърдете предупреждението.`
}

/**
 * Отказът към връзка БЕЗ заявен протокол (стар клиент) на заявка за нова игра, която иначе би била
 * задържана (предупреждение) или отказана с tournament_participation_blocked (започнал турнир).
 * Ползва САМО съобщения, които старият клиент вече обработва в съответната игра и които освобождават
 * чакащите му бутони/екрани:
 *  • Белот търсене — `matchmaking_left` (връща от екрана за търсене) + `error`;
 *  • Белот частна маса / покана — `error` (сваля „в изпълнение“ и показва текста);
 *  • Белот реванш — `error` с код `room_action_unavailable` (информационният прозорец на крайния екран);
 *  • Човече — `error` (лобито му го показва във формата/реда и освобождава бутоните);
 *  • Свара — `svara_lobby_error` със същия requestId;
 *  • Домино — `domino_error` със същия requestId.
 */
export function buildLegacyTournamentRefusalMessages(
  request: { type: string; requestId?: unknown },
  text: string,
): ServerMessage[] {
  const requestId = typeof request.requestId === 'string' && request.requestId.length > 0 ? request.requestId : undefined
  switch (request.type) {
    case 'join_matchmaking':
      // Клиентът вече е на екрана за търсене → първо обратно в лобито (същото като при новия протокол).
      return [{ type: 'matchmaking_left', removed: false }, { type: 'error', message: text }]
    case 'request_replay':
      return [{ type: 'error', message: text, code: 'room_action_unavailable' }]
    case 'create_svara_table':
    case 'join_svara_table':
      return [{ type: 'svara_lobby_error', code: 'not_allowed', message: text, ...(requestId === undefined ? {} : { requestId }) }]
    case 'create_domino_room':
    case 'join_domino_room':
      return [{ type: 'domino_error', code: 'not_allowed', message: text, ...(requestId === undefined ? {} : { requestId }) }]
    default:
      // Белот (стаи, частни маси, покани) и Човече.
      return [{ type: 'error', message: text }]
  }
}

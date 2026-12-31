// Диагностика на присъствието в турнирния прозорец за изчакване (3 мин за
// първия мач / 20 s между кръговете). САМО наблюдение: нищо тук не променя
// правилата за присъствие, таймерите, ботовете или състоянието на турнира.
//
// Защо: UI показва „Онлайн“ по чиста мрежова връзка, а решението дали играчът
// е „явил се“ (tournamentCoordinator.getPresentSeats) изисква още да не е зает в
// друг Belot мач и да няма неразрешено заместване. Когато двете се разминават,
// от базата не личи кой и защо е блокирал прозореца — тук се записва точно това.
//
// Правила за съдържанието (както в reconnectDiagnostics.ts):
//  - всеки ред се сглобява от ИЗРИЧЕН списък полета (whitelist) — никога не се
//    сериализира обект от състоянието, участник или стая като цяло;
//  - никога: displayName, reconnectToken, session/cookies, e-mail, IP — само
//    опаки идентификатори (profileId, roomId, connectionId, matchId);
//  - един ред = един JSON запис; текстовете се почистват и ограничават;
//  - редове се пишат само при: започване на изчакването, промяна на състоянието
//    на участник и приключване на изчакването — НЕ при всеки 5-секунден тик;
//  - обемът е ограничен: най-много MAX_CHANGE_LINES_PER_MATCH реда за промяна
//    на мач (пропуснатите се отчитат в реда за приключване), ограничен брой
//    следени мачове и общ лимит на редове в минута при свързването в index.ts.

import type { Seat, ServerRoom, Team } from '../core/serverTypes.js'
import { sanitizeDiagnosticText } from './reconnectDiagnostics.js'

export const ATTENDANCE_LOG_TAG = '[tournament-attendance]'
/** Най-много редове „state_changed“ за един мач; останалите се броят в „suppressedChanges“. */
export const MAX_CHANGE_LINES_PER_MATCH = 12
/** Горна граница на едновременно следените мачове (защита на паметта). */
export const MAX_TRACKED_WAITS = 256
/** Мач, който не е наблюдаван толкова време, се забравя (прозорецът е най-много 3 мин). */
export const STALE_WAIT_MS = 15 * 60_000

/** Откъде идва блокирането: активна игра или приключила стая с възможност за „Преиграй“. */
export type AttendanceBlockerSource = 'active_match' | 'replayable_ended_room'

export type AttendanceBlockerRoomKind =
  | 'tournament'
  | 'guest_trial'
  | 'private_table'
  | 'matchmaking'
  | 'other'
  | 'unknown'

export type AttendanceBlocker = {
  source: AttendanceBlockerSource
  roomId: string
  roomKind: AttendanceBlockerRoomKind
  /** room.status на блокиращата стая ('playing' | 'finished' | 'waiting') или 'missing', ако стаята вече я няма. */
  roomStatus: string
  gamePhase: string | null
  /** Само при приключила стая: връзката, която още е прикачена към нея. */
  connectionId: string | null
}

export type AttendanceReason =
  | 'offline'
  | 'busy_active_match'
  | 'busy_replayable_ended_room'
  /** Профилът се води зает, но индексът не върна блокираща стая (разминаване — трябва да се разследва). */
  | 'busy_unclassified'
  | 'unresolved_bot_replacement'
  /** Участникът е сред липсващите, но нито едно от известните условия не е изпълнено (разминаване). */
  | 'unclassified'

export type AttendanceParticipantDiagnostic = {
  seat: Seat
  team: Team
  profileId: string
  /** Чиста мрежова връзка (същото, което UI показва като „Онлайн“). */
  online: boolean
  /** Отчита ли се като наличен за решението за старт (онлайн И не е зает И без неразрешено заместване). */
  present: boolean
  reasons: AttendanceReason[]
  blocker: AttendanceBlocker | null
}

/** Структурен вид на отговора на core/belotPresenceIndex.getBusyReference (без зависимост към core). */
export type AttendanceBusyReference = {
  source: AttendanceBlockerSource
  roomId: string
  connectionId: string | null
}

function classifyRoomKind(config: ServerRoom['config']): AttendanceBlockerRoomKind {
  if (config.isTournamentMatchOrigin === true) return 'tournament'
  if (config.isGuestTrial === true) return 'guest_trial'
  if (config.isPrivateTableOrigin === true) return 'private_table'
  if (config.isMatchmakingOrigin === true) return 'matchmaking'
  return 'other'
}

/** Обогатява референцията от индекса с вид/статус на стаята (само четене). */
export function describeAttendanceBlocker(
  reference: AttendanceBusyReference,
  room: Pick<ServerRoom, 'status' | 'config' | 'game'> | null,
): AttendanceBlocker {
  if (room === null) {
    return {
      source: reference.source,
      roomId: reference.roomId,
      roomKind: 'unknown',
      roomStatus: 'missing',
      gamePhase: null,
      connectionId: reference.connectionId,
    }
  }
  return {
    source: reference.source,
    roomId: reference.roomId,
    roomKind: classifyRoomKind(room.config),
    roomStatus: room.status,
    gamePhase: room.game.phase == null ? null : String(room.game.phase),
    connectionId: reference.connectionId,
  }
}

/**
 * Чисто класифициране на един участник. `present` е РЕШЕНИЕТО на координатора
 * (не се преизчислява тук) — останалите входове само обясняват защо е такова.
 */
export function classifyAttendanceParticipant(input: {
  seat: Seat
  team: Team
  profileId: string
  present: boolean
  online: boolean
  busy: boolean
  blocker: AttendanceBlocker | null
  unresolvedReplacement: boolean
}): AttendanceParticipantDiagnostic {
  if (input.present) {
    return { seat: input.seat, team: input.team, profileId: input.profileId, online: true, present: true, reasons: [], blocker: null }
  }
  const reasons: AttendanceReason[] = []
  if (!input.online) reasons.push('offline')
  if (input.busy) {
    reasons.push(
      input.blocker === null
        ? 'busy_unclassified'
        : input.blocker.source === 'active_match'
          ? 'busy_active_match'
          : 'busy_replayable_ended_room',
    )
  }
  if (input.unresolvedReplacement) reasons.push('unresolved_bot_replacement')
  if (reasons.length === 0) reasons.push('unclassified')
  return {
    seat: input.seat,
    team: input.team,
    profileId: input.profileId,
    online: input.online,
    present: false,
    reasons,
    blocker: input.busy ? input.blocker : null,
  }
}

/** Компактен ключ на състоянието на участника — реда се пише само когато ключът се промени. */
export function attendanceParticipantStateKey(participant: AttendanceParticipantDiagnostic): string {
  if (participant.present) return 'present'
  const blocker = participant.blocker
  return `${participant.reasons.join('+')}${blocker === null ? '' : `@${blocker.source}:${blocker.roomId}:${blocker.roomStatus}`}`
}

export type AttendanceWaitContext = {
  tournamentId: string
  matchId: string
  roomId: string
  roundType: string
  deadlineKind: string | null
  windowStartedAt: string | null
  deadlineAt: string | null
  participants: AttendanceParticipantDiagnostic[]
}

export type AttendanceResolutionInfo = {
  kind: 'all_present' | 'bots_inserted'
  gameStartAt: string | null
  /** Места, заети от ботове (само при bots_inserted). */
  botSeats: Seat[]
}

type AttendanceLogEvent = 'wait_started' | 'state_changed' | 'wait_resolved'

function serializeParticipant(participant: AttendanceParticipantDiagnostic): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    seat: participant.seat,
    team: participant.team,
    profileId: sanitizeDiagnosticText(participant.profileId, 64),
    online: participant.online,
    present: participant.present,
    reasons: participant.reasons,
  }
  if (participant.blocker !== null) {
    payload.blocker = {
      source: participant.blocker.source,
      roomId: sanitizeDiagnosticText(participant.blocker.roomId, 64),
      roomKind: participant.blocker.roomKind,
      roomStatus: sanitizeDiagnosticText(participant.blocker.roomStatus, 32),
      gamePhase: participant.blocker.gamePhase === null ? null : sanitizeDiagnosticText(participant.blocker.gamePhase, 32),
      connectionId: participant.blocker.connectionId === null ? null : sanitizeDiagnosticText(participant.blocker.connectionId, 64),
    }
  }
  return payload
}

export function formatAttendanceLogLine(input: {
  event: AttendanceLogEvent
  context: AttendanceWaitContext
  at: number
  elapsedMs: number | null
  extra?: Record<string, unknown>
}): string {
  const { context } = input
  const payload: Record<string, unknown> = {
    at: new Date(input.at).toISOString(),
    event: input.event,
    tournamentId: sanitizeDiagnosticText(context.tournamentId, 64),
    matchId: sanitizeDiagnosticText(context.matchId, 64),
    roomId: sanitizeDiagnosticText(context.roomId, 64),
    round: sanitizeDiagnosticText(context.roundType, 32),
    deadlineKind: context.deadlineKind,
    windowStartedAt: context.windowStartedAt,
    deadlineAt: context.deadlineAt,
    elapsedMs: input.elapsedMs,
    ...input.extra,
    participants: context.participants.slice(0, 4).map(serializeParticipant),
  }
  return `${ATTENDANCE_LOG_TAG} ${JSON.stringify(payload)}`
}

type TrackedWait = {
  states: Map<Seat, string>
  changeLines: number
  suppressedChanges: number
  lastSeenAt: number
}

export type AttendanceWaitTracker = {
  /** Вика се на всеки тик за мач в „awaiting_players“; пише ред само при първо наблюдение или промяна. */
  observe: (context: AttendanceWaitContext) => void
  /** Приключване на изчакването (all_present / bots_inserted); забравя мача. */
  resolved: (context: AttendanceWaitContext, resolution: AttendanceResolutionInfo) => void
  trackedCount: () => number
}

export function createAttendanceWaitTracker(options: {
  write: (line: string) => void
  now?: () => number
}): AttendanceWaitTracker {
  const now = options.now ?? Date.now
  const waits = new Map<string, TrackedWait>()

  function elapsedSince(context: AttendanceWaitContext, at: number): number | null {
    if (context.windowStartedAt === null) return null
    const startedAt = Date.parse(context.windowStartedAt)
    return Number.isFinite(startedAt) ? Math.max(0, at - startedAt) : null
  }

  function statesOf(context: AttendanceWaitContext): Map<Seat, string> {
    return new Map(context.participants.map((participant) => [participant.seat, attendanceParticipantStateKey(participant)]))
  }

  function prune(at: number): void {
    for (const [matchId, wait] of waits) {
      if (at - wait.lastSeenAt > STALE_WAIT_MS) waits.delete(matchId)
    }
    while (waits.size > MAX_TRACKED_WAITS) {
      const oldest = waits.keys().next()
      if (oldest.done === true) break
      waits.delete(oldest.value)
    }
  }

  return {
    observe(context) {
      const at = now()
      const existing = waits.get(context.matchId)
      const states = statesOf(context)
      if (existing === undefined) {
        waits.set(context.matchId, { states, changeLines: 0, suppressedChanges: 0, lastSeenAt: at })
        prune(at)
        options.write(formatAttendanceLogLine({ event: 'wait_started', context, at, elapsedMs: elapsedSince(context, at) }))
        return
      }
      existing.lastSeenAt = at
      const changes: Array<{ seat: Seat; profileId: string; from: string; to: string }> = []
      for (const participant of context.participants) {
        const before = existing.states.get(participant.seat) ?? 'unknown'
        const after = states.get(participant.seat) ?? 'unknown'
        if (before !== after) changes.push({ seat: participant.seat, profileId: sanitizeDiagnosticText(participant.profileId, 64), from: before, to: after })
      }
      if (changes.length === 0) return
      existing.states = states
      if (existing.changeLines >= MAX_CHANGE_LINES_PER_MATCH) {
        existing.suppressedChanges += 1
        return
      }
      existing.changeLines += 1
      options.write(
        formatAttendanceLogLine({
          event: 'state_changed',
          context,
          at,
          elapsedMs: elapsedSince(context, at),
          extra: { changeNumber: existing.changeLines, changes },
        }),
      )
    },
    resolved(context, resolution) {
      const at = now()
      const existing = waits.get(context.matchId)
      waits.delete(context.matchId)
      options.write(
        formatAttendanceLogLine({
          event: 'wait_resolved',
          context,
          at,
          elapsedMs: elapsedSince(context, at),
          extra: {
            resolution: resolution.kind,
            gameStartAt: resolution.gameStartAt,
            botSeats: resolution.botSeats,
            observedFromStart: existing !== undefined,
            changeLines: existing?.changeLines ?? 0,
            suppressedChanges: existing?.suppressedChanges ?? 0,
          },
        }),
      )
    },
    trackedCount: () => waits.size,
  }
}

import { randomUUID } from 'node:crypto'
import {
  SERVER_SEAT_ORDER,
  SERVER_TEAM_A_SEATS,
  SERVER_TEAM_B_SEATS,
  type BotRoomParticipant,
  type ConnectionId,
  type ProfileId,
  type PlayerPublicProfileSnapshot,
  type Seat,
  type ServerRoom,
  type Team,
  type TournamentAttendancePlayerSummary,
  type TournamentAttendanceSnapshot,
  type TournamentBotReplacementSnapshot,
  type TournamentRoomBannerSnapshot,
  type TournamentRosterPresence,
} from '../core/serverTypes.js'
import { createServerRoom } from '../core/createServerRoom.js'
import { createHumanParticipant } from '../core/createHumanParticipant.js'
import { createBotParticipant } from '../core/createBotParticipant.js'
import { removeParticipantFromRoom } from '../core/removeParticipantFromRoom.js'
import { seatParticipantInRoom } from '../core/seatParticipantInRoom.js'
import { initializeRoomAuthoritativeGameState } from '../game/initializeRoomAuthoritativeGameState.js'
import type { ServerAuthoritativeGameState } from '../game/serverGameTypes.js'
import { dbDateToUtc } from '../db/dbDate.js'
import { getLocalTournamentTestTimingOverrides } from '../localTournamentTest/localTournamentTestModeGuard.js'
import type {
  TournamentId,
  TournamentMatchId,
  TournamentRoundType,
  TournamentTeamId,
} from './tournamentTypes.js'
import { getTournamentRoundLadder } from './tournamentTypes.js'
import type { UpcomingTournamentRow } from './tournamentStartWarning.js'
import { isVoluntaryLeaveReleased, type VoluntaryLeaveOutcome } from '../core/voluntaryLeave.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type TournamentMatchAssignment = {
  tournamentId: TournamentId
  tournamentName: string
  matchId: TournamentMatchId
  roomId: string
  roundType: TournamentRoundType
  seat: Seat
  teamId: TournamentTeamId
  partnerProfileId: ProfileId
  opponentTeamId: TournamentTeamId
  reconnectToken: string | null
  // Позволява на клиента да реши кой popup вариант да покаже (3-минутен
  // "първи мач" текст срещу 20-секунден "следващ кръг" текст, виж §3/§9 в
  // task spec-а) без отделна заявка — попада null само преди
  // ensureMatchRoom да е стартирал attendance прозореца за match-а.
  deadlineKind: 'first_match' | 'round_transition' | null
  attendanceDeadlineAt: string | null
  gameStartAt: string | null
  // Позволява на "Поеми играта" destination resolver-а (виж §"НЕ САМО
  // GAMEPLAY — ROUTE СПОРЕД CURRENT TOURNAMENT STATE" в task spec-а) да
  // реши без допълнителна заявка дали да отвори attendance екрана,
  // countdown екрана или директно gameplay — директно огледало на
  // match.status (виж MatchRow по-долу).
  matchStatus: 'awaiting_players' | 'countdown' | 'in_progress'
}

export type TournamentCoordinatorHealth = {
  state: 'idle' | 'running' | 'stopped'
  inFlight: boolean
  lastTickAt: string | null
  lastSuccessAt: string | null
  lastError: string | null
  processedLastTick: number
  createdRoomsLastTick: number
  recoveredRoomsLastTick: number
  attendanceMatchesTracked: number
  attendanceResolvedLastTick: number
  walkoversLastTick: number
  botFillMatchesLastTick: number
  gameStartsLastTick: number
  takeoversLastTick: number
  settlementAttemptsLastTick: number
  tournamentsSettledLastTick: number
  recoveryActionsLastTick: number
  lastTickMetrics: TournamentCoordinatorTickMetrics | null
  assignmentIndexWarm: boolean
  assignmentIndexSize: number
}

// Performance audit Phase 0 — bounded, без IDs. Изчислява се веднъж на tick.
export type TournamentCoordinatorTickMetrics = {
  durationMs: number
  tournaments: number
  sqlStatements: number
  sqlMs: number
  commitRooms: number
  commitRoomMs: number
  skippedUnchangedCommits: number
  // Етап 10.4: втори commit на същата стая в същия tick с идентично турнирно
  // съдържание, пропуснат (виж commitSnapshotUnlessDuplicateInTick).
  skippedDuplicateCommits: number
  processedMatches: number
  // Само последователни ms за всеки обработен runnable мач (ограничен от
  // batchSize × мачове на турнир) — за max единична операция.
  matchDurationsMs: number[]
  maxMatchMs: number
  profileLookups: number
  profileBatchLookups: number
  notifyAssignments: number
}

export type TournamentAssignmentLookupOutcome = 'index_hit' | 'no_match' | 'legacy'

export type TournamentFeederMatchUpdate = {
  tournamentId: TournamentId
  matchId: TournamentMatchId
  roundType: TournamentRoundType
  winnerTeamId: TournamentTeamId
  finalScoreTeamA: number | null
  finalScoreTeamB: number | null
}

// Live progress update, докато feeder мачът все още се играе (§2 в task
// spec-а) — за разлика от TournamentFeederMatchUpdate (изпраща се веднъж,
// при completion, с winnerTeamId), тук status е винаги 'in_progress' и
// НЕ носи winnerTeamId. Payload-ът е нарочно минимален (само необходимото
// за "Отбор H срещу Отбор I / 96:74 / Мачът е в ход" екрана) — teamAId/
// teamBId се подават вместо display labels, защото label-ите (A-P букви)
// вече се извеждат на клиента от tournament detail данните.
export type TournamentFeederProgressUpdate = {
  tournamentId: TournamentId
  matchId: TournamentMatchId
  teamAId: TournamentTeamId
  teamBId: TournamentTeamId
  scoreTeamA: number
  scoreTeamB: number
  status: 'in_progress'
}

export type TournamentBotTakeoverResult =
  | { ok: true; room: ServerRoom; seat: Seat }
  | { ok: false; reason: 'not_available' | 'invalid_profile' | 'match_completed' | 'seat_not_replaceable' }

export type TournamentSemifinalResultAcknowledgeResult =
  | { ok: true; alreadyAcknowledged: boolean }
  | { ok: false; reason: 'not_found' | 'not_semifinal' | 'not_completed' | 'not_winner' | 'not_finalist' }

export type TournamentCoordinator = {
  start: () => void
  stop: () => void
  tickNow: () => void
  onTournamentRoomCompleted: (room: ServerRoom) => void
  // Извиква се от произволен "authoritative room state advance" hook на
  // сървъра (виж commitServerRoomWithSnapshot в index.ts — единствената
  // истински универсална точка, през която минават и worker-tick и direct
  // submit_play_card commits) — coordinator-ът сам решава дали score-ът
  // реално се е променил (in-memory last-known map по matchId) и дали
  // изобщо има чакащи участници, преди да push-не нещо. No-op за
  // нетурнирни стаи или ако score-ът не се е променил след последния push.
  notifyFeederScoreProgress: (room: ServerRoom) => void
  tryTakeoverNoShowBot: (input: {
    room: ServerRoom
    profileId: ProfileId
    connectionId: ConnectionId
    reconnectToken: string
  }) => TournamentBotTakeoverResult
  acknowledgeSemifinalResult: (input: {
    tournamentId: TournamentId
    semifinalMatchId: TournamentMatchId
    profileId: ProfileId
  }) => TournamentSemifinalResultAcknowledgeResult
  getAssignmentForProfile: (profileId: ProfileId) => TournamentMatchAssignment | null
  getActiveTournamentIdForProfile: (profileId: ProfileId) => TournamentId | null
  // Етап 2 „приоритет на турнирите“: само 'open' турнири с потвърдено
  // записване (отменени/започнали/приключили не се връщат).
  getUpcomingTournamentRowsForProfile: (profileId: ProfileId) => UpcomingTournamentRow[]
  // Етап 4: ИЗЧАКВАН турнир (starting/in-progress), в който профилът още участва
  // (confirmed/finalist) — докато отпадне или участието приключи, нови обикновени
  // игри не се започват. 'open' регистрация и отменени турнири не се броят.
  getStartedTournamentIdForProfile: (profileId: ProfileId) => TournamentId | null
  hasUnresolvedBotReplacement: (tournamentId: TournamentId, profileId: ProfileId) => boolean
  acknowledgeTournamentBotReplacementReturn: (
    tournamentId: TournamentId,
    profileId: ProfileId,
  ) => { ok: true; alreadyResolved: boolean } | { ok: false; reason: 'not_active_participant' }
  getHealth: () => TournamentCoordinatorHealth
  close: () => void
}

type PublicProfile = PlayerPublicProfileSnapshot

type TournamentCoordinatorDeps = {
  databaseFilePath: string
  getPublicProfile: (profileId: ProfileId) => PublicProfile | null
  // Batch вариант (същият SELECT като getPublicProfile, само IN (...)) —
  // ползва се за prefetch на участниците в runnable мачовете веднъж на
  // tick. Липсващ id в резултата → fallback към getPublicProfile.
  getPublicProfiles?: (profileIds: readonly ProfileId[]) => Map<ProfileId, PublicProfile>
  getRoom: (roomId: string) => ServerRoom | null
  commitRoom: (room: ServerRoom) => void
  // Извиква се веднъж, точно когато турнирен мач стане completed (walkover
  // или нормално изигран) — премахва runtime стаята от serverState/worker
  // pool ВЕДНАГА и detach-ва всички още свързани connections (виж коментара
  // при finishTournamentRoom/closeCompletedTournamentRoom по-долу).
  // Детерминирано и не зависи от TTL/reconnect-grace логиката на
  // shouldKeepRoomAlive, която иначе би държала стаята жива, докато победилият
  // отбор е все още свързан.
  closeCompletedRoom: (room: ServerRoom) => void
  ensureRoomRuntime: (room: ServerRoom) => { ok: true } | { ok: false; reason: string }
  settleTournamentPrizes: (tournamentId: TournamentId) => {
    ok: boolean
    alreadySettled?: boolean
    reason?: string
  }
  notifyAssignment: (profileId: ProfileId, assignment: TournamentMatchAssignment) => void
  // Push при завършек на всеки НЕ-финален турнирен мач (§8/§12 в task spec-а
  // — "live" feeder резултат) — само completion събитие, без per-точка
  // score (виж коментара при advanceCompletedMatch). Извиква се за всички
  // все още активни участници в турнира; клиентът сам решава дали match-ът
  // е този, който гледа в момента (сравнява по matchId).
  notifyFeederMatchCompleted: (profileIds: ProfileId[], update: TournamentFeederMatchUpdate) => void
  notifyFeederScoreProgress: (profileIds: ProfileId[], update: TournamentFeederProgressUpdate) => void
  // "Турнирни срещи" (Виж игрите) — информативен hook при промяна в
  // списъка със срещи на турнира (мач стартира, мач завършва/нов кръг,
  // турнирът е settle-нат). Само сигнал за read-only viewers да презаредят
  // detail-а; никога не влияе на турнирната логика (грешките се поглъщат).
  onMatchesChanged?: (tournamentId: TournamentId) => void
  isConnectionAttached: (input: {
    profileId: ProfileId
    connectionId: ConnectionId
    roomId: string
    seat: Seat
  }) => boolean
  // Project-wide "профилът има поне една отворена автентикирана WS връзка"
  // семантика (§"PRESENCE SEMANTICS" в task spec-а) — НЕ room/seat-scoped
  // като isConnectionAttached по-горе. Reuse-ва същия socket-readiness
  // pattern, който вече определя online статус другаде в проекта (напр.
  // /api/players листинга в index.ts), вместо отделна tournament-специфична
  // "online" дефиниция. Ползва се за attendance presence (getPresentSeats)
  // — играч се брои "явил се", ако е логнат някъде, независимо дали в
  // момента гледа точно tournament detail/waiting екрана.
  isProfileOnline: (profileId: ProfileId) => boolean
  // Едно Белот участие (Вариант Б): профилът реално управлява друг Belot мач
  // (прикрепена връзка към активна стая или към приключила с „Преиграй“),
  // различен от тази турнирна стая. Такъв играч се брои за неявил се, докато
  // се освободи — сроковете (3 мин / 20 s) и ботът „вместо X“ са същите.
  isProfileBusyInOtherBelotMatch?: (profileId: ProfileId, tournamentRoomId: string) => boolean
  // Етап 3 „приоритет на турнирите“: реална заетост в ДРУГИ обикновени игри —
  // Белот (чакаща маса/опашка), Човече, Свара, Домино (вкл. „недостъпно хранилище“
  // = заето, fail-closed). Допълва isProfileBusyInOtherBelotMatch: заетият се брои
  // за неявил се (и не е „зелен“), докато не бъде РЕАЛНО освободен.
  isProfileBusyInOtherGame?: (profileId: ProfileId, tournamentRoomId: string) => boolean
  // Етап 5: същата заетост, но с трето състояние за екрана за изчакване:
  // 'unknown' = информацията временно не може да се установи (недостъпно
  // хранилище). За гейта 'unknown' се брои за заето (fail-closed); на екрана НЕ се
  // показва нито „Онлайн“, нито „В друга игра“. Когато липсва — решава
  // isProfileBusyInOtherGame (булево).
  getProfileOrdinaryGameOccupancy?: (profileId: ProfileId, tournamentRoomId: string) => 'free' | 'busy' | 'unknown'
  // Етап 5: участникът е УСПЕШНО изведен от обикновена игра (left/not_participating
  // след реално заета игра) — сървърът вече е изпълнил напускането; вика се преди
  // notifyAssignment на същия профил. Само известие към клиента.
  notifyAutoExit?: (profileId: ProfileId, tournamentId: TournamentId, matchId: TournamentMatchId) => void
  // Етап 3: автоматично извеждане на участник от ВСИЧКИ обикновени игри (същите
  // механизми като доброволното „Изход“, със санкциите му). Вика се на всеки tick,
  // докато профилът е зает; идемпотентно. Освободен е само при left/not_participating.
  releaseProfileFromOrdinaryGames?: (profileId: ProfileId) => VoluntaryLeaveOutcome
  // Извиква се веднъж, когато runtime стаята на турнирен мач бъде построена
  // (създадена или възстановена) — турнирът има предимство пред опашката и
  // чакащите частни маси. Никога не влияе на турнирната логика.
  onMatchRoomCreated?: (room: ServerRoom) => void
  // Участието на профилите в турнира приключи (отборът им е елиминиран или
  // финалът е изигран). Само известие към клиента.
  notifyParticipationEnded?: (profileIds: ProfileId[], tournamentId: TournamentId) => void
  intervalMs?: number
  batchSize?: number
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void
  logError?: (message: string, error: unknown) => void
  // Monitoring-only, best-effort — извиква се веднъж при реално създаден
  // следващ кръг (createdMatchIds.length > 0) и веднъж при завършен мач с
  // потвърден победител. Никога не хвърля, никога не влияе на tournament логиката.
  onRoundStarted?: () => void
  onMatchResult?: () => void
  // Monitoring-only, best-effort — извиква се веднъж на всеки runTick() с
  // измерената му продължителност (performance.now() около целия tick body,
  // виж diagnostic fix брифа §2). Никога не хвърля, никога не влияе на
  // tournament логиката.
  onTickTiming?: (durationMs: number) => void
  // Monitoring-only, best-effort (performance audit Phase 0) — разбивка на
  // tick-а; и getAssignmentForProfile изхода (index hit / няма мач / legacy
  // scan). Никога не хвърлят навън, никога не влияят на tournament логиката.
  onTickMetrics?: (metrics: TournamentCoordinatorTickMetrics) => void
  onAssignmentLookup?: (outcome: TournamentAssignmentLookupOutcome) => void
}

type TournamentRow = {
  tournament_id: string
  name: string
  status: string
  player_capacity: number
}

type MatchRow = {
  match_id: string
  tournament_id: string
  round_id: string
  room_id: string | null
  team_a_id: string
  team_b_id: string
  status: string
  no_show_deadline_at: string | null
  attendance_started_at: string | null
  attendance_deadline_at: string | null
  attendance_resolved_at: string | null
  attendance_resolution_kind: 'all_present' | 'walkover' | 'bots_inserted' | null
  deadline_kind: 'first_match' | 'round_transition' | null
  game_start_at: string | null
  winner_team_id: string | null
  result_kind: string | null
  completed_at: string | null
  final_score_team_a: number | null
  final_score_team_b: number | null
  final_start_at: string | null
  next_match_start_at: string | null
  tournament_name: string
  tournament_status: string
  tournament_player_capacity: number
  round_type: string
  round_index: number
}

type TeamEntryRow = {
  profile_id: string
  joined_as: string
  created_at: string
}

type SeatAssignment = {
  seat: Seat
  team: Team
  teamId: TournamentTeamId
  opponentTeamId: TournamentTeamId
  profileId: ProfileId
  partnerProfileId: ProfileId
  publicProfile: PublicProfile
}

type ReplacementRow = {
  replacement_id: string
  tournament_id: string
  match_id: string
  room_id: string
  assigned_profile_id: string
  assigned_seat: Seat
  status: 'active' | 'takeover_pending' | 'completed'
  reconnect_token: string
  inserted_at: string
  takeover_requested_at: string | null
  takeover_completed_at: string | null
}

const DEFAULT_INTERVAL_MS = 5_000
const DEFAULT_BATCH_SIZE = 25
// Първият bracket кръг (getTournamentRoundLadder(teamCapacity)[0]) получава
// пълен 3-минутен server-authoritative прозорец за всеки отбор — играчите
// тепърва се събират след tournament fill/scheduled start (виж §3 в task
// spec-а). Всеки следващ кръг (round_transition) използва много по-кратък
// 20-секунден прозорец — отборите вече знаят, че продължават (виж §9),
// затова не се чака ново 3-минутно "събиране".
// getLocalTournamentTestTimingOverrides() връща точно production стойностите
// (180s/20s), освен ако local tournament test mode не е активен — виж
// localTournamentTestModeGuard.ts. Изчислено веднъж при module load.
const localTournamentTestTimingOverrides = getLocalTournamentTestTimingOverrides()
const ATTENDANCE_WAIT_MS_FIRST_MATCH = localTournamentTestTimingOverrides.attendanceFirstMatchMs
const ATTENDANCE_WAIT_MS_ROUND_TRANSITION = localTournamentTestTimingOverrides.attendanceTransitionMs
// Pre-game countdown след attendance resolution (§"PRE-GAME COUNTDOWN: 5 SEC
// → 20 SEC" в task spec-а) — server-authoritative, persisted в game_start_at
// в момента на resolve (виж resolveAttendance/computeGameStartAt), не
// in-memory timer, затова restart-safe by construction.
const START_COUNTDOWN_MS = 20_000
const BANNER_TTL_MS = 20_000

function sanitizeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function dbChanges(result: unknown): number {
  return typeof result === 'object' && result !== null && 'changes' in result
    ? Number((result as { changes?: unknown }).changes ?? 0)
    : 0
}

function utcNow(): string {
  return new Date().toISOString()
}

function addMsIso(baseIso: string, ms: number): string {
  return new Date(Date.parse(baseIso) + ms).toISOString()
}

function getTeamBySeat(seat: Seat): Team {
  return seat === 'bottom' || seat === 'top' ? 'A' : 'B'
}

function getTeamIdForSeat(match: MatchRow, seat: Seat): TournamentTeamId {
  return getTeamBySeat(seat) === 'A' ? match.team_a_id : match.team_b_id
}

function isTournamentRoom(room: ServerRoom): boolean {
  return room.config.isTournamentMatchOrigin === true && !!room.config.tournamentMatchId
}

// Определя дали даден мач е "първият за отбора" (пълен bracket ladder[0]
// round type за съответния teamCapacity) или "round transition" (всеки
// следващ ladder round) — виж коментара при ATTENDANCE_WAIT_MS_* по-горе.
function getMatchDeadlineKind(match: MatchRow): 'first_match' | 'round_transition' {
  const teamCapacity = match.tournament_player_capacity / 2
  const firstRoundType = getTournamentRoundLadder(teamCapacity)[0]
  return match.round_type === firstRoundType ? 'first_match' : 'round_transition'
}

function sortTeamEntries(entries: TeamEntryRow[]): TeamEntryRow[] {
  return [...entries].sort((a, b) => {
    const byRole = a.joined_as.localeCompare(b.joined_as)
    if (byRole !== 0) return byRole
    return a.created_at.localeCompare(b.created_at)
  })
}

function createPlayerSummary(assignment: SeatAssignment): TournamentAttendancePlayerSummary {
  return {
    seat: assignment.seat,
    team: assignment.team,
    displayName: assignment.publicProfile.displayName,
    avatarUrl: assignment.publicProfile.avatarUrl,
  }
}

function isRealGameStarted(room: ServerRoom): boolean {
  const state = room.game.authoritativeState
  return state !== null && !('kind' in state)
}

export async function createTournamentCoordinator(
  deps: TournamentCoordinatorDeps,
): Promise<TournamentCoordinator> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(deps.databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  // Performance audit Phase 0 — всеки statement на coordinator-а минава
  // през тази тънка обвивка (count + ms), за да се вижда SQL цената на
  // tick-а. Поведението на statement-ите не се променя.
  type Statement = ReturnType<SqliteDatabase['prepare']>
  const sqlCounters = { statements: 0, ms: 0 }

  function timeSql<T>(fn: () => T): T {
    const startedAt = performance.now()
    try {
      return fn()
    } finally {
      sqlCounters.statements += 1
      sqlCounters.ms += performance.now() - startedAt
    }
  }

  function prepare(sql: string): Statement {
    const statement = database.prepare(sql)
    return {
      get: (...args: Parameters<Statement['get']>) => timeSql(() => statement.get(...args)),
      all: (...args: Parameters<Statement['all']>) => timeSql(() => statement.all(...args)),
      run: (...args: Parameters<Statement['run']>) => timeSql(() => statement.run(...args)),
    } as unknown as Statement
  }

  function exec(sql: string): void {
    timeSql(() => database.exec(sql))
  }

  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
  const batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE
  const setTimer = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms))
  const clearTimer = deps.clearInterval ?? ((id) => globalThis.clearInterval(id))
  const logError = deps.logError ?? ((message, error) => console.error(message, error))

  const matchSelectColumns = `
    tm.match_id, tm.tournament_id, tm.round_id, tm.room_id, tm.team_a_id, tm.team_b_id,
    tm.status, tm.no_show_deadline_at, tm.attendance_started_at, tm.attendance_deadline_at,
    tm.attendance_resolved_at, tm.attendance_resolution_kind, tm.deadline_kind, tm.game_start_at,
    tm.winner_team_id, tm.result_kind, tm.completed_at,
    tm.final_score_team_a, tm.final_score_team_b, tm.final_start_at, tm.next_match_start_at,
    t.name as tournament_name, t.status as tournament_status, t.player_capacity as tournament_player_capacity,
    tr.round_type, tr.round_index
  `

  const selectActiveTournamentsStatement = prepare(`
    SELECT tournament_id, name, status, player_capacity
    FROM tournaments
    WHERE status IN ('starting', 'semifinal_in_progress', 'final_in_progress')
    ORDER BY started_at ASC, created_at ASC
    LIMIT ?;
  `)

  const selectSettlementDueTournamentsStatement = prepare(`
    SELECT DISTINCT t.tournament_id, t.name, t.status, t.player_capacity
    FROM tournaments t
    JOIN tournament_rounds tr
      ON tr.tournament_id = t.tournament_id
     AND tr.round_type = 'final'
     AND tr.round_index = 1
    JOIN tournament_matches tm
      ON tm.round_id = tr.round_id
     AND tm.status = 'completed'
     AND tm.result_kind IN ('played', 'played_with_bots', 'walkover')
     AND tm.winner_team_id IS NOT NULL
    WHERE t.status = 'final_in_progress'
      AND t.settlement_state = 'pending'
    ORDER BY t.updated_at ASC
    LIMIT ?;
  `)

  const selectConfirmedProfileIdsForTournamentStatement = prepare(`
    SELECT DISTINCT profile_id
    FROM tournament_entries
    WHERE tournament_id = ?
      AND status IN ('confirmed', 'finalist', 'champion', 'eliminated');
  `)

  // Само 'confirmed'/'finalist' — НЕ 'eliminated'/'champion' (§"АКО TEAM
  // ОТПАДНЕ" в допълнението: elimination/finish е точно сигналът, който
  // трябва да СПРЕ blocking изискването, не да го поддържа). Reuse-ва
  // същите статуси като selectActiveEntryForAccountStatement в
  // tournamentEconomyStore.ts ("one active tournament per account" guard-а).
  //
  // Статусът на ТУРНИРА също се проверява (същото определение за активност
  // като selectActiveEntriesForAccountStatement при записване): загубилият
  // финала остава 'finalist' завинаги, а 'confirmed' записи остават и в
  // отменени/failed турнири — без JOIN-а такива стари редове блокираха
  // Свара и пращаха tournament_active_participation за приключил турнир.
  // ORDER BY: вече започнал турнир има приоритет пред 'open' регистрация
  // (профилът може да е записан и в бъдещ scheduled турнир) — login push-ът
  // и spectator фактите трябва да виждат турнира, който реално се играе.
  const selectActiveEntryTournamentIdStatement = prepare(`
    SELECT te.tournament_id
    FROM tournament_entries te
    JOIN tournaments t
      ON t.tournament_id = te.tournament_id
    WHERE te.profile_id = ?
      AND te.status IN ('confirmed', 'finalist')
      AND t.status IN ('open', 'starting', 'semifinal_in_progress', 'final_in_progress')
    ORDER BY CASE WHEN t.status = 'open' THEN 1 ELSE 0 END ASC, te.created_at ASC
    LIMIT 1;
  `)

  // Етап 2: бъдещи турнири (само status='open'), в които профилът е записан
  // с 'confirmed' — вход за pickTournamentStartWarning.
  const selectUpcomingTournamentRowsForProfileStatement = prepare(`
    SELECT t.tournament_id, t.name, t.start_mode, t.scheduled_start_at, t.fill_expires_at
    FROM tournament_entries te
    JOIN tournaments t
      ON t.tournament_id = te.tournament_id
    WHERE te.profile_id = ?
      AND te.status = 'confirmed'
      AND t.status = 'open';
  `)

  // Етап 4: започнал турнир, в който профилът още участва.
  const selectStartedParticipationStatement = prepare(`
    SELECT te.tournament_id
    FROM tournament_entries te
    JOIN tournaments t
      ON t.tournament_id = te.tournament_id
    WHERE te.profile_id = ?
      AND te.status IN ('confirmed', 'finalist')
      AND t.status IN ('starting', 'semifinal_in_progress', 'final_in_progress')
    LIMIT 1;
  `)

  // Authoritative "unresolved bot-replacement" evidence (§"КРИТИЧНО
  // РАЗГРАНИЧЕНИЕ" в допълнението) — `status IN ('active','takeover_pending')`
  // на КОЯТО И ДА Е replacement row за профила в целия турнир (не само
  // текущия runnable match_id) е единственото authoritative доказателство,
  // че конкретен human участник реално е бил заместен от бот и още не е
  // reclaim-нал. closeAllUnresolvedReplacementsForProfileStatement (по-долу
  // — единственото място, където status минава на 'completed') се вика
  // ИЗКЛЮЧИТЕЛНО при успешен tryTakeoverNoShowBot/acknowledgeTournamentBotReplacementReturn
  // — НИКОГА автоматично при match completion (виж
  // countActiveReplacementsForMatchStatement по-долу, което броди редове,
  // не ги затваря). Затова ако X никога не reclaim-не, редът за завършения
  // match остава 'active' завинаги — точно сигналът, който трябва да
  // persist-не през STATE A/B/следващ match/restart, без нов notification
  // table (reuse на вече съществуващата replacement persistence).
  const selectUnresolvedReplacementForProfileStatement = prepare(`
    SELECT replacement_id
    FROM tournament_match_no_show_replacements
    WHERE tournament_id = ?
      AND assigned_profile_id = ?
      AND status IN ('active', 'takeover_pending')
    LIMIT 1;
  `)

  // Read-scope вариант на горната заявка (performance audit Phase 1A) —
  // СЪЩИЯТ предикат (tournament_id + status IN active/takeover_pending), но
  // за всички профили в турнира наведнъж, вместо по една заявка на играч
  // на всеки attendance snapshot. Ползва се само в рамките на един tick
  // (виж ReadScope) и се инвалидира при всеки replacement запис.
  const selectUnresolvedReplacementProfilesForTournamentStatement = prepare(`
    SELECT DISTINCT assigned_profile_id
    FROM tournament_match_no_show_replacements
    WHERE tournament_id = ?
      AND status IN ('active', 'takeover_pending');
  `)

  // getAssignmentForProfile fast path (performance audit Phase 1A) — СЪЩИТЕ
  // условия, по които legacy scan-ът намира мача на профила: активен турнир
  // (starting/semifinal_in_progress/final_in_progress), runnable мач
  // (awaiting_players/countdown/in_progress), entry на профила в един от
  // двата отбора със статус от selectEntriesForTeamStatement. Няма ред →
  // legacy scan-ът също не би намерил assignment.
  const selectRunnableMatchForProfileStatement = prepare(`
    SELECT tm.match_id, te.team_id
    FROM tournament_entries te
    JOIN tournament_matches tm
      ON tm.tournament_id = te.tournament_id
     AND (tm.team_a_id = te.team_id OR tm.team_b_id = te.team_id)
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    WHERE te.profile_id = ?
      AND te.status IN ('confirmed', 'finalist', 'champion', 'eliminated')
      AND tm.status IN ('awaiting_players', 'countdown', 'in_progress')
      AND t.status IN ('starting', 'semifinal_in_progress', 'final_in_progress')
    LIMIT 1;
  `)

  // §"MODEL A — close all unresolved rows on successful human return" (3rd
  // допълнение) — force-return е ЕДНА tournament-level obligation за
  // профила, не независима история per match. Ако X пропусне И semifinal-а,
  // И final-а, ще има ДВЕ отделни replacement rows (различни match_id-та,
  // виж §75-98 в 20260730_008 migration-ата — UNIQUE(match_id,
  // assigned_profile_id), не UNIQUE(tournament_id, assigned_profile_id)).
  // Затова ЕДИН explicit reclaim/acknowledge трябва да затвори ВСИЧКИ
  // unresolved rows за профила в турнира наведнъж — иначе стар semifinal
  // row остава 'active' завинаги след успешен final reclaim (доказано
  // емпирично). Историята "бот е играл semifinal-а" остава напълно четлива
  // (result_kind='played_with_bots' на match ниво, takeover_completed_at
  // timestamp тук) — 'completed' статус НЕ трие историята, само маркира
  // "вече не е pending obligation". Scoped стриктно по (tournament_id,
  // assigned_profile_id) — никога не пипа други играчи.
  const closeAllUnresolvedReplacementsForProfileStatement = prepare(`
    UPDATE tournament_match_no_show_replacements
    SET status = 'completed',
        takeover_completed_at = COALESCE(takeover_completed_at, CURRENT_TIMESTAMP)
    WHERE tournament_id = ?
      AND assigned_profile_id = ?
      AND status IN ('active', 'takeover_pending');
  `)

  const selectRunnableMatchesStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ?
      AND tm.status IN ('awaiting_players', 'countdown', 'in_progress')
    ORDER BY tr.round_type ASC, tr.round_index ASC, tm.created_at ASC;
  `)

  const selectMatchByRoomStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.room_id = ?
    LIMIT 1;
  `)

  const selectMatchByIdStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.match_id = ?
    LIMIT 1;
  `)

  // Намира sibling feeder мача на same round_type/round_index bracket слот —
  // ползва се от resolveWaitingTeamIdForFeeder, за да открие другия feeder
  // на споделения downstream мач БЕЗ downstream match row да съществува
  // вече (виж коментара при ensureNextRound: следващият кръг се създава
  // едва след като И ДВАТА sibling мача имат победител).
  const selectMatchByRoundPositionStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ? AND tr.round_type = ? AND tr.round_index = ?
    LIMIT 1;
  `)

  // Включва и 'eliminated' — веднъж назначени към даден match (team_a_id/
  // team_b_id са immutable за мача), участниците трябва да продължат да се
  // resolve-ват коректно в getSeatAssignments/createAttendanceSnapshot дори
  // след като advanceCompletedMatch вече е маркирал загубилия отбор като
  // eliminated в рамките на СЪЩИЯ tick (commitSnapshot се вика за completed
  // мача веднага след advanceCompletedMatch — виж onTournamentRoomCompleted).
  const selectEntriesForTeamStatement = prepare(`
    SELECT profile_id, joined_as, created_at
    FROM tournament_entries
    WHERE tournament_id = ? AND team_id = ? AND status IN ('confirmed', 'finalist', 'champion', 'eliminated')
    ORDER BY created_at ASC;
  `)

  const claimRoomIdStatement = prepare(`
    UPDATE tournament_matches
    SET room_id = ?
    WHERE match_id = ?
      AND room_id IS NULL
      AND status IN ('awaiting_players', 'countdown', 'in_progress');
  `)

  const updateFinalStartAtStatement = prepare(`
    UPDATE tournament_matches
    SET final_start_at = COALESCE(final_start_at, ?)
    WHERE match_id = ?
      AND final_start_at IS NULL;
  `)

  // Generic version of updateFinalStartAtStatement above — used for EVERY
  // round transition (round_of_16->quarterfinal, quarterfinal->semifinal,
  // semifinal->final), not just the final. COALESCE(...) + "IS NULL" WHERE
  // guard makes this exactly-once and idempotent under repeated coordinator
  // ticks/restarts, same pattern as the legacy final-only statement.
  const updateNextMatchStartAtStatement = prepare(`
    UPDATE tournament_matches
    SET next_match_start_at = COALESCE(next_match_start_at, ?)
    WHERE match_id = ?
      AND next_match_start_at IS NULL;
  `)

  const insertSemifinalAcknowledgementStatement = prepare(`
    INSERT INTO tournament_semifinal_result_acknowledgements (
      acknowledgement_id, tournament_id, semifinal_match_id, profile_id
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(tournament_id, semifinal_match_id, profile_id) DO NOTHING;
  `)

  const selectSemifinalAcknowledgementStatement = prepare(`
    SELECT acknowledgement_id
    FROM tournament_semifinal_result_acknowledgements
    WHERE tournament_id = ? AND semifinal_match_id = ? AND profile_id = ?
    LIMIT 1;
  `)

  const countMissingHumanFinalistAcknowledgementsStatement = prepare(`
    SELECT COUNT(*) AS count
    FROM tournament_entries te
    JOIN profiles p ON p.profile_id = te.profile_id
    WHERE te.tournament_id = ?
      AND te.team_id IN (?, ?)
      AND te.status = 'finalist'
      AND p.profile_kind = 'human'
      AND NOT EXISTS (
        SELECT 1
        FROM tournament_matches sm
        JOIN tournament_rounds sr ON sr.round_id = sm.round_id
        WHERE sm.tournament_id = te.tournament_id
          AND sr.round_type = 'semifinal'
          AND sm.status = 'completed'
          AND sm.winner_team_id = te.team_id
          AND EXISTS (
            SELECT 1
            FROM tournament_semifinal_result_acknowledgements ack
            WHERE ack.tournament_id = te.tournament_id
              AND ack.semifinal_match_id = sm.match_id
              AND ack.profile_id = te.profile_id
          )
      );
  `)

  const selectEntryForProfileStatement = prepare(`
    SELECT entry_id, team_id, status
    FROM tournament_entries
    WHERE tournament_id = ? AND profile_id = ?
    LIMIT 1;
  `)

  const ensureAttendanceStartedStatement = prepare(`
    UPDATE tournament_matches
    SET attendance_started_at = COALESCE(attendance_started_at, ?),
        attendance_deadline_at = COALESCE(attendance_deadline_at, ?),
        no_show_deadline_at = COALESCE(no_show_deadline_at, ?),
        deadline_kind = COALESCE(deadline_kind, ?),
        attendance_revision = attendance_revision + 1
    WHERE match_id = ?
      AND room_id IS NOT NULL
      AND status = 'awaiting_players'
      AND attendance_started_at IS NULL;
  `)

  const resolveAllPresentStatement = prepare(`
    UPDATE tournament_matches
    SET status = 'countdown',
        attendance_resolved_at = COALESCE(attendance_resolved_at, ?),
        attendance_resolution_kind = 'all_present',
        game_start_at = COALESCE(game_start_at, ?),
        attendance_revision = attendance_revision + 1
    WHERE match_id = ?
      AND status = 'awaiting_players'
      AND attendance_resolution_kind IS NULL;
  `)

  const resolveBotsStatement = prepare(`
    UPDATE tournament_matches
    SET status = 'countdown',
        attendance_resolved_at = COALESCE(attendance_resolved_at, ?),
        attendance_resolution_kind = 'bots_inserted',
        game_start_at = COALESCE(game_start_at, ?),
        attendance_revision = attendance_revision + 1
    WHERE match_id = ?
      AND status = 'awaiting_players'
      AND attendance_resolution_kind IS NULL;
  `)

  const resolveWalkoverStatement = prepare(`
    UPDATE tournament_matches
    SET status = 'completed',
        result_kind = 'walkover',
        winner_team_id = ?,
        walkover_reason = ?,
        missing_profile_ids = ?,
        completed_at = COALESCE(completed_at, ?),
        attendance_resolved_at = COALESCE(attendance_resolved_at, ?),
        attendance_resolution_kind = 'walkover',
        attendance_revision = attendance_revision + 1
    WHERE match_id = ?
      AND status = 'awaiting_players'
      AND attendance_resolution_kind IS NULL
      AND (winner_team_id IS NULL OR winner_team_id = ?);
  `)

  const markMatchInProgressStatement = prepare(`
    UPDATE tournament_matches
    SET status = 'in_progress', started_at = COALESCE(started_at, ?)
    WHERE match_id = ?
      AND room_id = ?
      AND status = 'countdown';
  `)

  const completeMatchStatement = prepare(`
    UPDATE tournament_matches
    SET status = 'completed',
        result_kind = ?,
        winner_team_id = ?,
        walkover_reason = NULL,
        missing_profile_ids = NULL,
        final_score_team_a = ?,
        final_score_team_b = ?,
        completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
    WHERE match_id = ?
      AND status != 'completed'
      AND (winner_team_id IS NULL OR winner_team_id = ?);
  `)

  // Общ брой мачове, зачислени за даден round_type (независимо от статус) —
  // ползва се за да разберем дали кръгът вече Е генериран (за да не се
  // опитаме да го генерираме повторно) и дали е напълно завършен.
  const countMatchesForRoundTypeStatement = prepare(`
    SELECT COUNT(*) as count
    FROM tournament_matches tm
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ? AND tr.round_type = ?;
  `)

  const insertReplacementStatement = prepare(`
    INSERT INTO tournament_match_no_show_replacements (
      replacement_id, tournament_id, match_id, room_id, assigned_profile_id,
      assigned_seat, status, reconnect_token
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)
    ON CONFLICT(match_id, assigned_profile_id) DO NOTHING;
  `)

  const selectReplacementsForMatchStatement = prepare(`
    SELECT replacement_id, tournament_id, match_id, room_id, assigned_profile_id,
           assigned_seat, status, reconnect_token, inserted_at,
           takeover_requested_at, takeover_completed_at
    FROM tournament_match_no_show_replacements
    WHERE match_id = ?
    ORDER BY inserted_at ASC;
  `)

  const selectReplacementForTakeoverStatement = prepare(`
    SELECT replacement_id, tournament_id, match_id, room_id, assigned_profile_id,
           assigned_seat, status, reconnect_token, inserted_at,
           takeover_requested_at, takeover_completed_at
    FROM tournament_match_no_show_replacements
    WHERE room_id = ? AND assigned_profile_id = ? AND reconnect_token = ?
    LIMIT 1;
  `)

  const markReplacementPendingStatement = prepare(`
    UPDATE tournament_match_no_show_replacements
    SET status = 'takeover_pending',
        takeover_requested_at = COALESCE(takeover_requested_at, CURRENT_TIMESTAMP)
    WHERE replacement_id = ?
      AND status = 'active';
  `)

  const countActiveReplacementsForMatchStatement = prepare(`
    SELECT COUNT(*) as count
    FROM tournament_match_no_show_replacements
    WHERE match_id = ?;
  `)

  const updateTournamentStatusStatement = prepare(`
    UPDATE tournaments
    SET status = ?, updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND status = ?;
  `)

  const insertFinalRoundStatement = prepare(`
    INSERT INTO tournament_rounds (round_id, tournament_id, round_type, round_index)
    VALUES (?, ?, 'final', 1)
    ON CONFLICT(tournament_id, round_type, round_index) DO NOTHING;
  `)

  const selectFinalRoundStatement = prepare(`
    SELECT round_id
    FROM tournament_rounds
    WHERE tournament_id = ? AND round_type = 'final' AND round_index = 1
    LIMIT 1;
  `)

  const insertFinalMatchStatement = prepare(`
    INSERT INTO tournament_matches (
      match_id, tournament_id, round_id, room_id, team_a_id, team_b_id,
      status, no_show_deadline_at
    ) VALUES (?, ?, ?, NULL, ?, ?, 'awaiting_players', NULL);
  `)

  // Generic версии за средните bracket кръгове (round_of_16 -> quarterfinal,
  // quarterfinal -> semifinal) — round_type/round_index са bind параметри,
  // за разлика от insertFinalRoundStatement/selectFinalRoundStatement, които
  // остават хардкоднати за 'final'/1 (финалът винаги е round_index=1,
  // независимо от bracket размера — не е "различен" случай за generalize).
  const insertNextRoundStatement = prepare(`
    INSERT INTO tournament_rounds (round_id, tournament_id, round_type, round_index)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(tournament_id, round_type, round_index) DO NOTHING;
  `)

  const selectNextRoundIdStatement = prepare(`
    SELECT round_id
    FROM tournament_rounds
    WHERE tournament_id = ? AND round_type = ? AND round_index = ?
    LIMIT 1;
  `)

  const selectMatchesForRoundTypeStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ? AND tr.round_type = ?
    ORDER BY tr.round_index ASC;
  `)

  // Елиминира отбори, които НЕ продължават към следващия кръг (загубили в
  // средните rounds — round_of_16/quarterfinal — трябва да станат eliminated
  // веднага, не да чакат до финала, за разлика от предишната 4-отборна
  // логика, където единствената elimination точка беше финалът).
  const updateRoundLosersEliminatedTeamsStatement = prepare(`
    UPDATE tournament_teams
    SET status = 'eliminated', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id = ? AND status IN ('locked', 'finalist');
  `)

  const updateRoundLosersEliminatedEntriesStatement = prepare(`
    UPDATE tournament_entries
    SET status = 'eliminated', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id = ? AND status = 'confirmed';
  `)

  const selectFinalMatchStatement = prepare(`
    SELECT ${matchSelectColumns}
    FROM tournament_matches tm
    JOIN tournaments t ON t.tournament_id = tm.tournament_id
    JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ?
      AND tr.round_type = 'final'
      AND tr.round_index = 1
    LIMIT 1;
  `)

  const updateFinalistTeamsStatement = prepare(`
    UPDATE tournament_teams
    SET status = 'finalist', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id IN (?, ?) AND status IN ('locked', 'finalist');
  `)

  const updateEliminatedTeamsStatement = prepare(`
    UPDATE tournament_teams
    SET status = 'eliminated', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ?
      AND team_id NOT IN (?, ?)
      AND status IN ('locked', 'finalist');
  `)

  const updateFinalistEntriesStatement = prepare(`
    UPDATE tournament_entries
    SET status = 'finalist', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id IN (?, ?) AND status = 'confirmed';
  `)

  const updateEliminatedEntriesStatement = prepare(`
    UPDATE tournament_entries
    SET status = 'eliminated', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ?
      AND team_id NOT IN (?, ?)
      AND status = 'confirmed';
  `)

  const updateChampionTeamStatement = prepare(`
    UPDATE tournament_teams
    SET status = 'champion', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id = ? AND status IN ('finalist', 'champion');
  `)

  const updateRunnerUpTeamStatement = prepare(`
    UPDATE tournament_teams
    SET status = 'finalist', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id = ? AND status IN ('finalist', 'locked');
  `)

  const updateChampionEntriesStatement = prepare(`
    UPDATE tournament_entries
    SET status = 'champion', updated_at = CURRENT_TIMESTAMP
    WHERE tournament_id = ? AND team_id = ? AND status IN ('finalist', 'champion');
  `)

  const insertEventStatement = prepare(`
    INSERT INTO tournament_events (
      event_id, tournament_id, event_type, actor_profile_id, actor_role, payload_json
    ) VALUES (?, ?, ?, NULL, 'system', ?);
  `)

  let intervalId: ReturnType<typeof globalThis.setInterval> | null = null
  let stopped = false
  let inFlight = false
  let lastTickAt: string | null = null
  let lastSuccessAt: string | null = null
  let lastError: string | null = null
  let processedLastTick = 0
  let createdRoomsLastTick = 0
  let recoveredRoomsLastTick = 0
  let attendanceMatchesTracked = 0
  let attendanceResolvedLastTick = 0
  let walkoversLastTick = 0
  let botFillMatchesLastTick = 0
  let gameStartsLastTick = 0
  let takeoversLastTick = 0
  let settlementAttemptsLastTick = 0
  let tournamentsSettledLastTick = 0
  let settlementPendingLastTick = false
  let recoveryActionsLastTick = 0
  // Последно изпратен live score per match_id — само in-memory (не се
  // persist-ва, виж §2 в task spec-а: "DB не е задължително да persist-ва
  // всеки междинен резултат"). Reset-ва се естествено при server restart;
  // след restart чакащите клиенти получават текущия резултат чрез detail
  // fetch (final_score_* остава null докато мачът тече — snapshot-ът пита
  // самата активна room state directно, виж createTournamentDetailSnapshot
  // reconnect flow-a на клиента), не чрез този push механизъм.
  const lastNotifiedFeederScoreByMatchId = new Map<string, string>()

  // ─── Read scope (performance audit Phase 1A) ─────────────────────────────
  // Живее САМО по време на едно синхронно извикване (runTick или legacy
  // getAssignmentForProfile) и се изхвърля след него — затова няма
  // cross-tick staleness. В рамките на scope-а:
  //  - team entries: coordinator-ът сменя само status-а между
  //    confirmed/finalist/champion/eliminated, всички включени в
  //    selectEntriesForTeamStatement → множеството и редът не се променят;
  //  - профили: coordinator-ът не пише в profiles;
  //  - replacement данни: инвалидират се при всеки replacement запис.
  type ReadScope = {
    teamEntries: Map<string, TeamEntryRow[]>
    seatAssignments: Map<string, SeatAssignment[]>
    profiles: Map<ProfileId, PublicProfile | null>
    unresolvedReplacementProfiles: Map<string, Set<string>>
    replacementsByMatch: Map<string, ReplacementRow[]>
  }
  let readScope: ReadScope | null = null

  function withReadScope<T>(fn: () => T): T {
    if (readScope !== null) return fn()
    readScope = {
      teamEntries: new Map(),
      seatAssignments: new Map(),
      profiles: new Map(),
      unresolvedReplacementProfiles: new Map(),
      replacementsByMatch: new Map(),
    }
    try {
      return fn()
    } finally {
      readScope = null
    }
  }

  function invalidateReplacementReads(): void {
    if (readScope === null) return
    readScope.unresolvedReplacementProfiles.clear()
    readScope.replacementsByMatch.clear()
  }

  // ─── Tick metrics (performance audit Phase 0) ────────────────────────────
  const tickCounters = {
    commitRooms: 0,
    commitRoomMs: 0,
    skippedUnchangedCommits: 0,
    skippedDuplicateCommits: 0,
    profileLookups: 0,
    profileBatchLookups: 0,
    notifyAssignments: 0,
  }
  let lastTickMetrics: TournamentCoordinatorTickMetrics | null = null

  function resetTickCounters(): void {
    tickCounters.commitRooms = 0
    tickCounters.commitRoomMs = 0
    tickCounters.skippedUnchangedCommits = 0
    tickCounters.skippedDuplicateCommits = 0
    tickCounters.profileLookups = 0
    tickCounters.profileBatchLookups = 0
    tickCounters.notifyAssignments = 0
  }

  // Етап 10.4: какво е commit-нато за всяка стая в ТЕКУЩИЯ tick (null извън
  // tick) — турнирното съдържание (без времевите полета) и самата записана
  // стая. Служи само за разпознаване на доказан дубликат в същия tick.
  let tickCommittedViews: Map<string, { room: ServerRoom; signature: string }> | null = null
  // Етап 3: заетостта в други игри се чете на заявка (Свара/Домино — по SQL), затова
  // в рамките на един tick се пази; чисти се при всяко освобождаване и в края на tick.
  let tickBusyCache: Map<string, 'free' | 'busy' | 'unknown'> | null = null

  function commitRoom(room: ServerRoom): void {
    const startedAt = performance.now()
    try {
      deps.commitRoom(room)
    } finally {
      tickCounters.commitRooms += 1
      tickCounters.commitRoomMs += performance.now() - startedAt
    }
    if (tickCommittedViews !== null) {
      const stored = room.status === 'finished' ? null : deps.getRoom(room.id)
      if (stored === null) tickCommittedViews.delete(room.id)
      else tickCommittedViews.set(room.id, { room: stored, signature: tournamentViewSignature(room) })
    }
  }

  // ─── Profile → assignment index (performance audit Phase 1A) ─────────────
  // Чисто ускорение за getAssignmentForProfile: всеки hit се валидира срещу
  // свеж DB ред (selectRunnableMatchForProfileStatement + selectMatchById),
  // всеки miss/несъответствие пада към legacy scan-а. Попълва се от
  // notifyAssignments (всеки runnable мач на всеки tick + inline при
  // създаване на стая) и се подменя изцяло в края на успешен пълен tick.
  type IndexedAssignment = {
    tournamentId: TournamentId
    matchId: TournamentMatchId
    seat: Seat
    teamId: TournamentTeamId
    partnerProfileId: ProfileId
    opponentTeamId: TournamentTeamId
  }
  let assignmentIndex = new Map<ProfileId, IndexedAssignment>()
  let nextAssignmentIndex: Map<ProfileId, IndexedAssignment> | null = null
  // false до първия успешен ПЪЛЕН tick (start() го пуска веднага при
  // boot, преди httpServer.listen) — дотогава getAssignmentForProfile
  // ползва само legacy scan-а (вкл. неговия room recovery fallback).
  let assignmentIndexWarm = false

  function indexAssignment(profileId: ProfileId, entry: IndexedAssignment): void {
    assignmentIndex.set(profileId, entry)
    nextAssignmentIndex?.set(profileId, entry)
  }

  function removeIndexedAssignmentsForMatch(matchId: string): void {
    for (const [profileId, entry] of assignmentIndex) {
      if (entry.matchId === matchId) assignmentIndex.delete(profileId)
    }
  }

  function appendEvent(
    tournamentId: TournamentId,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    insertEventStatement.run(randomUUID(), tournamentId, eventType, JSON.stringify(payload))
  }

  // Read-only viewer сигнал (виж onMatchesChanged в deps) — никога не хвърля.
  function notifyMatchesChanged(tournamentId: TournamentId): void {
    try {
      deps.onMatchesChanged?.(tournamentId)
    } catch {
      // информативен hook — никога не влияе на tournament логиката
    }
  }

  function getTeamEntries(tournamentId: TournamentId, teamId: TournamentTeamId): TeamEntryRow[] {
    const cacheKey = `${tournamentId}:${teamId}`
    const cached = readScope?.teamEntries.get(cacheKey)
    if (cached !== undefined) return cached
    const entries = sortTeamEntries(
      selectEntriesForTeamStatement.all(tournamentId, teamId) as TeamEntryRow[],
    )
    readScope?.teamEntries.set(cacheKey, entries)
    return entries
  }

  function getProfile(profileId: ProfileId): PublicProfile | null {
    if (readScope !== null && readScope.profiles.has(profileId)) {
      return readScope.profiles.get(profileId) ?? null
    }
    tickCounters.profileLookups += 1
    const profile = deps.getPublicProfile(profileId)
    readScope?.profiles.set(profileId, profile)
    return profile
  }

  // L2 prefetch — един batch SELECT за всички участници в подадените мачове
  // (вместо по 2 заявки на профил). Само попълва read scope-а; профили,
  // които batch-ът не върне, остават непопълнени и минават през
  // getPublicProfile (точно legacy поведението, вкл. null → throw).
  function prefetchMatchParticipants(matches: MatchRow[]): void {
    if (readScope === null || deps.getPublicProfiles === undefined) return
    const missing: ProfileId[] = []
    for (const match of matches) {
      for (const teamId of [match.team_a_id, match.team_b_id]) {
        for (const entry of getTeamEntries(match.tournament_id, teamId)) {
          if (!readScope.profiles.has(entry.profile_id)) missing.push(entry.profile_id)
        }
      }
    }
    if (missing.length === 0) return
    tickCounters.profileBatchLookups += 1
    const profiles = deps.getPublicProfiles(missing)
    for (const [profileId, profile] of profiles) {
      readScope.profiles.set(profileId, profile)
    }
  }

  function getSeatAssignments(match: MatchRow): SeatAssignment[] {
    const cacheKey = `${match.match_id}:${match.team_a_id}:${match.team_b_id}`
    const cached = readScope?.seatAssignments.get(cacheKey)
    if (cached !== undefined) return cached
    const assignments = computeSeatAssignments(match)
    readScope?.seatAssignments.set(cacheKey, assignments)
    return assignments
  }

  function computeSeatAssignments(match: MatchRow): SeatAssignment[] {
    const teamAEntries = getTeamEntries(match.tournament_id, match.team_a_id)
    const teamBEntries = getTeamEntries(match.tournament_id, match.team_b_id)
    if (teamAEntries.length !== 2 || teamBEntries.length !== 2) {
      throw new Error(
        `Tournament match has invalid team sizes match=${match.match_id} teamA=${teamAEntries.length} teamB=${teamBEntries.length}`,
      )
    }

    const seatPlans: Array<{ seat: Seat; entry: TeamEntryRow; team: Team; teamId: string; opponentTeamId: string; partnerEntry: TeamEntryRow }> = [
      { seat: SERVER_TEAM_A_SEATS[0]!, entry: teamAEntries[0]!, team: 'A', teamId: match.team_a_id, opponentTeamId: match.team_b_id, partnerEntry: teamAEntries[1]! },
      { seat: SERVER_TEAM_A_SEATS[1]!, entry: teamAEntries[1]!, team: 'A', teamId: match.team_a_id, opponentTeamId: match.team_b_id, partnerEntry: teamAEntries[0]! },
      { seat: SERVER_TEAM_B_SEATS[0]!, entry: teamBEntries[0]!, team: 'B', teamId: match.team_b_id, opponentTeamId: match.team_a_id, partnerEntry: teamBEntries[1]! },
      { seat: SERVER_TEAM_B_SEATS[1]!, entry: teamBEntries[1]!, team: 'B', teamId: match.team_b_id, opponentTeamId: match.team_a_id, partnerEntry: teamBEntries[0]! },
    ]

    return seatPlans.map((plan) => {
      const publicProfile = getProfile(plan.entry.profile_id)
      if (publicProfile === null) {
        throw new Error(`Tournament participant profile missing profile=${plan.entry.profile_id}`)
      }
      return {
        seat: plan.seat,
        team: plan.team,
        teamId: plan.teamId,
        opponentTeamId: plan.opponentTeamId,
        profileId: plan.entry.profile_id,
        partnerProfileId: plan.partnerEntry.profile_id,
        publicProfile,
      }
    })
  }

  function buildRoom(match: MatchRow, roomId: string): ServerRoom {
    let room = createServerRoom({
      roomId,
      config: {
        allowBots: false,
        isPrivate: true,
        joinCode: null,
        stakeAmount: 0,
        targetScore: 151,
        isTournamentMatchOrigin: true,
        tournamentId: match.tournament_id,
        tournamentMatchId: match.match_id,
        tournamentRoundType: match.round_type as TournamentRoundType,
      },
    })

    for (const assignment of getSeatAssignments(match)) {
      room = seatParticipantInRoom(
        room,
        assignment.seat,
        createHumanParticipant({
          connectionId: null,
          identity: {
            profileId: assignment.profileId,
            displayName: assignment.publicProfile.displayName,
            avatarUrl: assignment.publicProfile.avatarUrl,
            level: assignment.publicProfile.level,
            rankTitle: assignment.publicProfile.rankTitle,
            skillRating: assignment.publicProfile.skillRating ?? null,
            gender: assignment.publicProfile.gender ?? null,
          },
          publicProfile: assignment.publicProfile,
        }),
      )
    }

    return refreshTournamentRoomSnapshot(match, room)
  }

  function getReconnectToken(room: ServerRoom, seat: Seat): string | null {
    const participant = room.seats[seat].participant
    if (participant?.kind === 'human') return participant.reconnectToken
    const replacement = participant?.kind === 'bot'
      ? participant.tournamentNoShowReplacement
      : null
    if (!replacement) return null
    const rows = getReplacementsForMatch(replacement.matchId)
    return rows.find((row) => row.assigned_seat === seat)?.reconnect_token ?? null
  }

  function getReplacementsForMatch(matchId: string): ReplacementRow[] {
    const cached = readScope?.replacementsByMatch.get(matchId)
    if (cached !== undefined) return cached
    const rows = selectReplacementsForMatchStatement.all(matchId) as ReplacementRow[]
    readScope?.replacementsByMatch.set(matchId, rows)
    return rows
  }

  function toAssignment(
    match: MatchRow,
    room: ServerRoom,
    seatAssignment: Pick<SeatAssignment, 'seat' | 'teamId' | 'partnerProfileId' | 'opponentTeamId'>,
  ): TournamentMatchAssignment {
    return {
      tournamentId: match.tournament_id,
      tournamentName: match.tournament_name,
      matchId: match.match_id,
      roomId: room.id,
      roundType: match.round_type as TournamentRoundType,
      seat: seatAssignment.seat,
      teamId: seatAssignment.teamId,
      partnerProfileId: seatAssignment.partnerProfileId,
      opponentTeamId: seatAssignment.opponentTeamId,
      reconnectToken: getReconnectToken(room, seatAssignment.seat),
      deadlineKind: match.deadline_kind,
      attendanceDeadlineAt: match.attendance_deadline_at,
      gameStartAt: match.game_start_at,
      matchStatus: toAssignmentMatchStatus(match.status),
    }
  }

  function createAssignments(match: MatchRow, room: ServerRoom): TournamentMatchAssignment[] {
    return getSeatAssignments(match).map((assignment) => toAssignment(match, room, assignment))
  }

  // createAssignments се вика само за runnable (не completed) мачове (виж
  // selectRunnableMatchesStatement/getAssignmentForProfile), затова тесният
  // union по-долу покрива всичко реално достижимо тук; 'awaiting_players' е
  // fallback за легаси/неочакван статус вместо throw, за да не счупи
  // destination resolver-а на клиента при неочакван edge case.
  function toAssignmentMatchStatus(status: string): 'awaiting_players' | 'countdown' | 'in_progress' {
    if (status === 'countdown') return 'countdown'
    if (status === 'in_progress') return 'in_progress'
    return 'awaiting_players'
  }

  function notifyAssignments(match: MatchRow, room: ServerRoom): void {
    const seatAssignments = getSeatAssignments(match)
    for (const seatAssignment of seatAssignments) {
      indexAssignment(seatAssignment.profileId, {
        tournamentId: match.tournament_id as TournamentId,
        matchId: match.match_id as TournamentMatchId,
        seat: seatAssignment.seat,
        teamId: seatAssignment.teamId,
        partnerProfileId: seatAssignment.partnerProfileId,
        opponentTeamId: seatAssignment.opponentTeamId,
      })
    }
    for (const assignment of createAssignments(match, room)) {
      const profileId = seatAssignments.find((item) => item.seat === assignment.seat)?.profileId
      if (profileId !== undefined) {
        tickCounters.notifyAssignments += 1
        deps.notifyAssignment(profileId, assignment)
      }
    }
  }

  // Presence за attendance-resolution целите (§"PRESENCE SEMANTICS" в task
  // spec-а) — project-wide "профилът е логнат някъде", НЕ room/seat-scoped
  // isConnectionAttached. Играч се брои "явил се" веднага щом има активна
  // сесия някъде (multi-tab включително), независимо дали в момента гледа
  // точно този room/tab — сървърът/клиентът-а автоматично route-ват
  // presence-way-farer-а към attendance екрана (виж §"OFFLINE USER ВЛИЗА
  // ПО ВРЕМЕ НА 3-MINUTE WINDOW"), не обратното.
  //
  // КРИТИЧНО (§"ONLINE !== RECLAIMED" във второто допълнение): online
  // connection САМО ПО СЕБЕ СИ не е доказателство, че играч, който вече е
  // бил bot-replaced в ПРЕДИШЕН match на СЪЩИЯ турнир, лично се е върнал.
  // Ако X login-не (isProfileOnline=true), но никога не е натиснал "Поеми
  // играта" (hasUnresolvedBotReplacement все още true), той НЕ бива да се
  // брои за present в следващия match — бот трябва да продължи да пази
  // мястото му (§"BOT CONTINUITY ACROSS ROUNDS"). Само СЛЕД authoritative
  // resolve (gameplay reclaim ЧРЕЗ tryTakeoverNoShowBot, ИЛИ STATE A/B
  // acknowledge ЧРЕЗ acknowledgeTournamentBotReplacementReturn) редът се
  // маркира 'completed' и presence отново разчита само на isProfileOnline.
  // Етап 3: заетост в КОЯТО И ДА Е друга обикновена игра (Белот мач, чакаща маса/
  // опашка, Човече, Свара, Домино). Само освободен профил е „наличен“.
  function getOrdinaryGameOccupancy(profileId: ProfileId, tournamentRoomId: string): 'free' | 'busy' | 'unknown' {
    const key = `${profileId}|${tournamentRoomId}`
    const cached = tickBusyCache?.get(key)
    if (cached !== undefined) return cached
    let occupancy: 'free' | 'busy' | 'unknown'
    if (deps.isProfileBusyInOtherBelotMatch?.(profileId, tournamentRoomId) === true) {
      occupancy = 'busy'
    } else if (deps.getProfileOrdinaryGameOccupancy !== undefined) {
      occupancy = deps.getProfileOrdinaryGameOccupancy(profileId, tournamentRoomId)
    } else {
      occupancy = deps.isProfileBusyInOtherGame?.(profileId, tournamentRoomId) === true ? 'busy' : 'free'
    }
    tickBusyCache?.set(key, occupancy)
    return occupancy
  }

  // Гейтът е fail-closed: само доказано свободен профил е „наличен“.
  function isBusyInOrdinaryGame(profileId: ProfileId, tournamentRoomId: string): boolean {
    return getOrdinaryGameOccupancy(profileId, tournamentRoomId) !== 'free'
  }

  // Етап 5: точното състояние за екрана за изчакване. 'online' ⇔ на линия И доказано
  // свободен — точно условието на зеления статус/таймера (getPresentSeats го
  // допълва само с bot-replacement continuity, която не е мрежово присъствие).
  function getRosterPresence(profileId: ProfileId, tournamentRoomId: string): TournamentRosterPresence {
    if (!deps.isProfileOnline(profileId)) return 'offline'
    const occupancy = getOrdinaryGameOccupancy(profileId, tournamentRoomId)
    if (occupancy === 'busy') return 'in_other_game'
    if (occupancy === 'unknown') return 'unknown'
    return 'online'
  }

  function getPresentSeats(match: MatchRow, room: ServerRoom): Set<Seat> {
    const present = new Set<Seat>()
    for (const assignment of getSeatAssignments(match)) {
      if (
        deps.isProfileOnline(assignment.profileId) &&
        !isBusyInOrdinaryGame(assignment.profileId, room.id) &&
        !hasUnresolvedBotReplacement(match.tournament_id as TournamentId, assignment.profileId)
      ) {
        present.add(assignment.seat)
      }
    }
    return present
  }

  function getMissingAssignments(match: MatchRow, room: ServerRoom): SeatAssignment[] {
    const present = getPresentSeats(match, room)
    return getSeatAssignments(match).filter((assignment) => !present.has(assignment.seat))
  }

  // Чист network presence (§"ONLINE != PERSONALLY PRESENT / RECLAIMED" в
  // третото допълнение) — за разлика от getPresentSeats (personallyPresent,
  // ползван ИЗКЛЮЧИТЕЛНО за attendance resolution decision-и — дали да
  // resolve-нем all_present/early transition), този reflect-ва само реалната
  // WS connection presence, БЕЗ да се пресича с hasUnresolvedBotReplacement.
  // Играч, който е login-нат, но все още не е натиснал "Поеми играта",
  // трябва визуално да остане "Онлайн" (истината за connection-а му), докато
  // bot continuity-то (personallyPresent=false) продължава да важи отделно
  // за самата attendance логика. Reuse на СЪЩИЯ deps.isProfileOnline — не
  // дублира project-wide connection logic, само не го смесва с replacement
  // lifecycle-а.
  function getRosterPresenceBySeat(match: MatchRow, room: ServerRoom): Map<Seat, TournamentRosterPresence> {
    const bySeat = new Map<Seat, TournamentRosterPresence>()
    for (const assignment of getSeatAssignments(match)) {
      bySeat.set(assignment.seat, getRosterPresence(assignment.profileId, room.id))
    }
    return bySeat
  }

  function createAttendanceSnapshot(match: MatchRow, room: ServerRoom): TournamentAttendanceSnapshot {
    const nowIso = utcNow()
    const missing = getMissingAssignments(match, room).map(createPlayerSummary)
    // §"ONLINE != PERSONALLY PRESENT / RECLAIMED" в третото допълнение —
    // roster-ният "Онлайн/Офлайн" UI индикатор трябва да reflect-ва чиста
    // network presence (getOnlineSeats), НЕ attendance-resolution
    // personallyPresent (getPresentSeats, който изключва unresolved-replacement
    // профили). Иначе играч, който реално е login-нат, но още не е
    // reclaim-нал bot mястото си от предишен round, би се показал грешно
    // като "Офлайн" на другите играчи.
    const presenceBySeat = getRosterPresenceBySeat(match, room)
    const roster: TournamentAttendanceSnapshot['roster'] = getSeatAssignments(match).map((assignment) => {
      const presence = presenceBySeat.get(assignment.seat) ?? 'unknown'
      return {
        ...createPlayerSummary(assignment),
        isOnline: presence === 'online',
        presence,
      }
    })
    const state =
      match.status === 'completed'
        ? 'completed'
        : match.status === 'in_progress'
          ? 'started'
          : match.status === 'countdown'
            ? 'countdown'
            : match.attendance_resolution_kind !== null
              ? 'resolved'
              : 'waiting'
    const deadlineAt = match.attendance_deadline_at ?? match.no_show_deadline_at
    const gameStartAt = match.game_start_at
    const winnerTeamId = match.winner_team_id
    const loserTeamId =
      winnerTeamId === null
        ? null
        : winnerTeamId === match.team_a_id
          ? match.team_b_id
          : match.team_a_id

    return {
      state,
      serverNow: nowIso,
      deadlineAt,
      secondsRemaining: deadlineAt === null ? 0 : Math.max(0, Math.ceil((Date.parse(deadlineAt) - Date.parse(nowIso)) / 1000)),
      missingPlayers: missing,
      missingByTeam: {
        A: missing.filter((player) => player.team === 'A'),
        B: missing.filter((player) => player.team === 'B'),
      },
      roster,
      resolutionKind: match.attendance_resolution_kind,
      gameStartAt,
      startSecondsRemaining: gameStartAt === null ? 0 : Math.max(0, Math.ceil((Date.parse(gameStartAt) - Date.parse(nowIso)) / 1000)),
      walkover: match.result_kind === 'walkover' && winnerTeamId !== null && loserTeamId !== null && match.completed_at !== null
        ? {
            winnerTeamId,
            loserTeamId,
            reason: 'one_team_missing_players',
            completedAt: dbDateToUtc(match.completed_at),
          }
        : null,
    }
  }

  function createReplacementSnapshots(match: MatchRow, room: ServerRoom): TournamentBotReplacementSnapshot[] {
    const assignments = getSeatAssignments(match)
    const replacements = getReplacementsForMatch(match.match_id)
    return replacements.map((replacement) => {
      const assignment = assignments.find((item) => item.seat === replacement.assigned_seat)
      const summary = assignment !== undefined
        ? createPlayerSummary(assignment)
        : {
            seat: replacement.assigned_seat,
            team: getTeamBySeat(replacement.assigned_seat),
            displayName: 'Играч',
            avatarUrl: null,
          }
      const participant = room.seats[replacement.assigned_seat].participant
      return {
        seat: replacement.assigned_seat,
        replacedPlayer: summary,
        takeoverAvailableForMe: replacement.status !== 'completed',
        takeoverPending: replacement.status === 'takeover_pending',
        takeoverCompleted: replacement.status === 'completed',
        replacementActive: participant?.kind === 'bot' && replacement.status !== 'completed',
      }
    })
  }

  function addBanner(room: ServerRoom, banner: Omit<TournamentRoomBannerSnapshot, 'expiresAt'>): ServerRoom {
    const existing = room.config.tournamentBanners ?? []
    if (existing.some((item) => item.id === banner.id)) return room
    const expiresAt = addMsIso(banner.createdAt, BANNER_TTL_MS)
    return {
      ...room,
      config: {
        ...room.config,
        tournamentBanners: [...existing, { ...banner, expiresAt }],
      },
    }
  }

  function refreshTournamentRoomSnapshot(match: MatchRow, room: ServerRoom): ServerRoom {
    const now = Date.now()
    const banners = (room.config.tournamentBanners ?? []).filter((banner) => Date.parse(banner.expiresAt) > now)
    return {
      ...room,
      updatedAt: now,
      config: {
        ...room.config,
        tournamentAttendance: createAttendanceSnapshot(match, room),
        tournamentBotReplacements: createReplacementSnapshots(match, room),
        tournamentBanners: banners,
      },
    }
  }

  function commitSnapshot(match: MatchRow, room: ServerRoom): ServerRoom {
    const refreshed = refreshTournamentRoomSnapshot(match, room)
    commitRoom(refreshed)
    return refreshed
  }

  // Signature на tournament-специфичните полета, които refreshTournamentRoomSnapshot
  // пише в room.config — БЕЗ чисто времевите (serverNow, secondsRemaining,
  // startSecondsRemaining), които вече се изчисляват при изпращане на
  // snapshot-а (createRoomSnapshotMessage). Еднакъв signature = commit-ът би
  // сменил само тези времеви полета + updatedAt.
  function tournamentViewSignature(room: ServerRoom): string {
    const attendance = room.config.tournamentAttendance ?? null
    return JSON.stringify([
      attendance === null
        ? null
        : { ...attendance, serverNow: null, secondsRemaining: null, startSecondsRemaining: null },
      room.config.tournamentBotReplacements ?? null,
      room.config.tournamentBanners ?? null,
    ])
  }

  // Phase 1A: за мач в 'in_progress' commit (persist + broadcast + revision
  // bump) се прави само ако tournament view-то реално се е променило
  // (presence/roster, replacements, banners). Всички останали статуси
  // запазват досегашното безусловно commitSnapshot поведение (Phase 1C).
  function commitSnapshotUnlessUnchangedInProgress(match: MatchRow, room: ServerRoom): ServerRoom {
    const refreshed = refreshTournamentRoomSnapshot(match, room)
    if (match.status === 'in_progress' && tournamentViewSignature(refreshed) === tournamentViewSignature(room)) {
      tickCounters.skippedUnchangedCommits += 1
      return room
    }
    commitRoom(refreshed)
    return refreshed
  }

  // Затваря runtime стаята на completed турнирен мач (walkover или нормално
  // изигран, виж resolveAttendance/onTournamentRoomCompleted) — root cause
  // на production инцидента: ServerRoom.status никъде другаде в кодовата
  // база не се задава на 'finished', а shouldKeepRoomAlive третира ВСЯКА
  // турнирна стая с status !== 'finished' като "пази вечно", независимо от
  // резултата на мача. active_room_snapshots.upsertRoom също решава
  // is_active/deletion единствено по room.status. Затова тук изрично
  // маркираме и status, и game.phase като 'finished' ПРЕДИ commit, и веднага
  // след това извикваме deps.closeCompletedRoom — детерминирано, независимо
  // дали печелившият отбор все още е свързан (roomHasConnectedHumanParticipants
  // би върнал true и би отложил обичайния TTL-basiran reap инак).
  // Етап 10.4: периодичното обновяване на мач в чакане/обратно броене
  // (resolveAttendance / startResolvedMatchIfDue) идва веднага след commit-а на
  // ensureMatchRoom за СЪЩАТА стая в СЪЩИЯ tick. Пропуска се САМО ако:
  //  - стаята в runtime е точно обектът, записан от предишния commit в този tick
  //    (нищо друго не я е променило — игрово състояние, места, участници), И
  //  - турнирното съдържание (присъствие, ростер, замествания, банери — без
  //    serverNow/secondsRemaining/startSecondsRemaining) е идентично.
  // Тогава commit-ът би повторил същия запис и broadcast; периодичният commit на
  // tick-а (първият) остава, така че клиентите пак получават snapshot на всеки
  // tick (secondsRemaining се изчислява при изпращане). Всичко различно
  // (прехвърляне към countdown, ботове, ново игрово състояние) се commit-ва.
  function commitSnapshotUnlessDuplicateInTick(match: MatchRow, room: ServerRoom): ServerRoom {
    const refreshed = refreshTournamentRoomSnapshot(match, room)
    const recorded = tickCommittedViews?.get(room.id)
    if (recorded !== undefined && recorded.room === room && recorded.signature === tournamentViewSignature(refreshed)) {
      tickCounters.skippedDuplicateCommits += 1
      return room
    }
    commitRoom(refreshed)
    return refreshed
  }

  function finishTournamentRoom(match: MatchRow, room: ServerRoom): ServerRoom {
    const refreshed = refreshTournamentRoomSnapshot(match, room)
    return {
      ...refreshed,
      status: 'finished',
      game: {
        ...refreshed.game,
        phase: 'finished',
      },
    }
  }

  function closeCompletedTournamentRoom(match: MatchRow, room: ServerRoom): void {
    const finishedRoom = finishTournamentRoom(match, room)
    commitRoom(finishedRoom)
    deps.closeCompletedRoom(finishedRoom)
  }

  function ensureMatchRoom(match: MatchRow): 'created' | 'recovered' | 'existing' {
    let roomId = match.room_id
    let createdByThisTick = false
    if (roomId === null) {
      const candidateRoomId = randomUUID()
      const claimResult = claimRoomIdStatement.run(candidateRoomId, match.match_id)
      if (dbChanges(claimResult) > 0) {
        roomId = candidateRoomId
        match.room_id = roomId
        createdByThisTick = true
      } else {
        const current = selectMatchByIdStatement.get(match.match_id) as MatchRow | undefined
        if (current === undefined || current.room_id === null) {
          throw new Error(`Could not claim tournament match room match=${match.match_id}`)
        }
        roomId = current.room_id
        match = current
      }
    }

    const startIso = utcNow()
    const deadlineKind = getMatchDeadlineKind(match)
    // For round-transition matches, next_match_start_at (T0, set by
    // ensureNextMatchStartAtIfReady the moment the match first became
    // runnable) is the ONE authoritative deadline — attendance_deadline_at
    // must equal it exactly, not a freshly-computed "now + 20s" here. Any
    // divergence would create the "two different 20s clocks" the task spec
    // explicitly forbids (§2): the humans' presence window would end at a
    // different moment than the UI countdown they're shown. first_match
    // matches have no next_match_start_at gate (see
    // shouldDelayMatchForTransitionStart) and keep computing their own
    // deadline here, unchanged from before.
    const deadlineIso = deadlineKind === 'round_transition' && match.next_match_start_at !== null
      ? match.next_match_start_at
      : addMsIso(startIso, deadlineKind === 'first_match' ? ATTENDANCE_WAIT_MS_FIRST_MATCH : ATTENDANCE_WAIT_MS_ROUND_TRANSITION)
    if (match.attendance_started_at === null) {
      const result = ensureAttendanceStartedStatement.run(
        startIso,
        deadlineIso,
        deadlineIso,
        deadlineKind,
        match.match_id,
      )
      if (dbChanges(result) > 0) {
        match = selectMatchByIdStatement.get(match.match_id) as MatchRow
        appendEvent(match.tournament_id, 'tournament_attendance_started', {
          matchId: match.match_id,
          roundType: match.round_type,
          deadlineAt: match.attendance_deadline_at,
          deadlineKind,
        })
      }
    }

    const existingRoom = deps.getRoom(roomId)
    if (existingRoom !== null) {
      const room = commitSnapshotUnlessUnchangedInProgress(match, existingRoom)
      const ensureResult = deps.ensureRoomRuntime(room)
      if (!ensureResult.ok) {
        throw new Error(`No runtime capacity for tournament room=${roomId}: ${ensureResult.reason}`)
      }
      notifyAssignments(match, room)
      return 'existing'
    }

    const room = buildRoom(match, roomId)
    const ensureResult = deps.ensureRoomRuntime(room)
    if (!ensureResult.ok) {
      throw new Error(`No runtime capacity for tournament room=${room.id}: ${ensureResult.reason}`)
    }
    commitRoom(room)
    try {
      deps.onMatchRoomCreated?.(room)
    } catch (error) {
      logError('[tournament-coordinator] onMatchRoomCreated failed', error)
    }
    notifyAssignments(match, room)
    appendEvent(match.tournament_id, createdByThisTick ? 'tournament_match_room_created' : 'tournament_match_room_recovered', {
      matchId: match.match_id,
      roundType: match.round_type,
    })
    return createdByThisTick ? 'created' : 'recovered'
  }

  function ensureMatchRoomId(match: MatchRow): MatchRow {
    if (match.room_id !== null) return match
    const candidateRoomId = randomUUID()
    const claimResult = claimRoomIdStatement.run(candidateRoomId, match.match_id)
    if (dbChanges(claimResult) > 0) {
      return selectMatchByIdStatement.get(match.match_id) as MatchRow
    }
    const current = selectMatchByIdStatement.get(match.match_id) as MatchRow | undefined
    if (current === undefined || current.room_id === null) {
      throw new Error(`Could not claim tournament match room match=${match.match_id}`)
    }
    return current
  }

  // Generic replacement for the old final-only isFinalStartDue/
  // ensureFinalStartAtIfReady/shouldDelayFinalMatch trio (Phase 1 of the
  // unified inter-round flow — see task spec §1-4). Applies to EVERY
  // round-transition match (round_of_16->quarterfinal, quarterfinal->
  // semifinal, semifinal->final) uniformly — no round_type literal check
  // beyond excluding 'first_match' matches, which keep their own longer
  // attendance-collection window (ATTENDANCE_WAIT_MS_FIRST_MATCH) and never
  // go through this gate.
  //
  // Deliberately NOT gated on human-finalist acknowledgement (§4 in the task
  // spec: "ack остава запис, но НЕ blocking condition"). The old ack-gate
  // could stall an entire final indefinitely if a winning human finalist
  // went offline before acknowledging — no timeout existed for that wait.
  // The single safety condition that actually matters (THIS match's own two
  // feeders settled before advancing, not the whole round) is already
  // enforced structurally by ensureNextRound()'s per-bracket-slot readyPairs
  // gate upstream — by the time a match reaches 'awaiting_players' with
  // deadline_kind='round_transition', it could only have been created because
  // its own two immediate feeder matches were already complete (see
  // ensureNextRound's comment for the dependency-based, not whole-round,
  // eligibility rule).
  function isNextMatchStartDue(match: MatchRow): boolean {
    return match.next_match_start_at !== null &&
      Date.parse(match.next_match_start_at) <= Date.now()
  }

  // Writes next_match_start_at = now + ATTENDANCE_WAIT_MS_ROUND_TRANSITION
  // exactly once (COALESCE + "IS NULL" WHERE guard, see
  // updateNextMatchStartAtStatement) the first time a round-transition match
  // is observed in 'awaiting_players' with no next_match_start_at yet. T0 in
  // the task spec's T0->T4 lifecycle. Restart-safe: a coordinator restart
  // simply re-reads the already-persisted timestamp on the next tick instead
  // of re-computing it, so the countdown never resets.
  function ensureNextMatchStartAtIfReady(match: MatchRow): MatchRow {
    if (match.status !== 'awaiting_players') return match
    if (getMatchDeadlineKind(match) !== 'round_transition') return match
    let next = ensureMatchRoomId(match)
    if (next.next_match_start_at !== null) return next

    const conditionSatisfiedAt = utcNow()
    const nextMatchStartAt = addMsIso(conditionSatisfiedAt, ATTENDANCE_WAIT_MS_ROUND_TRANSITION)
    if (dbChanges(updateNextMatchStartAtStatement.run(nextMatchStartAt, next.match_id)) > 0) {
      appendEvent(next.tournament_id, 'tournament_next_match_start_scheduled', {
        matchId: next.match_id,
        roundType: next.round_type,
        roomId: next.room_id,
        nextMatchStartAt,
      })
    }
    next = selectMatchByIdStatement.get(next.match_id) as MatchRow
    return next
  }

  function createNoShowBot(assignment: SeatAssignment): BotRoomParticipant {
    return createBotParticipant({
      botCode: `TournamentNoShow-${assignment.seat}`,
      difficulty: 'normal',
      behaviorPreset: 'balanced',
      logicSource: 'existing-core-v1',
      identity: {
        accountId: null,
        profileId: null,
        username: `tournament_no_show_${assignment.seat}`,
        displayName: `Бот вместо ${assignment.publicProfile.displayName}`,
        avatarUrl: null,
        level: null,
        rankTitle: null,
        skillRating: null,
        gender: null,
      },
      publicProfile: {
        profileId: null,
        displayName: `Бот вместо ${assignment.publicProfile.displayName}`,
        avatarUrl: null,
        isBot: true,
        yellowCoinsBalance: null,
      },
    })
  }

  function attachReplacementMetadata(
    bot: BotRoomParticipant,
    match: MatchRow,
    assignment: SeatAssignment,
    replacement: ReplacementRow,
  ): BotRoomParticipant {
    return {
      ...bot,
      tournamentNoShowReplacement: {
        tournamentId: match.tournament_id,
        matchId: match.match_id,
        assignedProfileId: assignment.profileId,
        assignedSeat: assignment.seat,
        replacementReason: 'no_show',
        insertedAt: dbDateToUtc(replacement.inserted_at),
        status: replacement.status,
      },
    }
  }

  function ensureTournamentBotsInRuntime(match: MatchRow, room: ServerRoom): ServerRoom {
    const assignments = getSeatAssignments(match)
    const replacements = getReplacementsForMatch(match.match_id)
    let nextRoom = room
    for (const replacement of replacements) {
      if (replacement.status === 'completed') continue
      const assignment = assignments.find((item) => item.seat === replacement.assigned_seat)
      if (assignment === undefined) continue
      const current = nextRoom.seats[assignment.seat].participant
      if (current?.kind === 'bot' && current.tournamentNoShowReplacement?.assignedProfileId === assignment.profileId) {
        continue
      }
      const bot = attachReplacementMetadata(
        createNoShowBot(assignment),
        match,
        assignment,
        replacement,
      )
      nextRoom = seatParticipantInRoom(removeParticipantFromRoom(nextRoom, assignment.seat), assignment.seat, bot)
    }
    return refreshTournamentRoomSnapshot(match, nextRoom)
  }

  // For round_transition matches, game_start_at must equal the same
  // authoritative deadline the UI counts down to (next_match_start_at /
  // attendance_deadline_at) — no additional START_COUNTDOWN_MS on top (task
  // spec §2: "НЕ започвай втори видим 5-секунден countdown", scoped to
  // round-transition lifecycle only). first_match matches are unaffected —
  // they keep the original "+5s from resolution moment" behavior, since that
  // window exists to let a freshly-collected table settle in visually before
  // cards start dealing, which round-transition matches don't need (the
  // players already sat through the full 20s countdown).
  function computeGameStartAt(match: MatchRow, resolvedAtIso: string): string {
    if (getMatchDeadlineKind(match) === 'round_transition') {
      return match.next_match_start_at ?? match.attendance_deadline_at ?? resolvedAtIso
    }
    return addMsIso(resolvedAtIso, START_COUNTDOWN_MS)
  }

  // Етап 3 „приоритет на турнирите“: участник, който още е в обикновена игра, се
  // извежда автоматично (същият път като „Изход“, с последиците му; важи и за
  // офлайн). Ниво-задвижвано и идемпотентно: вика се на всеки tick за всеки
  // runnable мач, докато профилът е зает — така покрива и старт през HTTP/scheduler,
  // повторни събития, едновременни заявки и рестарт (състоянието е в паметта на
  // игрите/DB, не в тази функция). pending/retry_later/refused НЕ освобождават:
  // профилът остава неявил се и опитът се повтаря. Турнирни стаи не се пипат
  // (механизмите ги изключват), а при успех участникът веднага получава
  // назначението си през съществуващия notifyAssignment.
  const releaseOutcomeLog = new Map<string, string>()
  // Извеждането важи САМО докато тече изчакването за явяване на ТОЗИ мач: мачът още чака
  // (`awaiting_players`), не е решен (`attendance_resolution_kind` е празно) и срокът за явяване не е
  // изтекъл. След `all_present` / вмъкване на ботове / старт на играта извеждане не продължава.
  function isAttendanceWaitingOpen(match: MatchRow): boolean {
    if (match.status !== 'awaiting_players' || match.attendance_resolution_kind !== null) return false
    const deadlineAt = match.attendance_deadline_at ?? match.no_show_deadline_at
    return deadlineAt === null || Date.parse(deadlineAt) > Date.now()
  }

  function releaseOccupiedAssignments(match: MatchRow): void {
    if (deps.releaseProfileFromOrdinaryGames === undefined || match.room_id === null) return
    if (!isAttendanceWaitingOpen(match)) {
      if (releaseOutcomeLog.size > 0) {
        for (const key of [...releaseOutcomeLog.keys()]) if (key.startsWith(`${match.match_id}|`)) releaseOutcomeLog.delete(key)
      }
      return
    }
    const room = deps.getRoom(match.room_id)
    if (room === null) return
    for (const assignment of getSeatAssignments(match)) {
      if (!isBusyInOrdinaryGame(assignment.profileId, room.id)) continue
      // Само участник, който още е активен в стартирания турнир (confirmed/finalist) — не и отпаднал/приключил.
      if (getStartedTournamentIdForProfile(assignment.profileId) !== match.tournament_id) continue
      let outcome: VoluntaryLeaveOutcome
      try {
        outcome = deps.releaseProfileFromOrdinaryGames(assignment.profileId)
      } catch (error) {
        logError('[tournament-coordinator] auto-exit from ordinary games failed', error)
        continue
      }
      tickBusyCache?.clear()
      const stillBusy = isBusyInOrdinaryGame(assignment.profileId, room.id)
      const logKey = `${match.match_id}|${assignment.seat}`
      if (isVoluntaryLeaveReleased(outcome) && !stillBusy) {
        releaseOutcomeLog.delete(logKey)
        // Етап 5: известие САМО при реално извеждане (status 'left'), не при
        // 'not_participating' — тогава профилът не е бил в игра, няма какво да се съобщава.
        if (outcome.status === 'left' && deps.notifyAutoExit !== undefined) {
          try {
            deps.notifyAutoExit(assignment.profileId, match.tournament_id as TournamentId, match.match_id as TournamentMatchId)
          } catch (error) {
            logError('[tournament-coordinator] notifyAutoExit failed', error)
          }
        }
        deps.notifyAssignment(assignment.profileId, toAssignment(match, room, assignment))
        continue
      }
      // Не е освободен — ще се опита пак на следващия tick; логваме само при промяна.
      const signature = `${outcome.status}:${'reason' in outcome ? outcome.reason : ''}:${stillBusy}`
      if (releaseOutcomeLog.get(logKey) !== signature) {
        releaseOutcomeLog.set(logKey, signature)
        console.warn(`[tournament-priority] participant not released yet match=${match.match_id} seat=${assignment.seat} outcome=${signature}`)
      }
    }
  }

  function resolveAttendance(match: MatchRow): MatchRow {
    if (match.room_id === null || match.status !== 'awaiting_players') return match
    const room = deps.getRoom(match.room_id)
    if (room === null) return match
    const missing = getMissingAssignments(match, room)
    if (missing.length === 0) {
      const nowIso = utcNow()
      const gameStartAt = computeGameStartAt(match, nowIso)
      if (dbChanges(resolveAllPresentStatement.run(nowIso, gameStartAt, match.match_id)) > 0) {
        attendanceResolvedLastTick += 1
        appendEvent(match.tournament_id, 'tournament_attendance_all_present', {
          matchId: match.match_id,
          gameStartAt,
        })
      }
      return selectMatchByIdStatement.get(match.match_id) as MatchRow
    }

    const deadlineAt = match.attendance_deadline_at ?? match.no_show_deadline_at
    if (deadlineAt === null || Date.parse(deadlineAt) > Date.now()) {
      commitSnapshotUnlessDuplicateInTick(match, room)
      return match
    }

    // Премахнато: служебна загуба (walkover) при неявяване. Продуктовото
    // изискване (§"ПРЕМАХНИ WALKOVER ПОРАДИ NO-SHOW" в task spec-а) е
    // всеки валидно записан участник да запази мястото си — липсващите
    // seats (едностранно ИЛИ двустранно) винаги се запълват с ботове по-
    // долу, никога не завършват мача служебно. resolveWalkoverStatement/
    // result_kind='walkover' schema-та остават заради historic data и
    // bracket-advancement логиката (advanceCompletedMatch е result-kind-
    // агностична — чете само winner_team_id/result_kind, не presence), но
    // вече не се извикват от no-show резолюцията.
    exec('BEGIN IMMEDIATE;')
    try {
      for (const assignment of missing) {
        const current = room.seats[assignment.seat].participant
        const reconnectToken = current?.kind === 'human' && current.reconnectToken !== null
          ? current.reconnectToken
          : randomUUID()
        insertReplacementStatement.run(
          randomUUID(),
          match.tournament_id,
          match.match_id,
          room.id,
          assignment.profileId,
          assignment.seat,
          reconnectToken,
        )
        invalidateReplacementReads()
      }
      const nowIso = utcNow()
      const gameStartAt = computeGameStartAt(match, nowIso)
      resolveBotsStatement.run(nowIso, gameStartAt, match.match_id)
      exec('COMMIT;')
      attendanceResolvedLastTick += 1
      botFillMatchesLastTick += 1
      appendEvent(match.tournament_id, 'tournament_no_show_bots_inserted', {
        matchId: match.match_id,
        roundType: match.round_type,
        botSeats: missing.map((item) => item.seat),
        gameStartAt,
      })
    } catch (error) {
      try { exec('ROLLBACK;') } catch {}
      throw error
    }

    const resolved = selectMatchByIdStatement.get(match.match_id) as MatchRow
    // Старият "X се заместват временно от ботове..." banner е премахнат
    // (§"ПРЕМАХНИ СЕГАШНИТЕ BOT-TAKEOVER POPUPS ПО ВРЕМЕ НА GAMEPLAY" в task
    // spec-а) — информацията вече се показва постоянно през "БОТ" badge-а
    // върху истинския avatar (renderTournamentBotBadge в
    // renderCuttingSeatPanels.ts), не еднократен popup.
    const botRoom = ensureTournamentBotsInRuntime(resolved, room)
    commitSnapshot(resolved, botRoom)
    return resolved
  }

  function startResolvedMatchIfDue(match: MatchRow): void {
    if (match.status !== 'countdown' || match.room_id === null || match.game_start_at === null) return
    if (Date.parse(match.game_start_at) > Date.now()) {
      const room = deps.getRoom(match.room_id)
      if (room !== null) commitSnapshotUnlessDuplicateInTick(match, room)
      return
    }
    const room = deps.getRoom(match.room_id)
    if (room === null) return
    const withBots = match.attendance_resolution_kind === 'bots_inserted'
      ? ensureTournamentBotsInRuntime(match, room)
      : room
    const initialized = initializeRoomAuthoritativeGameState(withBots)
    const startedAt = utcNow()
    const update = markMatchInProgressStatement.run(startedAt, match.match_id, initialized.id)
    const startedNow = dbChanges(update) > 0
    if (startedNow) {
      gameStartsLastTick += 1
      appendEvent(match.tournament_id, 'tournament_match_game_started', {
        matchId: match.match_id,
        roundType: match.round_type,
        resolutionKind: match.attendance_resolution_kind,
      })
    }
    const refreshed = selectMatchByIdStatement.get(match.match_id) as MatchRow
    const ensureResult = deps.ensureRoomRuntime(initialized)
    if (!ensureResult.ok) {
      throw new Error(`No runtime capacity for tournament room=${initialized.id}: ${ensureResult.reason}`)
    }
    commitSnapshot(refreshed, initialized)
    if (startedNow) notifyMatchesChanged(match.tournament_id)
  }

  // Генерира next-round мачове за (currentRoundType -> nextRoundType) НА
  // BRACKET-СЛОТ ОСНОВА, не whole-round-basis — всеки target слот (roundIndex
  // i, i=1..nextMatchCount) става eligible веднага щом ДВАТА му непосредствени
  // feeder мача (currentRoundType round_index 2i-1 и 2i) са завършени с
  // победител, независимо дали останалите currentRoundType мачове все още
  // играят. Pairing: sibling слотове (2i-1, 2i) хранят target слот i — same
  // deterministic bracket-tree derivation, който resolveWaitingTeamIdForFeeder
  // вече ползва за "чакаш точно този feeder" UI push-а (виж коментара там).
  // Устойчиво на произволен bracket размер (R32->R16->QF->SF->Final): нито
  // едно round_type label не е hardcoded тук, само round_index аритметика.
  //
  // Ако nextRoundType === 'final': двамата финалисти стават 'finalist' (final
  // кръгът структурно винаги е точно ЕДНА feeder двойка — двата семифинала —
  // затова per-pair и whole-round семантиката съвпадат тук; останалите
  // locked/finalist отбори стават 'eliminated', пазейки settlement contract-а).
  // Ако nextRoundType Е междинен кръг (напр. quarterfinal -> semifinal):
  // само загубилите от РЕАЛНО обработената двойка стават 'eliminated' веднага
  // — победителите остават 'locked' до следващия round transition.
  function ensureNextRound(
    tournamentId: TournamentId,
    currentRoundType: TournamentRoundType,
    nextRoundType: TournamentRoundType,
    // Теоретичният ("пълен bracket") брой мачове за currentRoundType, изведен
    // от team capacity/ladder позицията (advanceBracketLadder), НЕ реалният
    // текущ selectMatchesForRoundTypeStatement().length — currentRoundType
    // вече може легитимно да е частично населен (per-pair progression: напр.
    // само QF1/QF2 съществуват, докато QF3/QF4 все още чакат своите R16
    // feeder-и). Използването на реалния (частичен) count тук би дало грешен
    // nextMatchCount и би счупило четен/нечетен инварианта надолу по веригата.
    expectedCurrentMatchCount: number,
  ): { matches: MatchRow[]; createdMatchIds: string[] } | null {
    const currentMatches = selectMatchesForRoundTypeStatement.all(tournamentId, currentRoundType) as MatchRow[]
    if (currentMatches.length === 0) return null
    const matchesByRoundIndex = new Map(currentMatches.map((match) => [match.round_index, match]))

    const nextMatchCount = expectedCurrentMatchCount / 2
    const existingNextMatches = selectMatchesForRoundTypeStatement.all(tournamentId, nextRoundType) as MatchRow[]
    if (existingNextMatches.length >= nextMatchCount) {
      return { matches: existingNextMatches, createdMatchIds: [] }
    }
    const existingNextRoundIndexes = new Set(existingNextMatches.map((match) => match.round_index))

    // Само bracket слот-двойките с ДВА resolved feeder-а (независимо от
    // останалите currentRoundType мачове) участват — това е самата dependency-
    // based промяна спрямо старото "winners.length !== currentMatches.length"
    // whole-round gate.
    const readyPairs: Array<{ roundIndex: number; teamAId: string; teamBId: string; loserTeamIds: string[] }> = []
    for (let i = 1; i <= nextMatchCount; i += 1) {
      if (existingNextRoundIndexes.has(i)) continue
      const feederA = matchesByRoundIndex.get(i * 2 - 1)
      const feederB = matchesByRoundIndex.get(i * 2)
      if (feederA === undefined || feederB === undefined) continue
      if (feederA.winner_team_id === null || feederB.winner_team_id === null) continue
      readyPairs.push({
        roundIndex: i,
        teamAId: feederA.winner_team_id,
        teamBId: feederB.winner_team_id,
        loserTeamIds: [
          feederA.winner_team_id === feederA.team_a_id ? feederA.team_b_id : feederA.team_a_id,
          feederB.winner_team_id === feederB.team_a_id ? feederB.team_b_id : feederB.team_a_id,
        ],
      })
    }
    if (readyPairs.length === 0) return null

    const createdMatchIds: string[] = []
    exec('BEGIN IMMEDIATE;')
    try {
      const isFinal = nextRoundType === 'final'
      for (const pair of readyPairs) {
        insertNextRoundStatement.run(randomUUID(), tournamentId, nextRoundType, pair.roundIndex)
        const round = selectNextRoundIdStatement.get(tournamentId, nextRoundType, pair.roundIndex) as { round_id: string }
        const existingMatch = existingNextMatches.find((match) => match.round_id === round.round_id)
        if (existingMatch !== undefined) continue
        const matchId = randomUUID()
        insertFinalMatchStatement.run(matchId, tournamentId, round.round_id, pair.teamAId, pair.teamBId)
        createdMatchIds.push(matchId)
        if (isFinal) {
          updateFinalistTeamsStatement.run(tournamentId, pair.teamAId, pair.teamBId)
          updateFinalistEntriesStatement.run(tournamentId, pair.teamAId, pair.teamBId)
          updateEliminatedTeamsStatement.run(tournamentId, pair.teamAId, pair.teamBId)
          updateEliminatedEntriesStatement.run(tournamentId, pair.teamAId, pair.teamBId)
          updateTournamentStatusStatement.run('final_in_progress', tournamentId, 'semifinal_in_progress')
          appendEvent(tournamentId, 'tournament_final_created', {
            semifinalMatchIds: [matchesByRoundIndex.get(pair.roundIndex * 2 - 1)!.match_id, matchesByRoundIndex.get(pair.roundIndex * 2)!.match_id],
            finalistTeamIds: [pair.teamAId, pair.teamBId],
          })
        } else {
          for (const loserTeamId of pair.loserTeamIds) {
            updateRoundLosersEliminatedTeamsStatement.run(tournamentId, loserTeamId)
            updateRoundLosersEliminatedEntriesStatement.run(tournamentId, loserTeamId)
          }
          appendEvent(tournamentId, 'tournament_round_advanced', {
            fromRoundType: currentRoundType,
            toRoundType: nextRoundType,
            targetRoundIndex: pair.roundIndex,
            winnerTeamIds: [pair.teamAId, pair.teamBId],
            eliminatedTeamIds: pair.loserTeamIds,
          })
        }
      }
      exec('COMMIT;')
    } catch (error) {
      try { exec('ROLLBACK;') } catch {}
      throw error
    }

    const matches = selectMatchesForRoundTypeStatement.all(tournamentId, nextRoundType) as MatchRow[]
    if (createdMatchIds.length > 0) {
      try {
        deps.onRoundStarted?.()
      } catch {
        // monitoring hook — никога не влияе на tournament логиката
      }
    }
    return { matches, createdMatchIds }
  }

  // Обхожда целия ladder на всяко извикване (не спира на първия round type
  // без eligible pair) — ensureNextRound вече е dependency-based per bracket-
  // слот (виж коментара там), затова е напълно възможно QF1 да е eligible,
  // докато QF3/QF4 още играят; следващата ladder стъпка (semifinal) просто
  // няма да намери resolved feeder двойки и ще върне null за тях. Връща
  // финалния мач (ако вече съществува), за да поддържа съществуващия
  // "ensureMatchRoom(final)" caller, както и всеки match, реално създаден от
  // тази конкретна извикване (за всички round types, не само финала) — за да
  // може reconcileTournament да им извика
  // ensureNextMatchStartAtIfReady/ensureMatchRoom В СЪЩИЯ tick, вместо да чака
  // следващия tick цикъл (виж task spec §3: "Не допускай ситуация, при която
  // room се създава няколко секунди след началото на 20s countdown").
  function advanceBracketLadder(
    tournamentId: TournamentId,
    teamCapacity: number,
  ): { final: MatchRow | null; newlyCreated: MatchRow[] } {
    const ladder = getTournamentRoundLadder(teamCapacity)
    const newlyCreated: MatchRow[] = []
    // Пълният bracket match count на всяка ladder стъпка се преполовява всеки
    // кръг (round_of_16=teamCapacity/2, quarterfinal=teamCapacity/4, ...,
    // final=1) — детерминирано от bracket геометрията, независимо от колко
    // от тези мачове реално вече съществуват в БД-то в момента (виж
    // expectedCurrentMatchCount коментара в ensureNextRound).
    let expectedMatchCount = teamCapacity / 2
    for (let i = 0; i < ladder.length - 1; i += 1) {
      const currentRoundType = ladder[i] as TournamentRoundType
      const nextRoundType = ladder[i + 1] as TournamentRoundType
      const result = ensureNextRound(tournamentId, currentRoundType, nextRoundType, expectedMatchCount)
      if (result !== null && result.createdMatchIds.length > 0) {
        newlyCreated.push(...result.matches.filter((match) => result.createdMatchIds.includes(match.match_id)))
      }
      expectedMatchCount /= 2
    }
    const final = (selectFinalMatchStatement.get(tournamentId) as MatchRow | undefined) ?? null
    return { final, newlyCreated }
  }

  // Само известие (никога не влияе на турнирната логика) — грешките се поглъщат.
  function notifyParticipationEnded(tournamentId: TournamentId, teamIds: TournamentTeamId[]): void {
    if (deps.notifyParticipationEnded === undefined) return
    try {
      const profileIds = teamIds.flatMap((teamId) => getTeamEntries(tournamentId, teamId).map((entry) => entry.profile_id))
      if (profileIds.length > 0) deps.notifyParticipationEnded(profileIds, tournamentId)
    } catch (error) {
      logError('[tournament-coordinator] notifyParticipationEnded failed', error)
    }
  }

  function completeFinalSideEffects(match: MatchRow, winnerTeamId: TournamentTeamId): void {
    const runnerUpTeamId = winnerTeamId === match.team_a_id ? match.team_b_id : match.team_a_id
    updateChampionTeamStatement.run(match.tournament_id, winnerTeamId)
    updateRunnerUpTeamStatement.run(match.tournament_id, runnerUpTeamId)
    updateChampionEntriesStatement.run(match.tournament_id, winnerTeamId)
    notifyParticipationEnded(match.tournament_id as TournamentId, [winnerTeamId, runnerUpTeamId])
    appendEvent(match.tournament_id, 'tournament_final_completed', {
      matchId: match.match_id,
      roomId: match.room_id,
      winnerTeamId,
      runnerUpTeamId,
      payoutPending: true,
    })
    settlementAttemptsLastTick += 1
    const settlement = deps.settleTournamentPrizes(match.tournament_id)
    if (settlement.ok) {
      if (settlement.alreadySettled !== true) {
        tournamentsSettledLastTick += 1
        appendEvent(match.tournament_id, 'tournament_finished', {
          matchId: match.match_id,
          winnerTeamId,
          runnerUpTeamId,
        })
      }
    } else {
      settlementPendingLastTick = true
      lastError = `tournament settlement pending: ${settlement.reason ?? 'failed'}`
    }
  }

  function advanceCompletedMatch(match: MatchRow): void {
    if (match.winner_team_id === null) return
    try {
      deps.onMatchResult?.()
    } catch {
      // monitoring hook — никога не влияе на tournament логиката
    }
    if (match.round_type === 'final') {
      completeFinalSideEffects(match, match.winner_team_id)
      return
    }
    // Елиминира ЗАГУБИЛИЯ ТУК ВЕДНАГА, независимо от sibling-а му в bracket
    // двойката (QF1+QF2 -> SF1 и т.н.). ensureNextRound/advanceBracketLadder
    // по-долу всe пак чакат ДВАТА feeder-а на следващия слот, за да създадат
    // следващия мач (неизбежно за semifinal -> final, където финалът структурно
    // има само един слот) — но самото "извади ли ме bracket-ът" решение не
    // бива да зависи от sibling мача. Без това, загубилият в SF1 остава
    // 'confirmed' (активен участник — блокира spectator достъп, показва
    // несъществуващ "очакван следващ кръг"), докато SF2 все още играе. Final
    // round_type е изключен тук — загубилият финала е 'runner_up', не
    // 'eliminated' (виж completeFinalSideEffects по-горе).
    const loserTeamId = match.winner_team_id === match.team_a_id ? match.team_b_id : match.team_a_id
    updateRoundLosersEliminatedTeamsStatement.run(match.tournament_id, loserTeamId)
    updateRoundLosersEliminatedEntriesStatement.run(match.tournament_id, loserTeamId)
    notifyParticipationEnded(match.tournament_id as TournamentId, [loserTeamId])
    // Всеки не-final round type (round_of_16/quarterfinal/semifinal) следва
    // общата ladder логика — не само 'semifinal' както преди. Всеки
    // новосъздаден match (включително финала, ако е точно той) получава
    // ensureMatchRoom + ensureNextMatchStartAtIfReady В СЪЩИЯ tick — room-ът
    // трябва да съществува от самото начало на 20s presence прозореца
    // (task spec §3), не с 1-tick закъснение.
    const { newlyCreated } = advanceBracketLadder(match.tournament_id, match.tournament_player_capacity / 2)
    for (const created of newlyCreated) {
      // ensureMatchRoomId() (called inside ensureNextMatchStartAtIfReady)
      // claims room_id and persists next_match_start_at FIRST, so that
      // ensureMatchRoom's attendance_deadline_at computation right after can
      // read the already-persisted next_match_start_at and align to it
      // exactly — see the "ONE authoritative deadline" comment in
      // ensureMatchRoom above.
      const scheduled = ensureNextMatchStartAtIfReady(created)
      ensureMatchRoom(scheduled)
    }

    const profileIds = (selectConfirmedProfileIdsForTournamentStatement.all(match.tournament_id) as Array<{ profile_id: ProfileId }>)
      .map((row) => row.profile_id)
    deps.notifyFeederMatchCompleted(profileIds, {
      tournamentId: match.tournament_id,
      matchId: match.match_id,
      roundType: match.round_type as TournamentRoundType,
      winnerTeamId: match.winner_team_id,
      finalScoreTeamA: match.final_score_team_a,
      finalScoreTeamB: match.final_score_team_b,
    })
  }

  function reconcileTournament(tournament: TournamentRow): void {
    const matches = selectRunnableMatchesStatement.all(tournament.tournament_id) as MatchRow[]
    prefetchMatchParticipants(matches)
    for (const initialMatch of matches) {
      const matchStartedAt = performance.now()
      // No delay/skip here: ensureMatchRoom must run unconditionally for
      // every runnable match, including fresh round-transition matches,
      // because it's what opens the presence window from T0. The old
      // final-only "shouldDelayFinalMatch" gate used to skip room creation
      // entirely until an ack-gated timestamp was ready — that's exactly
      // the "room created several seconds late" bug the task spec forbids
      // (§3). resolveAttendance below already has its own independent
      // deadline check, so missing/no-show resolution still correctly waits
      // for next_match_start_at to pass.
      const result = ensureMatchRoom(ensureNextMatchStartAtIfReady(initialMatch))
      if (result === 'created') createdRoomsLastTick += 1
      if (result === 'recovered') recoveredRoomsLastTick += 1
      let match = selectMatchByIdStatement.get(initialMatch.match_id) as MatchRow
      attendanceMatchesTracked += match.status === 'awaiting_players' || match.status === 'countdown' ? 1 : 0
      releaseOccupiedAssignments(match)
      match = resolveAttendance(match)
      startResolvedMatchIfDue(match)
      processedLastTick += 1
      currentTickMatchDurationsMs?.push(performance.now() - matchStartedAt)
    }

    if (tournament.status === 'starting') {
      // Първият bracket кръг (винаги getTournamentRoundLadder(...)[0]) е
      // "текущият" кръг, докато турнирът е still 'starting' — веднага щом
      // всичките му мачове имат стая, статусът минава към 'semifinal_in_progress'
      // (генеричен "bracket-в-ход" маркер, виж коментара в advanceBracketLadder-а).
      const teamCapacity = tournament.player_capacity / 2
      const firstRoundType = getTournamentRoundLadder(teamCapacity)[0]
      const firstRoundMatches = matches.filter((match) => match.round_type === firstRoundType)
      if (
        firstRoundMatches.length === teamCapacity / 2 &&
        firstRoundMatches.every((match) => match.room_id !== null)
      ) {
        updateTournamentStatusStatement.run('semifinal_in_progress', tournament.tournament_id, 'starting')
      }
    }

    // Safety-net pass: matches created by advanceBracketLadder just now (in
    // THIS tick, for any round type including the final) were not part of
    // the "matches" snapshot fetched at the top of this function, so the
    // main loop above never saw them. Without this, a freshly-created
    // round-transition match would sit roomless for a full extra tick
    // interval before ensureMatchRoom ever ran for it — exactly the
    // "several seconds after 20s countdown starts" gap the task spec
    // prohibits (§3). Idempotent: ensureNextMatchStartAtIfReady/
    // ensureMatchRoom are both no-ops on a match that's already been fully
    // set up (e.g. by advanceCompletedMatch in the same tick, or by a prior
    // tick after a restart).
    const { newlyCreated } = advanceBracketLadder(tournament.tournament_id, tournament.player_capacity / 2)
    for (const created of newlyCreated) {
      if (created.status !== 'awaiting_players') continue
      // ensureMatchRoom (unconditional here — NOT gated on
      // isNextMatchStartDue) is exactly what opens the T0 presence window:
      // next_match_start_at is scheduled for +20s in the future the moment
      // a round-transition match first appears, and the room must exist
      // from that same instant so humans can attach for the FULL 20 seconds,
      // not wait for the deadline to already have passed.
      const scheduled = ensureNextMatchStartAtIfReady(created)
      const result = ensureMatchRoom(scheduled)
      if (result === 'created') createdRoomsLastTick += 1
      if (result === 'recovered') recoveredRoomsLastTick += 1
    }
    if (newlyCreated.length > 0) notifyMatchesChanged(tournament.tournament_id)
  }

  function reconcileSettlementDueTournament(tournament: TournamentRow): void {
    settlementAttemptsLastTick += 1
    const settlement = deps.settleTournamentPrizes(tournament.tournament_id)
    if (settlement.ok) {
      if (settlement.alreadySettled !== true) {
        tournamentsSettledLastTick += 1
        notifyMatchesChanged(tournament.tournament_id)
      }
      processedLastTick += 1
      return
    }
    settlementPendingLastTick = true
    lastError = `tournament settlement pending: ${settlement.reason ?? 'failed'}`
  }

  let currentTickMatchDurationsMs: number[] | null = null

  function runTick(): void {
    if (stopped || inFlight) return
    inFlight = true
    const tickStartedAtMs = performance.now()
    const sqlStatementsAtStart = sqlCounters.statements
    const sqlMsAtStart = sqlCounters.ms
    let tournamentsThisTick = 0
    resetTickCounters()
    tickCommittedViews = new Map()
    tickBusyCache = new Map()
    currentTickMatchDurationsMs = []
    nextAssignmentIndex = new Map()
    lastTickAt = utcNow()
    processedLastTick = 0
    createdRoomsLastTick = 0
    recoveredRoomsLastTick = 0
    attendanceMatchesTracked = 0
    attendanceResolvedLastTick = 0
    walkoversLastTick = 0
    botFillMatchesLastTick = 0
    gameStartsLastTick = 0
    settlementAttemptsLastTick = 0
    tournamentsSettledLastTick = 0
    settlementPendingLastTick = false
    recoveryActionsLastTick = 0
    try {
      withReadScope(() => {
        const tournaments = selectActiveTournamentsStatement.all(batchSize) as TournamentRow[]
        tournamentsThisTick = tournaments.length
        for (const tournament of tournaments) {
          reconcileTournament(tournament)
        }
        // Индексът се подменя само след ПЪЛЕН успешен обход на всички
        // активни турнири (под batchSize лимита) — иначе остава текущият
        // (вкл. inline добавените записи), а hit-овете пак се валидират.
        if (nextAssignmentIndex !== null && tournaments.length < batchSize) {
          assignmentIndex = nextAssignmentIndex
          assignmentIndexWarm = true
        }
        nextAssignmentIndex = null
        const settlementDue = selectSettlementDueTournamentsStatement.all(batchSize) as TournamentRow[]
        for (const tournament of settlementDue) {
          reconcileSettlementDueTournament(tournament)
        }
      })
      lastSuccessAt = utcNow()
      if (!settlementPendingLastTick) {
        lastError = null
      }
    } catch (error) {
      lastError = sanitizeError(error)
      logError('[tournament-coordinator] tick failed', error)
    } finally {
      inFlight = false
      tickCommittedViews = null
      tickBusyCache = null
      nextAssignmentIndex = null
      const durationMs = performance.now() - tickStartedAtMs
      const matchDurationsMs = currentTickMatchDurationsMs ?? []
      currentTickMatchDurationsMs = null
      lastTickMetrics = {
        durationMs,
        tournaments: tournamentsThisTick,
        sqlStatements: sqlCounters.statements - sqlStatementsAtStart,
        sqlMs: sqlCounters.ms - sqlMsAtStart,
        commitRooms: tickCounters.commitRooms,
        commitRoomMs: tickCounters.commitRoomMs,
        skippedUnchangedCommits: tickCounters.skippedUnchangedCommits,
        skippedDuplicateCommits: tickCounters.skippedDuplicateCommits,
        processedMatches: matchDurationsMs.length,
        matchDurationsMs,
        maxMatchMs: matchDurationsMs.reduce((max, value) => Math.max(max, value), 0),
        profileLookups: tickCounters.profileLookups,
        profileBatchLookups: tickCounters.profileBatchLookups,
        notifyAssignments: tickCounters.notifyAssignments,
      }
      try {
        deps.onTickTiming?.(durationMs)
      } catch {
        // monitoring hook — никога не влияе на tournament логиката (виж
        // onRoundStarted/onMatchResult pattern-а по-горе)
      }
      try {
        deps.onTickMetrics?.(lastTickMetrics)
      } catch {
        // monitoring hook — никога не влияе на tournament логиката
      }
    }
  }

  // Открива отбора, който вече е спечелил своя предходен мач и в
  // непосредствения bracket следващ кръг чака точно победителя от
  // подадения feeder мач (generic за round_of_16→quarterfinal,
  // quarterfinal→semifinal, semifinal→final — без hardcoded round label
  // или bracket размер). Downstream match row-ът НЕ съществува все още,
  // докато и двата sibling мача не завършат (виж ensureNextRound по-горе),
  // затова pairing-ът се извежда directно от round_index bracket слота:
  // round_index 1&2 се сдвояват в следващия кръг, 3&4 и т.н.
  function resolveWaitingTeamIdForFeeder(match: MatchRow): TournamentTeamId | null {
    if (match.round_type === 'final') return null
    const teamCapacity = match.tournament_player_capacity / 2
    const ladder = getTournamentRoundLadder(teamCapacity)
    const ladderPosition = ladder.indexOf(match.round_type as TournamentRoundType)
    if (ladderPosition === -1 || ladderPosition === ladder.length - 1) return null

    const siblingRoundIndex = match.round_index % 2 === 1 ? match.round_index + 1 : match.round_index - 1
    const sibling = selectMatchByRoundPositionStatement.get(
      match.tournament_id,
      match.round_type,
      siblingRoundIndex,
    ) as MatchRow | undefined
    if (sibling === undefined) return null
    if (sibling.status !== 'completed' || sibling.winner_team_id === null) return null
    return sibling.winner_team_id
  }

  // Live feeder progress (§2 в task spec-а) — извиква се от произволен room
  // state commit hook на сървъра (виж коментара при notifyFeederScoreProgress
  // в TournamentCoordinator интерфейса по-горе). No-op fast paths за
  // нетурнирни стаи, все още неexistиращ mach row, приключен мач (final
  // completion push-ът вече покрива този случай, виж onTournamentRoomCompleted)
  // и — най-важно — когато score-ът не се е променил спрямо последния push,
  // за да НЕ праща update при всяка карта (само authoritative смяна на
  // score.match, което на практика значи "завършено раздаване").
  //
  // Аудиторията НЕ е вече цялото confirmed турнирно население — само
  // confirmed членовете на отбора, който вече е спечелил предходния си мач
  // и в непосредствения bracket следващ кръг чака точно победителя от този
  // feeder (виж resolveWaitingTeamIdForFeeder). Ако другият feeder на
  // същия downstream слот още не е завършил, няма кой да чака — тихо
  // излизаме без push (safe diagnostic no-op, не хвърля грешка, за да не
  // прекъсне game commit-а).
  function notifyFeederScoreProgress(room: ServerRoom): void {
    if (!isTournamentRoom(room) || !isRealGameStarted(room)) return
    const authState = room.game.authoritativeState as ServerAuthoritativeGameState
    if (authState.matchEnded !== null) return
    const scoreTeamA = authState.score.match.teamA
    const scoreTeamB = authState.score.match.teamB
    const signature = `${scoreTeamA}:${scoreTeamB}`
    if (lastNotifiedFeederScoreByMatchId.get(room.id) === signature) return

    const match = selectMatchByRoomStatement.get(room.id) as MatchRow | undefined
    if (match === undefined || match.status === 'completed') return

    lastNotifiedFeederScoreByMatchId.set(room.id, signature)

    const waitingTeamId = resolveWaitingTeamIdForFeeder(match)
    if (waitingTeamId === null) return
    const profileIds = Array.from(new Set(getTeamEntries(match.tournament_id, waitingTeamId).map((entry) => entry.profile_id)))
    if (profileIds.length === 0) return
    deps.notifyFeederScoreProgress(profileIds, {
      tournamentId: match.tournament_id,
      matchId: match.match_id,
      teamAId: match.team_a_id,
      teamBId: match.team_b_id,
      scoreTeamA,
      scoreTeamB,
      status: 'in_progress',
    })
  }

  function onTournamentRoomCompleted(room: ServerRoom): void {
    if (!isTournamentRoom(room)) return
    lastNotifiedFeederScoreByMatchId.delete(room.id)
    const authState = room.game.authoritativeState
    if (authState === null || 'kind' in authState || authState.matchEnded === null) {
      return
    }
    const match = selectMatchByRoomStatement.get(room.id) as MatchRow | undefined
    if (match === undefined) {
      throw new Error(`Tournament room has no DB match room=${room.id}`)
    }
    const winnerTeamId = authState.matchEnded.winnerTeam === 'A'
      ? match.team_a_id
      : match.team_b_id
    const replacementCount = (countActiveReplacementsForMatchStatement.get(match.match_id) as { count: number }).count
    const resultKind = replacementCount > 0 ? 'played_with_bots' : 'played'
    const finalScoreTeamA = authState.matchEnded.finalScore.teamA
    const finalScoreTeamB = authState.matchEnded.finalScore.teamB

    const updateResult = completeMatchStatement.run(
      resultKind,
      winnerTeamId,
      finalScoreTeamA,
      finalScoreTeamB,
      match.match_id,
      winnerTeamId,
    )
    if (dbChanges(updateResult) > 0) {
      appendEvent(match.tournament_id, 'tournament_match_completed', {
        matchId: match.match_id,
        roomId: room.id,
        roundType: match.round_type,
        resultKind,
        winnerTeamId,
        completedAt: dbDateToUtc(new Date().toISOString()),
      })
    } else {
      const current = selectMatchByRoomStatement.get(room.id) as MatchRow | undefined
      if (current?.winner_team_id !== winnerTeamId) {
        throw new Error(
          `Conflicting tournament winner room=${room.id} existing=${current?.winner_team_id ?? 'null'} next=${winnerTeamId}`,
        )
      }
    }

    const completed = selectMatchByRoomStatement.get(room.id) as MatchRow
    removeIndexedAssignmentsForMatch(completed.match_id)
    advanceCompletedMatch(completed)
    closeCompletedTournamentRoom(completed, room)
    notifyMatchesChanged(completed.tournament_id)
  }

  function tryTakeoverNoShowBot(input: {
    room: ServerRoom
    profileId: ProfileId
    connectionId: ConnectionId
    reconnectToken: string
  }): TournamentBotTakeoverResult {
    if (!isTournamentRoom(input.room)) return { ok: false, reason: 'not_available' }
    const match = selectMatchByRoomStatement.get(input.room.id) as MatchRow | undefined
    if (match === undefined) return { ok: false, reason: 'not_available' }
    if (match.status === 'completed' || match.result_kind === 'walkover') {
      return { ok: false, reason: 'match_completed' }
    }
    const replacement = selectReplacementForTakeoverStatement.get(
      input.room.id,
      input.profileId,
      input.reconnectToken,
    ) as ReplacementRow | undefined
    if (replacement === undefined) return { ok: false, reason: 'invalid_profile' }
    if (replacement.status === 'completed') return { ok: false, reason: 'match_completed' }
    const assignment = getSeatAssignments(match).find((item) => {
      return item.profileId === input.profileId && item.seat === replacement.assigned_seat
    })
    if (assignment === undefined) return { ok: false, reason: 'invalid_profile' }
    const participant = input.room.seats[assignment.seat].participant
    if (
      participant?.kind !== 'bot' ||
      participant.tournamentNoShowReplacement?.assignedProfileId !== input.profileId
    ) {
      return { ok: false, reason: 'seat_not_replaceable' }
    }

    // Takeover-pending/takeover-completed banner-ите са премахнати (§"ПРЕМАХНИ
    // СЕГАШНИТЕ BOT-TAKEOVER POPUPS ПО ВРЕМЕ НА GAMEPLAY" в task spec-а) —
    // "БОТ" badge-ът върху avatar-а вече комуникира статуса постоянно, а
    // изчезването му при reclaim (виж по-долу) е самото визуално потвърждение.
    markReplacementPendingStatement.run(replacement.replacement_id)
    invalidateReplacementReads()
    let pendingRoom = input.room
    const human = createHumanParticipant({
      connectionId: input.connectionId,
      reconnectToken: input.reconnectToken,
      identity: {
        profileId: input.profileId,
        displayName: assignment.publicProfile.displayName,
        avatarUrl: assignment.publicProfile.avatarUrl,
        level: assignment.publicProfile.level,
        rankTitle: assignment.publicProfile.rankTitle,
        skillRating: assignment.publicProfile.skillRating ?? null,
        gender: assignment.publicProfile.gender ?? null,
      },
      publicProfile: assignment.publicProfile,
    })
    pendingRoom = seatParticipantInRoom(removeParticipantFromRoom(pendingRoom, assignment.seat), assignment.seat, human)
    const authState = pendingRoom.game.authoritativeState
    if (authState !== null && !('kind' in authState)) {
      authState.players[assignment.seat] = {
        ...authState.players[assignment.seat],
        mode: 'human',
        controlledByBot: false,
      }
    }
    // §"MODEL A" (3то допълнение) — затваря ЦЯЛАТА tournament-level
    // force-return obligation за профила наведнъж (не само тази стая), за
    // да не остане stale по-стар replacement row 'active', ако X е бил
    // bot-replaced в повече от един match на същия турнир (напр. пропуснал
    // и semifinal, и final) — виж closeAllUnresolvedReplacementsForProfileStatement.
    closeAllUnresolvedReplacementsForProfileStatement.run(match.tournament_id, input.profileId)
    invalidateReplacementReads()
    takeoversLastTick += 1
    appendEvent(match.tournament_id, 'tournament_no_show_bot_takeover_completed', {
      matchId: match.match_id,
      seat: assignment.seat,
      roundType: match.round_type,
    })
    const refreshed = commitSnapshot(match, pendingRoom)
    deps.ensureRoomRuntime(refreshed)
    return { ok: true, room: refreshed, seat: assignment.seat }
  }

  function acknowledgeSemifinalResult(input: {
    tournamentId: TournamentId
    semifinalMatchId: TournamentMatchId
    profileId: ProfileId
  }): TournamentSemifinalResultAcknowledgeResult {
    const match = selectMatchByIdStatement.get(input.semifinalMatchId) as MatchRow | undefined
    if (match === undefined || match.tournament_id !== input.tournamentId) {
      return { ok: false, reason: 'not_found' }
    }
    if (match.round_type !== 'semifinal') {
      return { ok: false, reason: 'not_semifinal' }
    }
    if (match.status !== 'completed' || match.winner_team_id === null) {
      return { ok: false, reason: 'not_completed' }
    }
    const entry = selectEntryForProfileStatement.get(input.tournamentId, input.profileId) as
      | { entry_id: string; team_id: string | null; status: string }
      | undefined
    if (entry === undefined || entry.team_id !== match.winner_team_id) {
      return { ok: false, reason: 'not_winner' }
    }
    if (entry.status !== 'finalist') {
      return { ok: false, reason: 'not_finalist' }
    }

    // Persisted purely as idempotent evidence/debug record going forward
    // (task spec §4) — no longer read as a blocking condition anywhere in
    // the coordinator. next_match_start_at is scheduled independently by
    // ensureNextMatchStartAtIfReady the moment the match becomes runnable,
    // regardless of whether/when any human finalist acknowledges.
    const existing = selectSemifinalAcknowledgementStatement.get(
      input.tournamentId,
      input.semifinalMatchId,
      input.profileId,
    ) as { acknowledgement_id: string } | undefined
    if (existing !== undefined) {
      return { ok: true, alreadyAcknowledged: true }
    }

    insertSemifinalAcknowledgementStatement.run(
      randomUUID(),
      input.tournamentId,
      input.semifinalMatchId,
      input.profileId,
    )
    appendEvent(input.tournamentId, 'tournament_semifinal_result_acknowledged', {
      semifinalMatchId: input.semifinalMatchId,
      profileId: input.profileId,
    })
    return { ok: true, alreadyAcknowledged: false }
  }

  function reportAssignmentLookup(outcome: TournamentAssignmentLookupOutcome): void {
    try {
      deps.onAssignmentLookup?.(outcome)
    } catch {
      // monitoring hook — никога не влияе на tournament логиката
    }
  }

  // Phase 1A fast path. Резултатът е идентичен с legacy scan-а:
  //  1. selectRunnableMatchForProfileStatement прилага СЪЩИТЕ условия, по
  //     които legacy scan-ът може изобщо да намери assignment — няма ред →
  //     legacy също връща null (без нужда от scan по всички мачове).
  //  2. Има ред и индексът сочи СЪЩИЯ мач/отбор → assignment-ът се строи от
  //     свежия match ред + runtime стаята (O(1), без entries/profile заявки).
  //  3. Всичко останало (студен индекс след boot, липсващ/различен запис,
  //     липсваща стая → нужен room recovery) → непроменения legacy scan.
  function getAssignmentForProfile(profileId: ProfileId): TournamentMatchAssignment | null {
    if (!assignmentIndexWarm) {
      reportAssignmentLookup('legacy')
      return withReadScope(() => getAssignmentForProfileLegacy(profileId))
    }
    const located = selectRunnableMatchForProfileStatement.get(profileId) as
      | { match_id: string; team_id: string }
      | undefined
    if (located === undefined) {
      reportAssignmentLookup('no_match')
      return null
    }
    const indexed = assignmentIndex.get(profileId)
    if (indexed !== undefined && indexed.matchId === located.match_id && indexed.teamId === located.team_id) {
      const match = selectMatchByIdStatement.get(indexed.matchId) as MatchRow | undefined
      const room = match !== undefined && match.room_id !== null ? deps.getRoom(match.room_id) : null
      if (
        match !== undefined &&
        room !== null &&
        (match.status === 'awaiting_players' || match.status === 'countdown' || match.status === 'in_progress') &&
        (match.team_a_id === indexed.teamId || match.team_b_id === indexed.teamId)
      ) {
        reportAssignmentLookup('index_hit')
        return toAssignment(match, room, indexed)
      }
    }
    reportAssignmentLookup('legacy')
    return withReadScope(() => getAssignmentForProfileLegacy(profileId))
  }

  function getAssignmentForProfileLegacy(profileId: ProfileId): TournamentMatchAssignment | null {
    for (const tournament of selectActiveTournamentsStatement.all(batchSize) as TournamentRow[]) {
      const matches = selectRunnableMatchesStatement.all(tournament.tournament_id) as MatchRow[]
      for (let match of matches) {
        if (match.status === 'completed') continue
        // Recovery fallback for every round type (not just the final):
        // normally reconcileTournament's tick already created the room the
        // instant this match became runnable (task spec §3 — room must
        // exist from T0, not gated on anything). This only does real work
        // if a coordinator restart landed between match creation and the
        // next tick.
        if (match.room_id === null || deps.getRoom(match.room_id) === null) {
          const scheduled = ensureNextMatchStartAtIfReady(match)
          ensureMatchRoom(scheduled)
          match = selectMatchByIdStatement.get(scheduled.match_id) as MatchRow
        }
        if (match.room_id === null) continue
        const room = deps.getRoom(match.room_id)
        if (room === null) continue
        const assignment = createAssignments(match, room).find((item) => {
          const seatAssignment = getSeatAssignments(match).find((seatItem) => seatItem.seat === item.seat)
          return seatAssignment?.profileId === profileId
        })
        if (assignment !== undefined) {
          return assignment
        }
      }
    }
    return null
  }

  // Reuse target за "does this profile still owe a return to an active
  // tournament" resolvers на клиента (§"НЕ ВРЪЗВАЙ BLOCKING MODAL САМО С
  // ACTIVE ROOM" в допълнението) — покрива и STATE A/B случая (myActiveMatch
  // е null там, тъй като няма runnable match за профила в момента, но
  // entry-то остава 'confirmed'/'finalist'), не само gameplay/attendance
  // (вече покрит от getAssignmentForProfile). Връща само tournamentId —
  // самият destination (attendance/countdown/gameplay/STATE A/STATE B) се
  // resolve-ва от authoritative tournament detail DTO-то (myActiveMatch/
  // myInterRoundWaiting), не тук — избягва duplicate state machine.
  function getActiveTournamentIdForProfile(profileId: ProfileId): TournamentId | null {
    const row = selectActiveEntryTournamentIdStatement.get(profileId) as { tournament_id: string } | undefined
    return row === undefined ? null : (row.tournament_id as TournamentId)
  }

  function getStartedTournamentIdForProfile(profileId: ProfileId): TournamentId | null {
    const row = selectStartedParticipationStatement.get(profileId) as { tournament_id: string } | undefined
    return row === undefined ? null : (row.tournament_id as TournamentId)
  }

  function getUpcomingTournamentRowsForProfile(profileId: ProfileId): UpcomingTournamentRow[] {
    const rows = selectUpcomingTournamentRowsForProfileStatement.all(profileId) as Array<{
      tournament_id: string
      name: string
      start_mode: string
      scheduled_start_at: string | null
      fill_expires_at: string | null
    }>
    return rows.map((row) => ({
      tournamentId: row.tournament_id,
      tournamentName: row.name,
      startMode: row.start_mode === 'scheduled' ? 'scheduled' : 'fill',
      scheduledStartAt: row.scheduled_start_at,
      fillExpiresAt: row.fill_expires_at,
    }))
  }

  // Единствената authoritative проверка "has this human an unresolved
  // bot-replacement in this tournament" (§"КРИТИЧНО РАЗГРАНИЧЕНИЕ" в
  // допълнението) — вижда КОЯТО И ДА Е replacement row за профила в целия
  // турнир, не само за текущия runnable match, затова survive-ва през
  // bot-win → STATE A/B → следващ match (виж коментара при
  // selectUnresolvedReplacementForProfileStatement). Server/client НЕ трябва
  // да показват blocking modal без тази проверка да е TRUE, независимо
  // дали профилът има active tournament participation.
  function hasUnresolvedBotReplacement(tournamentId: TournamentId, profileId: ProfileId): boolean {
    if (readScope !== null) {
      let profiles = readScope.unresolvedReplacementProfiles.get(tournamentId)
      if (profiles === undefined) {
        const rows = selectUnresolvedReplacementProfilesForTournamentStatement.all(tournamentId) as Array<{ assigned_profile_id: string }>
        profiles = new Set(rows.map((row) => row.assigned_profile_id))
        readScope.unresolvedReplacementProfiles.set(tournamentId, profiles)
      }
      return profiles.has(profileId)
    }
    return selectUnresolvedReplacementForProfileStatement.get(tournamentId, profileId) !== undefined
  }

  // Server-authoritative "human изрично се е върнал" action ИЗВЪН gameplay
  // (§"AUTHORITATIVE RETURN ACTION"/"STATE A"/"STATE B" във второто
  // допълнение) — за разлика от tryTakeoverNoShowBot (който swap-ва runtime
  // seat operator в АКТИВНА стая), тук няма room/seat да се swap-ва: STATE
  // A/B нямат runnable match за профила в момента (сам по себе си доказва,
  // че той не седи на нищо, което бот да заема в реално време точно сега).
  // Единственото нужно действие е да маркираме ВСИЧКИ unresolved replacement
  // редове на профила в турнира 'completed' (§"MODEL A" в 3то допълнение —
  // reuse на closeAllUnresolvedReplacementsForProfileStatement, idempotent
  // by WHERE clause: втори call намира вече 'completed' редове, changes=0,
  // безопасен no-op). НЕ пипа wallet/economy, team, match state — единствената
  // колона, която се пипа, е самия replacement lifecycle.
  // Guard-нато с getActiveTournamentIdForProfile, за да не "reclaim-не" ред
  // за профил, чийто team вече е елиминиран/турнирът е приключил за него.
  function acknowledgeTournamentBotReplacementReturn(
    tournamentId: TournamentId,
    profileId: ProfileId,
  ): { ok: true; alreadyResolved: boolean } | { ok: false; reason: 'not_active_participant' } {
    if (getActiveTournamentIdForProfile(profileId) !== tournamentId) {
      return { ok: false, reason: 'not_active_participant' }
    }
    // Липсващ unresolved ред е ИДЕМПОТЕНТЕН "вече е resolved" случай (§"IDEMPOTENCY"
    // във второто допълнение: double-click/repeat заявка трябва да е safe,
    // не грешка) — не 'not_active_participant'-style hard failure. Само
    // липсата на active participation (elimination/finished) е реален
    // failure тук; "нямаше какво да acknowledge-на" е success no-op.
    const row = selectUnresolvedReplacementForProfileStatement.get(tournamentId, profileId) as
      | { replacement_id: string }
      | undefined
    if (row === undefined) {
      return { ok: true, alreadyResolved: true }
    }
    // §"MODEL A" (3то допълнение) — затваря ЦЯЛАТА tournament-level
    // obligation наведнъж (не само единия row, намерен от SELECT-а по-горе),
    // за да не остане stale по-стар unresolved row от предишен round (напр.
    // semifinal), ако X е бил bot-replaced в повече от един match.
    const result = closeAllUnresolvedReplacementsForProfileStatement.run(tournamentId, profileId) as { changes?: number }
    invalidateReplacementReads()
    const changed = (result.changes ?? 0) > 0
    if (changed) {
      appendEvent(tournamentId, 'tournament_no_show_bot_takeover_completed', {
        replacementId: row.replacement_id,
        profileId,
        via: 'state_a_b_acknowledge',
      })
    }
    return { ok: true, alreadyResolved: !changed }
  }

  return {
    start(): void {
      if (intervalId !== null) return
      stopped = false
      runTick()
      intervalId = setTimer(runTick, intervalMs)
      if (typeof intervalId === 'object' && intervalId !== null && 'unref' in intervalId) {
        ;(intervalId as { unref: () => void }).unref()
      }
    },
    stop(): void {
      stopped = true
      if (intervalId !== null) {
        clearTimer(intervalId)
        intervalId = null
      }
    },
    tickNow(): void {
      runTick()
    },
    onTournamentRoomCompleted,
    notifyFeederScoreProgress,
    tryTakeoverNoShowBot,
    acknowledgeSemifinalResult,
    getAssignmentForProfile,
    getActiveTournamentIdForProfile,
    getUpcomingTournamentRowsForProfile,
    getStartedTournamentIdForProfile,
    hasUnresolvedBotReplacement,
    acknowledgeTournamentBotReplacementReturn,
    getHealth(): TournamentCoordinatorHealth {
      return {
        state: stopped ? 'stopped' : intervalId === null ? 'idle' : 'running',
        inFlight,
        lastTickAt,
        lastSuccessAt,
        lastError,
        processedLastTick,
        createdRoomsLastTick,
        recoveredRoomsLastTick,
        attendanceMatchesTracked,
        attendanceResolvedLastTick,
        walkoversLastTick,
        botFillMatchesLastTick,
        gameStartsLastTick,
        takeoversLastTick,
        settlementAttemptsLastTick,
        tournamentsSettledLastTick,
        recoveryActionsLastTick,
        lastTickMetrics: lastTickMetrics === null
          ? null
          : { ...lastTickMetrics, matchDurationsMs: [...lastTickMetrics.matchDurationsMs] },
        assignmentIndexWarm,
        assignmentIndexSize: assignmentIndex.size,
      }
    },
    close(): void {
      if (intervalId !== null) {
        clearTimer(intervalId)
        intervalId = null
      }
      stopped = true
      database.close()
    },
  }
}

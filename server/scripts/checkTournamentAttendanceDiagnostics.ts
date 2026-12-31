/**
 * checkTournamentAttendanceDiagnostics.ts — диагностика на турнирното присъствие
 * (`[tournament-attendance]`), САМО наблюдение.
 *
 * Coordinator-level (реален SQLite + in-process createTournamentCoordinator,
 * същият pattern като checkTournamentBusyParticipantAttendance.ts):
 *
 *  [U1] чисти класификатор/форматер: причини (offline / busy_active_match /
 *       busy_replayable_ended_room / busy_unclassified / unresolved_bot_replacement
 *       / unclassified), вид и статус на блокиращата стая, ключ на състоянието;
 *  [U2] tracker: един wait_started, нула редове при непроменено състояние,
 *       ограничение на state_changed редовете, ограничена памет;
 *  [D1] здрав мач: точно 2 реда (wait_started + wait_resolved) и НУЛА допълнителни
 *       заявки за присъствие спрямо изключена диагностика;
 *  [D2] смесен сценарий: офлайн / зает в активна игра / зает в приключила стая с
 *       „Преиграй“ / неразрешено заместване / зает без референция / офлайн+зает;
 *       редове само при започване, промяна и край — НЕ на всеки тик;
 *  [D3] приключване с all_present и с bots_inserted (причините са от момента на
 *       РЕШЕНИЕТО, преди вмъкването на замествания);
 *  [D4] финален прозорец (round_transition, 20 s);
 *  [D5] неприкосновеност: същият сценарий с (a) изключена диагностика, (b) включена,
 *       (c) хвърляща диагностика → идентично поведение на турнира (статуси, видове
 *       resolve, замествания, събития);
 *  [D6] поверителност: никакви имена, токени и т.н. в редовете; ограничена дължина.
 *
 *   cd server && node node_modules/tsx/dist/cli.mjs scripts/checkTournamentAttendanceDiagnostics.ts
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { SERVER_TEAM_A_SEATS, SERVER_TEAM_B_SEATS, type PlayerPublicProfileSnapshot, type Seat, type ServerRoom, type Team } from '../src/core/serverTypes.js'
import {
  ATTENDANCE_LOG_TAG,
  MAX_CHANGE_LINES_PER_MATCH,
  MAX_TRACKED_WAITS,
  STALE_WAIT_MS,
  attendanceParticipantStateKey,
  classifyAttendanceParticipant,
  createAttendanceWaitTracker,
  describeAttendanceBlocker,
  formatAttendanceLogLine,
  type AttendanceBlocker,
  type AttendanceParticipantDiagnostic,
  type AttendanceWaitContext,
} from '../src/diagnostics/tournamentAttendanceDiagnostics.js'
import { createTournamentEconomyStore } from '../src/db/tournamentEconomyStore.js'
import { createTournamentStore } from '../src/db/tournamentStore.js'
import { initializeRoomAuthoritativeGameState } from '../src/game/initializeRoomAuthoritativeGameState.js'
import type { ServerAuthoritativeGameState } from '../src/game/serverGameTypes.js'
import { createTournamentCoordinator } from '../src/tournament/tournamentCoordinator.js'
import { createTournamentScheduler } from '../src/tournament/tournamentScheduler.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) {
    passed += 1
    console.log(`  ok ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`)
  }
}
function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const serverRootPath = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDirectoryPath = join(serverRootPath, 'database', 'migrations')

async function applyMigrations(database: DatabaseSync): Promise<void> {
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec(`CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`)
  const files = (await readdir(migrationsDirectoryPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.sql')
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
  const insertApplied = database.prepare(`INSERT INTO server_migrations (filename) VALUES (?);`)
  for (const filename of files) {
    const sql = (await readFile(join(migrationsDirectoryPath, filename), 'utf8')).trim()
    if (sql.length === 0) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { database.exec(sql); continue }
    database.exec('BEGIN;')
    try {
      database.exec(sql)
      insertApplied.run(filename)
      database.exec('COMMIT;')
    } catch (error) {
      try { database.exec('ROLLBACK;') } catch {}
      throw new Error(`Failed to apply migration ${filename}: ${String(error)}`)
    }
  }
}

const SECRET_NAME_PREFIX = 'SecretDiagName'

function publicProfile(profileId: string, index: number): PlayerPublicProfileSnapshot {
  return {
    profileId, displayName: `${SECRET_NAME_PREFIX} ${index + 1}`, avatarUrl: null, level: 1, rankTitle: 'Test', skillRating: 1000,
    completedGamesCount: 0, wonGamesCount: 0, currentRankGames: 0, nextRankGames: 10, gamesUntilNextRank: 10,
    rankProgressRatio: 0, averageRating: null, totalRatingsCount: null, yellowCoinsBalance: 100_000, galleryImages: [],
    gender: null, likesCount: null, hasLikedByMe: null, isBlockedByMe: null, isVip: false, vipActiveUntil: null,
  }
}

type MatchInfo = {
  matchId: string; roomId: string | null; roundType: string; teamAId: string; teamBId: string; status: string
  attendanceResolutionKind: string | null; deadlineKind: string | null
  attendanceStartedAt: string | null; attendanceDeadlineAt: string | null
}
function getMatches(database: DatabaseSync, tournamentId: string): MatchInfo[] {
  return database.prepare(`
    SELECT tm.match_id AS matchId, tm.room_id AS roomId, tr.round_type AS roundType, tm.team_a_id AS teamAId,
           tm.team_b_id AS teamBId, tm.status, tm.attendance_resolution_kind AS attendanceResolutionKind,
           tm.deadline_kind AS deadlineKind, tm.attendance_started_at AS attendanceStartedAt,
           tm.attendance_deadline_at AS attendanceDeadlineAt
    FROM tournament_matches tm JOIN tournament_rounds tr ON tr.round_id = tm.round_id
    WHERE tm.tournament_id = ? ORDER BY tr.round_index ASC, tm.created_at ASC, tm.match_id ASC;
  `).all(tournamentId) as MatchInfo[]
}
function forceAttendanceDeadlineElapsed(database: DatabaseSync, matchId: string): void {
  database.prepare(`UPDATE tournament_matches SET attendance_deadline_at = '2026-07-30T09:59:00.000Z', no_show_deadline_at = '2026-07-30T09:59:00.000Z' WHERE match_id = ?;`).run(matchId)
}
function forceCountdownElapsed(database: DatabaseSync, matchId: string): void {
  database.prepare(`UPDATE tournament_matches SET game_start_at = '2026-07-30T09:59:00.000Z' WHERE match_id = ?;`).run(matchId)
}
// Точно като coordinator.computeSeatAssignments: записите на отбора са подредени по
// (joined_as, created_at) и заемат SERVER_TEAM_A_SEATS / SERVER_TEAM_B_SEATS по ред.
// (Помощникът от по-старите тестове слага Team B наопаки — тук е нужно ИСТИНСКОТО място.)
function getSeatProfileMap(database: DatabaseSync, match: MatchInfo): Record<Seat, string> {
  const entriesOf = (teamId: string): string[] => (database.prepare(`
    SELECT te.profile_id AS profileId FROM tournament_entries te WHERE te.team_id = ? ORDER BY te.joined_as ASC, te.created_at ASC;
  `).all(teamId) as Array<{ profileId: string }>).map((row) => row.profileId)
  const a = entriesOf(match.teamAId)
  const b = entriesOf(match.teamBId)
  assert(a.length === 2 && b.length === 2, 'each team must have two entries')
  const map = {} as Record<Seat, string>
  SERVER_TEAM_A_SEATS.forEach((seat, i) => { map[seat] = a[i]! })
  SERVER_TEAM_B_SEATS.forEach((seat, i) => { map[seat] = b[i]! })
  return map
}
function endRoom(room: ServerRoom, winnerTeam: Team): ServerRoom {
  const initialized = initializeRoomAuthoritativeGameState(room)
  const state = initialized.game.authoritativeState as ServerAuthoritativeGameState
  const finalScore = winnerTeam === 'A' ? { teamA: 151, teamB: 70 } : { teamA: 70, teamB: 151 }
  return {
    ...initialized,
    status: 'finished',
    game: {
      ...initialized.game, phase: 'finished', stateVersion: initialized.game.stateVersion + 1, updatedAt: Date.now(),
      authoritativeState: {
        ...state, phase: 'match-ended',
        matchEnded: { winnerTeam, targetScore: initialized.config.targetScore, finalScore, endedAt: Date.now() },
        score: { ...state.score, match: finalScore },
      },
    },
  }
}

// ─── Помощни за ръчно изградени стаи (само за describeAttendanceBlocker) ─────
function fakeRoom(status: string, phase: string | null, config: Record<string, unknown>): Pick<ServerRoom, 'status' | 'config' | 'game'> {
  return { status, config, game: { phase } } as unknown as Pick<ServerRoom, 'status' | 'config' | 'game'>
}

type ParsedLine = Record<string, any> & { event: string; matchId: string }
function parseLine(line: string): ParsedLine {
  assert(line.startsWith(`${ATTENDANCE_LOG_TAG} `), `line without tag: ${line.slice(0, 60)}`)
  return JSON.parse(line.slice(ATTENDANCE_LOG_TAG.length + 1)) as ParsedLine
}

console.log('\n=== checkTournamentAttendanceDiagnostics ===\n')

// ═════════════════════════════════════════════════════════════════════════════
console.log('[U1] pure classifier / formatter')
{
  const base = { seat: 'bottom' as Seat, team: 'A' as Team, profileId: 'p-1' }
  const activeBlocker: AttendanceBlocker = describeAttendanceBlocker({ source: 'active_match', roomId: 'room-a', connectionId: null }, fakeRoom('playing', 'bidding', { isPrivateTableOrigin: true }))
  const endedBlocker: AttendanceBlocker = describeAttendanceBlocker({ source: 'replayable_ended_room', roomId: 'room-e', connectionId: 'conn-e' }, fakeRoom('finished', 'finished', { isMatchmakingOrigin: true }))

  const present = classifyAttendanceParticipant({ ...base, present: true, online: true, busy: false, blocker: null, unresolvedReplacement: false })
  check('present → online, no reasons, no blocker', present.present && present.online && present.reasons.length === 0 && present.blocker === null)
  const offline = classifyAttendanceParticipant({ ...base, present: false, online: false, busy: false, blocker: null, unresolvedReplacement: false })
  check('offline → reason "offline"', !offline.present && !offline.online && offline.reasons.join() === 'offline' && offline.blocker === null)
  const busyActive = classifyAttendanceParticipant({ ...base, present: false, online: true, busy: true, blocker: activeBlocker, unresolvedReplacement: false })
  check('busy in an ACTIVE game → "busy_active_match" + blocker id/kind/status', busyActive.online && busyActive.reasons.join() === 'busy_active_match' && busyActive.blocker?.roomId === 'room-a' && busyActive.blocker.roomKind === 'private_table' && busyActive.blocker.roomStatus === 'playing' && busyActive.blocker.gamePhase === 'bidding')
  const busyEnded = classifyAttendanceParticipant({ ...base, present: false, online: true, busy: true, blocker: endedBlocker, unresolvedReplacement: false })
  check('busy in a FINISHED room with replay → "busy_replayable_ended_room" + connection', busyEnded.reasons.join() === 'busy_replayable_ended_room' && busyEnded.blocker?.roomKind === 'matchmaking' && busyEnded.blocker.roomStatus === 'finished' && busyEnded.blocker.connectionId === 'conn-e')
  const busyUnknown = classifyAttendanceParticipant({ ...base, present: false, online: true, busy: true, blocker: null, unresolvedReplacement: false })
  check('busy but the index returned no room → "busy_unclassified" (a mismatch to investigate)', busyUnknown.reasons.join() === 'busy_unclassified' && busyUnknown.blocker === null)
  const replacement = classifyAttendanceParticipant({ ...base, present: false, online: true, busy: false, blocker: null, unresolvedReplacement: true })
  check('unresolved bot replacement → "unresolved_bot_replacement" (while the roster still shows Online)', replacement.online && replacement.reasons.join() === 'unresolved_bot_replacement')
  const combined = classifyAttendanceParticipant({ ...base, present: false, online: false, busy: true, blocker: activeBlocker, unresolvedReplacement: true })
  check('several reasons together are all reported, in a stable order', combined.reasons.join() === 'offline,busy_active_match,unresolved_bot_replacement')
  const nothing = classifyAttendanceParticipant({ ...base, present: false, online: true, busy: false, blocker: null, unresolvedReplacement: false })
  check('missing without any known condition → "unclassified" (never silently dropped)', nothing.reasons.join() === 'unclassified')

  const missingRoom = describeAttendanceBlocker({ source: 'active_match', roomId: 'gone', connectionId: null }, null)
  check('blocking room already gone → roomKind "unknown", roomStatus "missing"', missingRoom.roomKind === 'unknown' && missingRoom.roomStatus === 'missing' && missingRoom.gamePhase === null)
  const kinds = (config: Record<string, unknown>) => describeAttendanceBlocker({ source: 'active_match', roomId: 'x', connectionId: null }, fakeRoom('playing', 'playing', config)).roomKind
  check('room kinds: tournament / guest_trial / private_table / matchmaking / other', kinds({ isTournamentMatchOrigin: true }) === 'tournament' && kinds({ isGuestTrial: true }) === 'guest_trial' && kinds({ isPrivateTableOrigin: true }) === 'private_table' && kinds({ isMatchmakingOrigin: true }) === 'matchmaking' && kinds({}) === 'other')

  check('state key: present vs reasons@source:room:status (game phase is NOT part of it)',
    attendanceParticipantStateKey(present) === 'present' &&
    attendanceParticipantStateKey(offline) === 'offline' &&
    attendanceParticipantStateKey(busyActive) === 'busy_active_match@active_match:room-a:playing' &&
    attendanceParticipantStateKey({ ...busyActive, blocker: { ...activeBlocker, gamePhase: 'playing' } }) === attendanceParticipantStateKey(busyActive))

  const context: AttendanceWaitContext = {
    tournamentId: 't-1', matchId: 'm-1', roomId: 'room-t', roundType: 'semifinal', deadlineKind: 'first_match',
    windowStartedAt: '2026-12-30T21:01:00.000Z', deadlineAt: '2026-12-30T21:04:00.000Z',
    participants: [busyActive, busyEnded, offline, present],
  }
  const line = formatAttendanceLogLine({ event: 'wait_started', context, at: Date.parse('2026-12-30T21:01:25.000Z'), elapsedMs: 25_000 })
  const parsed = parseLine(line)
  check('line is ONE JSON record with the tag; whitelisted top-level fields only',
    !line.includes('\n') && Object.keys(parsed).sort().join() === ['at', 'deadlineAt', 'deadlineKind', 'elapsedMs', 'event', 'matchId', 'participants', 'roomId', 'round', 'tournamentId', 'windowStartedAt'].sort().join(), Object.keys(parsed).join())
  check('each participant: seat, team, profileId, online, present, reasons (+ blocker when busy)',
    parsed.participants.length === 4 &&
    parsed.participants[0].blocker.roomId === 'room-a' && parsed.participants[0].blocker.roomKind === 'private_table' && parsed.participants[0].blocker.source === 'active_match' &&
    parsed.participants[1].blocker.connectionId === 'conn-e' && parsed.participants[1].blocker.source === 'replayable_ended_room' &&
    parsed.participants[2].blocker === undefined && parsed.participants[3].present === true)
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n[U2] tracker: one start, silence while unchanged, bounded volume')
{
  let clock = Date.parse('2026-12-30T21:01:00.000Z')
  const written: string[] = []
  const tracker = createAttendanceWaitTracker({ write: (line) => written.push(line), now: () => clock })
  const mk = (matchId: string, offline: boolean): AttendanceWaitContext => ({
    tournamentId: 't-1', matchId, roomId: `room-${matchId}`, roundType: 'semifinal', deadlineKind: 'first_match',
    windowStartedAt: '2026-12-30T21:01:00.000Z', deadlineAt: '2026-12-30T21:04:00.000Z',
    participants: (['bottom', 'right', 'top', 'left'] as Seat[]).map((seat, index) => classifyAttendanceParticipant({
      seat, team: index % 2 === 0 ? 'A' : 'B', profileId: `p-${index}`, present: !(offline && seat === 'bottom'), online: !(offline && seat === 'bottom'), busy: false, blocker: null, unresolvedReplacement: false,
    })),
  })
  tracker.observe(mk('m-1', true))
  check('first observation → exactly one wait_started', written.length === 1 && parseLine(written[0]!).event === 'wait_started')
  for (let tick = 0; tick < 36; tick += 1) { clock += 5_000; tracker.observe(mk('m-1', true)) }
  check('36 further ticks (3 minutes of 5 s ticks) with unchanged state → 0 new lines', written.length === 1, String(written.length))
  clock += 5_000
  tracker.observe(mk('m-1', false))
  const changed = parseLine(written[1]!)
  check('a real change → one state_changed with from/to for that seat', written.length === 2 && changed.event === 'state_changed' && changed.changes.length === 1 && changed.changes[0].seat === 'bottom' && changed.changes[0].from === 'offline' && changed.changes[0].to === 'present' && changed.changeNumber === 1, JSON.stringify(changed.changes))
  check('elapsedMs counts from the start of the window', changed.elapsedMs === 185_000, String(changed.elapsedMs))

  // флапване: повече от лимита промени → само MAX редове, останалите се броят
  const flapWritten: string[] = []
  const flapTracker = createAttendanceWaitTracker({ write: (line) => flapWritten.push(line), now: () => clock })
  flapTracker.observe(mk('m-flap', false))
  for (let i = 0; i < 60; i += 1) { clock += 5_000; flapTracker.observe(mk('m-flap', i % 2 === 0)) }
  const changeLines = flapWritten.filter((line) => parseLine(line).event === 'state_changed').length
  check(`60 flips → at most ${MAX_CHANGE_LINES_PER_MATCH} state_changed lines`, changeLines === MAX_CHANGE_LINES_PER_MATCH, String(changeLines))
  flapTracker.resolved(mk('m-flap', false), { kind: 'all_present', gameStartAt: '2026-12-30T21:05:00.000Z', botSeats: [] })
  const flapResolved = parseLine(flapWritten[flapWritten.length - 1]!)
  check('wait_resolved reports the changes that were not logged (suppressedChanges) and the logged ones', flapResolved.event === 'wait_resolved' && flapResolved.suppressedChanges === 60 - MAX_CHANGE_LINES_PER_MATCH && flapResolved.changeLines === MAX_CHANGE_LINES_PER_MATCH && flapResolved.observedFromStart === true && flapResolved.resolution === 'all_present', JSON.stringify(flapResolved))
  check('resolved match is forgotten', flapTracker.trackedCount() === 0)

  // ограничена памет
  const memTracker = createAttendanceWaitTracker({ write: () => {}, now: () => clock })
  for (let i = 0; i < MAX_TRACKED_WAITS + 100; i += 1) memTracker.observe(mk(`m-mem-${i}`, true))
  check(`tracked matches are capped at ${MAX_TRACKED_WAITS}`, memTracker.trackedCount() <= MAX_TRACKED_WAITS, String(memTracker.trackedCount()))
  clock += STALE_WAIT_MS + 1_000
  memTracker.observe(mk('m-fresh', true))
  check('matches not seen for a long time are forgotten (abandoned waits do not leak)', memTracker.trackedCount() === 1, String(memTracker.trackedCount()))

  // изолиран вход
  const lateTracker = createAttendanceWaitTracker({ write: (line) => written.push(line), now: () => clock })
  const before = written.length
  lateTracker.resolved(mk('m-late', false), { kind: 'bots_inserted', gameStartAt: null, botSeats: ['bottom'] })
  const late = parseLine(written[before]!)
  check('resolved without an earlier observation → still one line, observedFromStart=false', written.length === before + 1 && late.observedFromStart === false && late.botSeats.join() === 'bottom')
}

// ═════════════════════════════════════════════════════════════════════════════
type Mode = 'off' | 'on' | 'throwing'

async function createHarness(mode: Mode) {
  const tempDir = await mkdtemp(join(tmpdir(), `belot-attendance-diag-${mode}-`))
  const dbPath = join(tempDir, 'test.sqlite')
  const db = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  await applyMigrations(db)
  const tournamentStore = await createTournamentStore(dbPath)
  const economyStore = await createTournamentEconomyStore(dbPath)
  const scheduler = await createTournamentScheduler({
    databaseFilePath: dbPath,
    economyStore,
    now: () => new Date('2026-07-30T10:00:00.000Z'),
    setInterval: () => ({ unref() {} }) as ReturnType<typeof globalThis.setInterval>,
    clearInterval: () => {},
  })
  const profileIds = Array.from({ length: 24 }, (): string => randomUUID())
  profileIds.forEach((profileId, index) => {
    db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?);`).run(profileId, `${SECRET_NAME_PREFIX} ${index + 1}`, `${SECRET_NAME_PREFIX.toLowerCase()} ${index + 1}`)
    db.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000);`).run(profileId)
  })
  const profiles = new Map(profileIds.map((profileId, index) => [profileId, publicProfile(profileId, index)]))
  const rooms = new Map<string, ServerRoom>()
  const onlineProfiles = new Set<string>()
  const busyProfiles = new Set<string>()
  const busyDetails = new Map<string, AttendanceBlocker>()
  const rawLines: string[] = []
  const coordinatorErrors: Array<{ message: string; error: unknown }> = []
  const calls = { online: 0, busy: 0, detail: 0 }

  const coordinator = await createTournamentCoordinator({
    databaseFilePath: dbPath,
    getPublicProfile: (profileId) => profiles.get(profileId) ?? null,
    getRoom: (roomId) => rooms.get(roomId) ?? null,
    commitRoom: (room) => { rooms.set(room.id, room) },
    closeCompletedRoom: (room) => { rooms.delete(room.id) },
    ensureRoomRuntime: () => ({ ok: true }),
    settleTournamentPrizes: (tournamentId) => {
      const result = economyStore.settleTournamentPrizesAtomically(tournamentId, new Date('2026-07-30T12:00:00.000Z'))
      return result.ok ? { ok: true, alreadySettled: result.alreadySettled } : { ok: false, reason: result.reason }
    },
    notifyAssignment: () => {},
    notifyFeederMatchCompleted: () => {},
    notifyFeederScoreProgress: () => {},
    isConnectionAttached: () => false,
    isProfileOnline: (profileId) => { calls.online += 1; return onlineProfiles.has(profileId) },
    isProfileBusyInOtherBelotMatch: (profileId) => { calls.busy += 1; return busyProfiles.has(profileId) },
    ...(mode === 'off'
      ? {}
      : {
          getProfileBusyDetail: (profileId: string) => {
            calls.detail += 1
            if (mode === 'throwing') throw new Error('detail boom')
            return busyDetails.get(profileId) ?? null
          },
          logAttendanceDiagnostic: (line: string) => {
            if (mode === 'throwing') throw new Error('write boom')
            rawLines.push(line)
          },
        }),
    onMatchRoomCreated: () => {},
    notifyParticipationEnded: () => {},
    logError: (message, error) => { coordinatorErrors.push({ message, error }) },
    setInterval: () => ({ unref() {} }) as ReturnType<typeof globalThis.setInterval>,
    clearInterval: () => {},
  })

  let cursor = 0
  function createTournament(name: string): { tournamentId: string; participants: string[] } {
    const participants = profileIds.slice(cursor, cursor + 8)
    cursor += 8
    const created = tournamentStore.createTournament({ kind: 'community', name, creatorProfileId: participants[0]!, visibility: 'public', entryFee: 10_000, startMode: 'fill' })
    assert(created.ok === true, `create failed: ${JSON.stringify(created)}`)
    const tournamentId = created.tournament.tournamentId
    for (const profileId of participants) {
      const joined = economyStore.joinTournamentSoloAtomically(tournamentId, profileId)
      assert(joined.ok === true, `join failed: ${JSON.stringify(joined)}`)
    }
    for (const profileId of participants) onlineProfiles.add(profileId)
    scheduler.tickNow()
    return { tournamentId, participants }
  }

  return {
    mode, db, coordinator, rooms, profileIds, onlineProfiles, busyProfiles, busyDetails, rawLines, coordinatorErrors, calls, createTournament,
    lines: (): ParsedLine[] => rawLines.map(parseLine),
    linesFor: (matchId: string): ParsedLine[] => rawLines.map(parseLine).filter((line) => line.matchId === matchId),
    events: (tournamentId: string): string[] => (db.prepare(`SELECT event_type AS type FROM tournament_events WHERE tournament_id = ? ORDER BY rowid ASC;`).all(tournamentId) as Array<{ type: string }>).map((row) => row.type),
    close: () => { coordinator.close() },
  }
}
type Harness = Awaited<ReturnType<typeof createHarness>>

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n[D1] healthy match: 2 lines, zero extra presence queries')
async function runHealthy(mode: Mode): Promise<{ calls: { online: number; busy: number; detail: number }; lineCount: number; statuses: string[] }> {
  const h = await createHarness(mode)
  const { tournamentId } = h.createTournament(`Healthy ${mode}`)
  h.calls.online = 0; h.calls.busy = 0; h.calls.detail = 0
  h.coordinator.tickNow()
  const matches = getMatches(h.db, tournamentId)
  const result = { calls: { ...h.calls }, lineCount: h.rawLines.length, statuses: matches.map((m) => `${m.status}/${m.attendanceResolutionKind}`) }
  if (mode === 'on') {
    const lines = h.lines()
    check('D1: two semifinals, each resolved all_present on the first tick', matches.length === 2 && matches.every((m) => m.attendanceResolutionKind === 'all_present'), JSON.stringify(result.statuses))
    check('D1: exactly 2 lines per match (wait_started + wait_resolved)', lines.length === 4 && matches.every((m) => h.linesFor(m.matchId).map((l) => l.event).join() === 'wait_started,wait_resolved'), lines.map((l) => l.event).join())
    check('D1: everyone is reported present, online, without reasons', lines.every((l) => l.participants.length === 4 && l.participants.every((p: any) => p.present === true && p.online === true && p.reasons.length === 0 && p.blocker === undefined)))
    const resolved = lines.find((l) => l.event === 'wait_resolved')!
    check('D1: wait_resolved carries resolution, gameStartAt and window times', resolved.resolution === 'all_present' && typeof resolved.gameStartAt === 'string' && resolved.botSeats.length === 0 && resolved.deadlineKind === 'first_match' && typeof resolved.windowStartedAt === 'string' && typeof resolved.deadlineAt === 'string')
    check('D1: first-match window is 180 s', Math.abs(Date.parse(resolved.deadlineAt) - Date.parse(resolved.windowStartedAt) - 180_000) <= 1_000, `${resolved.windowStartedAt} → ${resolved.deadlineAt}`)
    check('D1: elapsedMs is small and non-negative on an immediate resolve', typeof resolved.elapsedMs === 'number' && resolved.elapsedMs >= 0 && resolved.elapsedMs < 30_000, String(resolved.elapsedMs))
    h.coordinator.tickNow()
    h.coordinator.tickNow()
    check('D1: later ticks write nothing more', h.rawLines.length === 4, String(h.rawLines.length))
  }
  h.close()
  return result
}
{
  const off = await runHealthy('off')
  const on = await runHealthy('on')
  check('D1: presence-query counts are IDENTICAL with and without diagnostics (online/busy)', off.calls.online === on.calls.online && off.calls.busy === on.calls.busy, JSON.stringify({ off: off.calls, on: on.calls }))
  check('D1: the busy-detail lookup is never called when nobody is missing', on.calls.detail === 0)
  check('D1: with diagnostics off nothing is written', off.lineCount === 0)
  check('D1: identical outcome (statuses/resolution kinds)', off.statuses.join() === on.statuses.join(), JSON.stringify({ off: off.statuses, on: on.statuses }))
}

// ═════════════════════════════════════════════════════════════════════════════
// Сценарий (общ за D2/D3/D5): всичко се определя по МЯСТО в мача, не по профил —
// така е сравним между трите режима независимо от разпределението на играчите.
type ScriptSummary = {
  steps: Array<{ label: string; matches: string[]; replacements: string[]; events: string[] }>
  coordinatorErrors: number
}

async function runScript(mode: Mode, assertions: boolean): Promise<ScriptSummary> {
  const h: Harness = await createHarness(mode)
  const summary: ScriptSummary = { steps: [], coordinatorErrors: 0 }
  const { tournamentId, participants } = h.createTournament(`Script ${mode}`)
  const matches0 = getMatches(h.db, tournamentId)
  assert(matches0.length === 2, `expected 2 first-round matches, got ${matches0.length}`)
  const [mA, mB] = matches0 as [MatchInfo, MatchInfo]
  const seatsA = getSeatProfileMap(h.db, mA)
  const seatsB = getSeatProfileMap(h.db, mB)
  const indexOf = (profileId: string): number => participants.indexOf(profileId)
  const matchIndexOf = (matchId: string): number => (matchId === mA.matchId ? 0 : 1)

  function snapshot(label: string): void {
    const current = getMatches(h.db, tournamentId)
    const replacementRows = h.db.prepare(`SELECT match_id AS matchId, assigned_seat AS seat, status FROM tournament_match_no_show_replacements WHERE tournament_id = ? AND match_id IN (?, ?);`).all(tournamentId, mA.matchId, mB.matchId) as Array<{ matchId: string; seat: string; status: string }>
    summary.steps.push({
      label,
      matches: current.map((m) => `${matchIndexOf(m.matchId)}:${m.status}/${m.attendanceResolutionKind ?? '-'}`),
      replacements: replacementRows.map((r) => `${matchIndexOf(r.matchId)}:${r.seat}:${r.status}`).sort(),
      events: h.events(tournamentId),
    })
  }
  const tick = (): void => { h.coordinator.tickNow() }

  // ── Начално състояние ─────────────────────────────────────────────────────
  // Мач A: bottom = зает в АКТИВНА игра; top = офлайн; left = зает в приключила стая
  //        с „Преиграй“; right = наличен.
  h.busyProfiles.add(seatsA.bottom)
  h.busyDetails.set(seatsA.bottom, describeAttendanceBlocker({ source: 'active_match', roomId: 'room-active-1', connectionId: null }, fakeRoom('playing', 'playing', { isPrivateTableOrigin: true })))
  h.onlineProfiles.delete(seatsA.top)
  h.busyProfiles.add(seatsA.left)
  h.busyDetails.set(seatsA.left, describeAttendanceBlocker({ source: 'replayable_ended_room', roomId: 'room-ended-1', connectionId: 'conn-left-1' }, fakeRoom('finished', 'finished', { isMatchmakingOrigin: true })))
  // Мач B: bottom = неразрешено заместване (онлайн в UI!); left = зает без референция;
  //        top = офлайн + зает в активна игра; right = наличен.
  h.db.prepare(`
    INSERT INTO tournament_match_no_show_replacements (replacement_id, tournament_id, match_id, room_id, assigned_profile_id, assigned_seat, status, reconnect_token)
    VALUES (?, ?, ?, ?, ?, 'bottom', 'active', ?);
  `).run(randomUUID(), tournamentId, mA.matchId, 'room-previous-round', seatsB.bottom, randomUUID())
  h.busyProfiles.add(seatsB.left)
  h.onlineProfiles.delete(seatsB.top)
  h.busyProfiles.add(seatsB.top)
  h.busyDetails.set(seatsB.top, describeAttendanceBlocker({ source: 'active_match', roomId: 'room-active-2', connectionId: null }, fakeRoom('playing', 'bidding', { isGuestTrial: true })))

  tick()
  snapshot('tick1')
  const afterFirst = h.rawLines.length
  if (assertions) {
    const a = h.linesFor(mA.matchId)
    const b = h.linesFor(mB.matchId)
    check('D2: both waiting matches log exactly one wait_started each at the first tick', a.length === 1 && b.length === 1 && a[0]!.event === 'wait_started' && b[0]!.event === 'wait_started', `${a.length}/${b.length}`)
    const pa = (seat: Seat) => a[0]!.participants.find((p: any) => p.seat === seat)
    const pb = (seat: Seat) => b[0]!.participants.find((p: any) => p.seat === seat)
    check('D2/A bottom: online, NOT available, busy_active_match with room id / kind / status', pa('bottom').online === true && pa('bottom').present === false && pa('bottom').reasons.join() === 'busy_active_match' && pa('bottom').blocker.roomId === 'room-active-1' && pa('bottom').blocker.roomKind === 'private_table' && pa('bottom').blocker.roomStatus === 'playing' && pa('bottom').blocker.source === 'active_match', JSON.stringify(pa('bottom')))
    check('D2/A top: offline → reason "offline", no blocker', pa('top').online === false && pa('top').present === false && pa('top').reasons.join() === 'offline' && pa('top').blocker === undefined, JSON.stringify(pa('top')))
    check('D2/A left: online, busy_replayable_ended_room, FINISHED room + connection id', pa('left').online === true && pa('left').reasons.join() === 'busy_replayable_ended_room' && pa('left').blocker.roomId === 'room-ended-1' && pa('left').blocker.roomStatus === 'finished' && pa('left').blocker.roomKind === 'matchmaking' && pa('left').blocker.connectionId === 'conn-left-1' && pa('left').blocker.source === 'replayable_ended_room', JSON.stringify(pa('left')))
    check('D2/A right: available', pa('right').present === true && pa('right').online === true && pa('right').reasons.length === 0)
    check('D2/B bottom: online in the roster but "unresolved_bot_replacement"', pb('bottom').online === true && pb('bottom').present === false && pb('bottom').reasons.join() === 'unresolved_bot_replacement' && pb('bottom').blocker === undefined, JSON.stringify(pb('bottom')))
    check('D2/B left: busy but no blocking room reported → "busy_unclassified"', pb('left').online === true && pb('left').reasons.join() === 'busy_unclassified' && pb('left').blocker === undefined, JSON.stringify(pb('left')))
    check('D2/B top: offline AND busy in an active (guest_trial) game → both reasons + blocker', pb('top').online === false && pb('top').reasons.join() === 'offline,busy_active_match' && pb('top').blocker.roomKind === 'guest_trial' && pb('top').blocker.gamePhase === 'bidding', JSON.stringify(pb('top')))
    check('D2: the busy-detail lookup was called only for busy participants that were already missing (A bottom, A left, B left, B top)', h.calls.detail === 4, String(h.calls.detail))
    check('D2: line carries tournament / match / room ids, round and the window', a[0]!.tournamentId === tournamentId && a[0]!.matchId === mA.matchId && typeof a[0]!.roomId === 'string' && a[0]!.round === mA.roundType && a[0]!.deadlineKind === 'first_match' && typeof a[0]!.deadlineAt === 'string' && typeof a[0]!.windowStartedAt === 'string')
  }

  for (let i = 0; i < 6; i += 1) tick()
  snapshot('ticks2-7')
  if (assertions) check('D2: 6 more ticks with unchanged state → ZERO new lines (not one per 5 s tick)', h.rawLines.length === afterFirst, `${afterFirst} → ${h.rawLines.length}`)

  // ── Промяна: top в A се връща онлайн ─────────────────────────────────────
  h.onlineProfiles.add(seatsA.top)
  tick()
  snapshot('A.top online')
  if (assertions) {
    const a = h.linesFor(mA.matchId)
    check('D2: A.top comes online → exactly one new line for A, none for B', h.rawLines.length === afterFirst + 1 && a.length === 2 && h.linesFor(mB.matchId).length === 1)
    const change = a[1]!
    check('D2: state_changed lists seat, from → to', change.event === 'state_changed' && change.changes.length === 1 && change.changes[0].seat === 'top' && change.changes[0].from === 'offline' && change.changes[0].to === 'present' && change.changeNumber === 1, JSON.stringify(change.changes))
    check('D2: …and the full participant picture at that moment', change.participants.find((p: any) => p.seat === 'top').present === true && change.participants.find((p: any) => p.seat === 'bottom').reasons.join() === 'busy_active_match' && change.elapsedMs >= 0)
  }

  // ── Само фазата на блокиращата игра се променя → без ред; сменя се стаята → ред ──
  const blockerA = h.busyDetails.get(seatsA.bottom)!
  h.busyDetails.set(seatsA.bottom, { ...blockerA, gamePhase: 'playing' })
  tick()
  snapshot('A.bottom phase only')
  const linesBeforeRoomChange = h.rawLines.length
  if (assertions) check('D2: the blocking game moves to another PHASE only → no line', h.rawLines.length === afterFirst + 1)
  h.busyDetails.set(seatsA.bottom, { ...blockerA, roomId: 'room-active-3', gamePhase: 'playing' })
  tick()
  snapshot('A.bottom other room')
  if (assertions) {
    const last = h.linesFor(mA.matchId).at(-1)!
    check('D2: blocked by a DIFFERENT room → one state_changed naming old and new blocker', h.rawLines.length === linesBeforeRoomChange + 1 && last.event === 'state_changed' && last.changes[0].seat === 'bottom' && String(last.changes[0].from).includes('room-active-1') && String(last.changes[0].to).includes('room-active-3'), JSON.stringify(last.changes))
  }

  // ── A.left: освобождава се от приключилата стая ──────────────────────────
  h.busyProfiles.delete(seatsA.left)
  tick()
  snapshot('A.left free')
  if (assertions) {
    const last = h.linesFor(mA.matchId).at(-1)!
    check('D2: A.left is released → state_changed busy_replayable_ended_room → present', last.event === 'state_changed' && last.changes[0].seat === 'left' && String(last.changes[0].from).startsWith('busy_replayable_ended_room') && last.changes[0].to === 'present', JSON.stringify(last.changes))
  }

  // ── A.bottom се освобождава → all_present: state_changed + wait_resolved ──
  const beforeResolve = h.rawLines.length
  h.busyProfiles.delete(seatsA.bottom)
  tick()
  snapshot('A all present')
  if (assertions) {
    const a = h.linesFor(mA.matchId)
    const tail = a.slice(-2)
    check('D3: last blocker leaves → in the SAME tick: state_changed then wait_resolved(all_present)', h.rawLines.length === beforeResolve + 2 && tail[0]!.event === 'state_changed' && tail[1]!.event === 'wait_resolved' && tail[1]!.resolution === 'all_present', tail.map((l) => l.event).join())
    const resolved = tail[1]!
    check('D3: wait_resolved: observedFromStart, number of change lines, gameStartAt, no bots', resolved.observedFromStart === true && resolved.changeLines === 4 && resolved.suppressedChanges === 0 && typeof resolved.gameStartAt === 'string' && resolved.botSeats.length === 0 && resolved.participants.every((p: any) => p.present === true), JSON.stringify({ o: resolved.observedFromStart, c: resolved.changeLines, s: resolved.suppressedChanges }))
    const matchA = getMatches(h.db, tournamentId).find((m) => m.matchId === mA.matchId)!
    check('D3: the database agrees (countdown / all_present, game_start_at = the logged one)', matchA.status === 'countdown' && matchA.attendanceResolutionKind === 'all_present' && (h.db.prepare(`SELECT game_start_at AS g FROM tournament_matches WHERE match_id = ?;`).get(mA.matchId) as { g: string }).g === resolved.gameStartAt)
    const linesA = h.linesFor(mA.matchId).length
    tick(); tick()
    check('D3: after the resolve nothing more is written for A', h.linesFor(mA.matchId).length === linesA)
  }

  // ── Мач B: срокът изтича → bots_inserted ─────────────────────────────────
  const beforeBots = h.rawLines.length
  forceAttendanceDeadlineElapsed(h.db, mB.matchId)
  tick()
  snapshot('B deadline')
  if (assertions) {
    const b = h.linesFor(mB.matchId)
    const resolved = b.at(-1)!
    check('D3: deadline passes → wait_resolved(bots_inserted) with the seats given to bots', resolved.event === 'wait_resolved' && resolved.resolution === 'bots_inserted' && [...resolved.botSeats].sort().join() === ['bottom', 'left', 'top'].sort().join(), JSON.stringify(resolved.botSeats))
    check('D3: reasons are those at the moment of the DECISION (not changed by the inserted replacements)', resolved.participants.find((p: any) => p.seat === 'bottom').reasons.join() === 'unresolved_bot_replacement' && resolved.participants.find((p: any) => p.seat === 'left').reasons.join() === 'busy_unclassified' && resolved.participants.find((p: any) => p.seat === 'top').reasons.join() === 'offline,busy_active_match' && resolved.participants.find((p: any) => p.seat === 'right').present === true)
    check('D3: gameStartAt is the real one; one line only at the end (no state change happened before)', typeof resolved.gameStartAt === 'string' && h.rawLines.length === beforeBots + 1 && b.length === 2, `${b.length}`)
    const rows = h.db.prepare(`SELECT assigned_seat AS seat, assigned_profile_id AS profileId FROM tournament_match_no_show_replacements WHERE match_id = ? ORDER BY assigned_seat;`).all(mB.matchId) as Array<{ seat: string; profileId: string }>
    check('D3: the replacement rows in the database match the logged botSeats', rows.map((r) => r.seat).sort().join() === [...resolved.botSeats].sort().join() && rows.every((r) => indexOf(r.profileId) >= 0))
    const total = h.rawLines.length
    tick(); tick(); tick()
    check('D3: more ticks after the resolve → still nothing', h.rawLines.length === total)
  }

  summary.coordinatorErrors = h.coordinatorErrors.length
  if (assertions) {
    check('D2/D3: no coordinator errors with diagnostics on', h.coordinatorErrors.length === 0, JSON.stringify(h.coordinatorErrors.map((e) => e.message)))
    check('D6: every line is one short JSON record', h.rawLines.every((line) => !line.includes('\n') && line.length < 3_000), String(Math.max(...h.rawLines.map((l) => l.length))))
    const joined = h.rawLines.join('\n')
    const tokens = [...h.rooms.values()].flatMap((room) => (['bottom', 'right', 'top', 'left'] as Seat[]).map((seat) => {
      const participant = room.seats[seat].participant
      return participant?.kind === 'human' ? (participant.reconnectToken ?? null) : null
    })).filter((token): token is string => token !== null)
    check('D6: no display names in any line', !joined.includes(SECRET_NAME_PREFIX))
    check('D6: no reconnect tokens in any line', tokens.every((token) => !joined.includes(token)))
    check('D6: only opaque ids are used for participants (profileId = UUID)', h.lines().every((line) => line.participants.every((p: any) => /^[0-9a-f-]{36}$/.test(p.profileId))))
    const stateful = h.lines().filter((l) => l.event !== 'wait_started').length
    check('D2/D3: total volume for the scenario is tiny (2 starts + 4 changes + 2 resolves = 8 lines for 2 matches over ~14 ticks)', h.rawLines.length === 8 && stateful === 6, `${h.rawLines.length}/${stateful}`)
  }

  // ── Финален прозорец (round_transition) — само за „on“ ──────────────────
  if (assertions) {
    const t2 = h.createTournament('Final window')
    const semis = getMatches(h.db, t2.tournamentId)
    h.coordinator.tickNow()
    for (const m of semis) forceCountdownElapsed(h.db, m.matchId)
    h.coordinator.tickNow()
    const afterSemisStart = getMatches(h.db, t2.tournamentId)
    h.coordinator.onTournamentRoomCompleted(endRoom(h.rooms.get(afterSemisStart[0]!.roomId!)!, 'A'))
    h.coordinator.onTournamentRoomCompleted(endRoom(h.rooms.get(afterSemisStart[1]!.roomId!)!, 'B'))
    const finalists = getSeatProfileMap(h.db, afterSemisStart[0]!)
    h.busyProfiles.add(finalists.bottom)
    h.busyDetails.set(finalists.bottom, describeAttendanceBlocker({ source: 'active_match', roomId: 'room-other', connectionId: null }, fakeRoom('playing', 'playing', {})))
    const beforeFinal = h.rawLines.length
    h.coordinator.tickNow()
    const finalMatch = getMatches(h.db, t2.tournamentId).find((m) => m.roundType === 'final')
    if (finalMatch === undefined) {
      check('D4: final match was created', false)
    } else {
      const finalLines = h.linesFor(finalMatch.matchId)
      const started = finalLines[0]
      check('D4: the final window logs wait_started with deadlineKind round_transition', started !== undefined && started.event === 'wait_started' && started.deadlineKind === 'round_transition' && started.round === 'final', JSON.stringify(started?.deadlineKind))
      check('D4: the final window is ~20 s and the busy finalist is named with the blocking room',
        started !== undefined && Math.abs(Date.parse(started.deadlineAt) - Date.parse(started.windowStartedAt) - 20_000) <= 1_000 &&
        started.participants.some((p: any) => p.profileId === finalists.bottom && p.reasons.join() === 'busy_active_match' && p.blocker.roomId === 'room-other'))
      check('D4: nothing else logged for the final at the same tick', h.rawLines.length >= beforeFinal + 1 && finalLines.length === 1)
    }
    check('D4: no coordinator errors in the final window', h.coordinatorErrors.length === 0)
    summary.steps.push({ label: 'final-window', matches: [], replacements: [], events: [] })
  }

  h.close()
  return summary
}

console.log('\n[D2–D4, D6] mixed scenario with diagnostics ON')
const summaryOn = await runScript('on', true)

console.log('\n[D5] non-interference: off vs on vs throwing diagnostics')
{
  const summaryOff = await runScript('off', false)
  const summaryThrowing = await runScript('throwing', false)
  // „final-window“ е само в режим „on“ — не участва в сравнението
  const comparable = (summary: ScriptSummary) => summary.steps.filter((step) => step.label !== 'final-window')
  const sameSteps = (x: ScriptSummary, y: ScriptSummary): { same: boolean; firstDifference: string } => {
    const a = comparable(x)
    const b = comparable(y)
    if (a.length !== b.length) return { same: false, firstDifference: `step count ${a.length} vs ${b.length}` }
    for (let i = 0; i < a.length; i += 1) {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return { same: false, firstDifference: `${a[i]!.label}: ${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])}` }
    }
    return { same: true, firstDifference: '' }
  }
  const offVsOn = sameSteps(summaryOff, summaryOn)
  const offVsThrowing = sameSteps(summaryOff, summaryThrowing)
  check('D5: diagnostics ON → identical statuses, resolution kinds, replacements and events at EVERY step', offVsOn.same, offVsOn.firstDifference)
  check('D5: diagnostics that THROW (write and busy-detail) → identical behavior at every step', offVsThrowing.same, offVsThrowing.firstDifference)
  const finalOff = comparable(summaryOff).at(-1)!
  check('D5: the scenario really exercised both outcomes (A all_present, B bots_inserted with 3 replacements)', finalOff.matches.includes('0:countdown/all_present') && finalOff.matches.includes('1:countdown/bots_inserted') && finalOff.replacements.filter((r) => r.startsWith('1:')).length === 3, JSON.stringify(finalOff))
  check('D5: the tick never failed because of diagnostics (no "tick failed" errors in any mode)', summaryOff.coordinatorErrors === 0 && summaryOn.coordinatorErrors === 0, `${summaryOff.coordinatorErrors}/${summaryOn.coordinatorErrors}/${summaryThrowing.coordinatorErrors}`)
  check('D5: throwing diagnostics are reported at most ONCE (not on every tick)', summaryThrowing.coordinatorErrors === 1, String(summaryThrowing.coordinatorErrors))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

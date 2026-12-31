/**
 * checkTournamentAutoExitBoundary.ts — граница на автоматичното извеждане (Етап 3, целева проверка).
 *
 * In-process (реален SQLite + реален createTournamentCoordinator, шаблонът на checkTournamentBusyParticipantAttendance.ts):
 * извеждането продължава САМО докато мачът чака явяване. Не продължава:
 *   [G1] след края на изчакването (all_present) — дори участникът отново да е зает;
 *   [G2] след изтичане на срока (вмъкнат бот) — дори участникът още да е зает и освобождаването да не е успяло;
 *   [G3] за отпаднал участник (entry = eliminated);
 *   [G4] за отменен турнир;
 *  и `pending` / `retry_later` / `refused` не се броят за освобождаване (мачът чака), а успехът — да.
 *  Етап 5 [P]: roster `presence` (online / in_other_game / offline / unknown) и известието за автоматично извеждане
 *  (само при реално освобождаване със статус `left`; не при pending / още заето / not_participating; еднократно).
 *
 *   cd server && node node_modules/tsx/dist/cli.mjs scripts/checkTournamentAutoExitBoundary.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type { PlayerPublicProfileSnapshot, ServerRoom } from '../src/core/serverTypes.js'
import { VOLUNTARY_LEAVE_LEFT, VOLUNTARY_LEAVE_NOT_PARTICIPATING, VOLUNTARY_LEAVE_PENDING, voluntaryLeaveRetryLater, voluntaryLeaveRefused, type VoluntaryLeaveOutcome } from '../src/core/voluntaryLeave.js'
import { createTournamentEconomyStore } from '../src/db/tournamentEconomyStore.js'
import { createTournamentStore } from '../src/db/tournamentStore.js'
import { createTournamentCoordinator } from '../src/tournament/tournamentCoordinator.js'
import { createTournamentScheduler } from '../src/tournament/tournamentScheduler.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) { passed += 1; console.log(`  ok ${label}`) } else { failed += 1; console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`) }
}
function assert(condition: boolean, message: string): asserts condition { if (!condition) throw new Error(message) }

const migrationsDirectoryPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
async function applyMigrations(database: DatabaseSync): Promise<void> {
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec(`CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`)
  const files = (await readdir(migrationsDirectoryPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.sql').map((entry) => entry.name).sort((a, b) => a.localeCompare(b, 'en'))
  const insertApplied = database.prepare(`INSERT INTO server_migrations (filename) VALUES (?);`)
  for (const filename of files) {
    const sql = (await readFile(join(migrationsDirectoryPath, filename), 'utf8')).trim()
    if (sql.length === 0) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { database.exec(sql); continue }
    database.exec('BEGIN;')
    try { database.exec(sql); insertApplied.run(filename); database.exec('COMMIT;') } catch (error) {
      try { database.exec('ROLLBACK;') } catch { /* ignore */ }
      throw new Error(`Failed to apply migration ${filename}: ${String(error)}`)
    }
  }
}
function publicProfile(profileId: string, index: number): PlayerPublicProfileSnapshot {
  return {
    profileId, displayName: `Exit Player ${index + 1}`, avatarUrl: null, level: 1, rankTitle: 'Test', skillRating: 1000,
    completedGamesCount: 0, wonGamesCount: 0, currentRankGames: 0, nextRankGames: 10, gamesUntilNextRank: 10,
    rankProgressRatio: 0, averageRating: null, totalRatingsCount: null, yellowCoinsBalance: 100_000, galleryImages: [],
    gender: null, likesCount: null, hasLikedByMe: null, isBlockedByMe: null,
  }
}

console.log('\n=== checkTournamentAutoExitBoundary ===\n')
const tempDir = await mkdtemp(join(tmpdir(), 'belot-autoexit-boundary-'))
const dbPath = join(tempDir, 'test.sqlite')
const db = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
await applyMigrations(db)
const tournamentStore = await createTournamentStore(dbPath)
const economyStore = await createTournamentEconomyStore(dbPath)
const scheduler = await createTournamentScheduler({
  databaseFilePath: dbPath, economyStore, now: () => new Date('2026-07-30T10:00:00.000Z'),
  setInterval: () => ({ unref() {} }) as ReturnType<typeof globalThis.setInterval>, clearInterval: () => {},
})
const profileIds = Array.from({ length: 48 }, () => randomUUID())
profileIds.forEach((profileId, index) => {
  db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?);`).run(profileId, `Exit Player ${index + 1}`, `exit player ${index + 1}`)
  db.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000);`).run(profileId)
})
const profiles = new Map(profileIds.map((profileId, index) => [profileId, publicProfile(profileId, index)]))
const rooms = new Map<string, ServerRoom>()
const online = new Set<string>()
const busyOrdinary = new Set<string>()
const releaseCalls: string[] = []
let releaseMode: 'pending' | 'retry' | 'refused' | 'left' | 'not_participating' = 'pending'
// Етап 5: профили, чиято заетост „не може да се установи“ (недостъпно хранилище) — за roster presence.
const occupancyUnknown = new Set<string>()
const autoExitNotices: string[] = []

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
  notifyAssignment: () => {}, notifyFeederMatchCompleted: () => {}, notifyFeederScoreProgress: () => {},
  isConnectionAttached: () => false,
  isProfileOnline: (profileId) => online.has(profileId),
  isProfileBusyInOtherBelotMatch: () => false,
  isProfileBusyInOtherGame: (profileId) => busyOrdinary.has(profileId) || occupancyUnknown.has(profileId),
  getProfileOrdinaryGameOccupancy: (profileId) => (busyOrdinary.has(profileId) ? 'busy' : occupancyUnknown.has(profileId) ? 'unknown' : 'free'),
  notifyAutoExit: (profileId) => { autoExitNotices.push(profileId) },
  releaseProfileFromOrdinaryGames: (profileId): VoluntaryLeaveOutcome => {
    releaseCalls.push(profileId)
    if (releaseMode === 'left') { busyOrdinary.delete(profileId); return VOLUNTARY_LEAVE_LEFT }
    if (releaseMode === 'not_participating') { busyOrdinary.delete(profileId); return VOLUNTARY_LEAVE_NOT_PARTICIPATING }
    if (releaseMode === 'pending') return VOLUNTARY_LEAVE_PENDING
    if (releaseMode === 'retry') return voluntaryLeaveRetryLater('storage_unavailable')
    return voluntaryLeaveRefused('rule')
  },
  notifyParticipationEnded: () => {},
  setInterval: () => ({ unref() {} }) as ReturnType<typeof globalThis.setInterval>, clearInterval: () => {},
})

let cursor = 0
function startTournament(name: string): { tournamentId: string; participants: string[] } {
  const participants = profileIds.slice(cursor, cursor + 8)
  cursor += 8
  const created = tournamentStore.createTournament({ kind: 'community', name, creatorProfileId: participants[0]!, visibility: 'public', entryFee: 10_000, startMode: 'fill' })
  assert(created.ok === true, `create failed: ${JSON.stringify(created)}`)
  const tournamentId = created.tournament.tournamentId
  for (const profileId of participants) assert(economyStore.joinTournamentSoloAtomically(tournamentId, profileId).ok === true, 'join')
  for (const p of participants) online.add(p)
  scheduler.tickNow()
  return { tournamentId, participants }
}
const matchOf = (tournamentId: string, profileId: string) => db.prepare(`
  SELECT tm.match_id AS matchId, tm.status, tm.attendance_resolution_kind AS kind FROM tournament_matches tm
  WHERE tm.tournament_id = ? AND EXISTS (SELECT 1 FROM tournament_entries te WHERE te.tournament_id = tm.tournament_id AND te.profile_id = ? AND te.team_id IN (tm.team_a_id, tm.team_b_id))
`).get(tournamentId, profileId) as { matchId: string; status: string; kind: string | null }
const callsFor = (profileId: string): number => releaseCalls.filter((p) => p === profileId).length

// ── G1: чака → pending/retry/refused НЕ освобождават; success → all_present; после повторна заетост не се пипа ──
{
  const { tournamentId, participants } = startTournament('Exit G1')
  const x = participants[3]!
  busyOrdinary.add(x)
  for (const mode of ['pending', 'retry', 'refused'] as const) {
    releaseMode = mode
    coordinator.tickNow()
    const m = matchOf(tournamentId, x)
    check(`[G1] ${mode}: участникът остава заето, мачът чака (awaiting_players, без разрешаване)`, m.status === 'awaiting_players' && m.kind === null, JSON.stringify(m))
  }
  check('[G1] опитът се повтаря на всеки тик, докато изчакването тече', callsFor(x) === 3, String(callsFor(x)))
  releaseMode = 'left'
  coordinator.tickNow()
  const resolved = matchOf(tournamentId, x)
  check('[G1] успешно освобождаване → all_present в същия тик (таймерът тръгва едва сега)', resolved.status === 'countdown' && resolved.kind === 'all_present', JSON.stringify(resolved))
  const before = callsFor(x)
  busyOrdinary.add(x) // „отново зает“ СЛЕД края на изчакването
  releaseMode = 'left'
  coordinator.tickNow(); coordinator.tickNow()
  check('[G1] след края на изчакването (all_present) извеждането НЕ продължава', callsFor(x) === before, `${callsFor(x)} vs ${before}`)
  busyOrdinary.delete(x)
}

// ── G2: изтекъл срок → бот; извеждане не продължава ──
{
  releaseMode = 'pending'
  const { tournamentId, participants } = startTournament('Exit G2')
  const x = participants[5]!
  busyOrdinary.add(x)
  coordinator.tickNow()
  const waiting = matchOf(tournamentId, x)
  check('[G2] преди срока опитът върви (поне 1 повикване), мачът чака', callsFor(x) >= 1 && waiting.status === 'awaiting_players', JSON.stringify(waiting))
  const before = callsFor(x)
  db.prepare(`UPDATE tournament_matches SET attendance_deadline_at = '2026-07-30T09:59:00.000Z', no_show_deadline_at = '2026-07-30T09:59:00.000Z' WHERE match_id = ?;`).run(waiting.matchId)
  coordinator.tickNow()
  const afterDeadline = matchOf(tournamentId, x)
  check('[G2] срокът изтече → съществуващият бот (bots_inserted); в този тик извеждане не се опитва', afterDeadline.kind === 'bots_inserted' && callsFor(x) === before, JSON.stringify({ afterDeadline, calls: callsFor(x), before }))
  coordinator.tickNow(); coordinator.tickNow()
  check('[G2] нататък (countdown / in_progress) извеждане не продължава', callsFor(x) === before, `${callsFor(x)} vs ${before}`)
  busyOrdinary.delete(x)
}

// ── G3: отпаднал участник ──
{
  releaseMode = 'pending'
  const { tournamentId, participants } = startTournament('Exit G3')
  const x = participants[2]!
  db.prepare(`UPDATE tournament_entries SET status = 'eliminated' WHERE tournament_id = ? AND profile_id = ?`).run(tournamentId, x)
  busyOrdinary.add(x)
  coordinator.tickNow(); coordinator.tickNow()
  check('[G3] отпаднал участник (eliminated) не се извежда', callsFor(x) === 0, String(callsFor(x)))
  check('[G3] getStartedTournamentIdForProfile: отпаднал → null', coordinator.getStartedTournamentIdForProfile(x) === null)
  busyOrdinary.delete(x)
}

// ── G4: отменен турнир ──
{
  releaseMode = 'pending'
  const { tournamentId, participants } = startTournament('Exit G4')
  const x = participants[6]!
  busyOrdinary.add(x)
  coordinator.tickNow()
  const before = callsFor(x)
  check('[G4] преди отмяната опитът върви', before >= 1, String(before))
  check('[G4] участникът е в стартиран турнир', coordinator.getStartedTournamentIdForProfile(x) === tournamentId)
  db.prepare(`UPDATE tournaments SET status = 'cancelled' WHERE tournament_id = ?`).run(tournamentId)
  coordinator.tickNow(); coordinator.tickNow()
  check('[G4] след отмяна на турнира извеждане не продължава', callsFor(x) === before, `${callsFor(x)} vs ${before}`)
  check('[G4] отменен турнир: getStartedTournamentIdForProfile → null (няма забрана)', coordinator.getStartedTournamentIdForProfile(x) === null)
  busyOrdinary.delete(x)
}

// ── P (Етап 5): roster presence + известие за автоматично извеждане ──
{
  autoExitNotices.length = 0 // известията от G1 (валидно успешно извеждане) не се броят тук
  releaseMode = 'pending'
  const { tournamentId, participants } = startTournament('Exit P')
  const anchor = matchOf(tournamentId, participants[0]!)
  const matchRow = db.prepare(`SELECT room_id AS roomId, team_a_id AS a, team_b_id AS b FROM tournament_matches WHERE match_id = ?`).get(anchor.matchId) as { roomId: string | null; a: string; b: string }
  const four = (db.prepare(`SELECT profile_id AS p FROM tournament_entries WHERE tournament_id = ? AND team_id IN (?, ?)`).all(tournamentId, matchRow.a, matchRow.b) as Array<{ p: string }>).map((r) => r.p)
  check('[P] мачът има четирима участници', four.length === 4, String(four.length))
  const [busy, offline, unknown, free] = four as [string, string, string, string]
  busyOrdinary.add(busy); online.delete(offline); occupancyUnknown.add(unknown)
  const rosterOf = (): Map<string, { presence: string; isOnline: boolean }> => {
    const room = [...rooms.values()].find((r) => r.config.tournamentMatchId === anchor.matchId) ?? null
    const roster = room?.config.tournamentAttendance?.roster ?? []
    const byName = new Map(roster.map((entry) => [entry.displayName, { presence: entry.presence as string, isOnline: entry.isOnline }]))
    return new Map(four.map((p) => [p, byName.get(profiles.get(p)!.displayName) ?? { presence: 'missing', isOnline: false }]))
  }
  coordinator.tickNow()
  let roster = rosterOf()
  check('[P] зает в друга игра → in_other_game (не „Онлайн“, не „Офлайн“)', roster.get(busy)?.presence === 'in_other_game' && roster.get(busy)?.isOnline === false, JSON.stringify(roster.get(busy)))
  check('[P] без връзка → offline', roster.get(offline)?.presence === 'offline' && roster.get(offline)?.isOnline === false, JSON.stringify(roster.get(offline)))
  check('[P] заетостта не може да се установи → unknown (не подвежда с „Онлайн“)', roster.get(unknown)?.presence === 'unknown' && roster.get(unknown)?.isOnline === false, JSON.stringify(roster.get(unknown)))
  check('[P] свободен на линия → online (isOnline = true)', roster.get(free)?.presence === 'online' && roster.get(free)?.isOnline === true, JSON.stringify(roster.get(free)))
  check('[P] pending / още зает: известие за извеждане няма', autoExitNotices.length === 0, JSON.stringify(autoExitNotices))
  check('[P] мачът чака (има неналични) — таймерът не тръгва', matchOf(tournamentId, free).kind === null)

  releaseMode = 'left'
  coordinator.tickNow()
  check('[P] успешно извеждане (left) → точно едно известие, само за освободения (unknown остава зает → без известие)', autoExitNotices.length === 1 && autoExitNotices[0] === busy, JSON.stringify(autoExitNotices))
  roster = rosterOf()
  check('[P] освободеният минава в online', roster.get(busy)?.presence === 'online', JSON.stringify(roster.get(busy)))
  check('[P] unknown остава unknown, offline остава offline (нищо подвеждащо)', roster.get(unknown)?.presence === 'unknown' && roster.get(offline)?.presence === 'offline')
  coordinator.tickNow(); coordinator.tickNow()
  check('[P] повторни тикове не пращат второ известие', autoExitNotices.length === 1, JSON.stringify(autoExitNotices))

  // not_participating (профилът не е бил в игра) → освободен, но БЕЗ известие.
  occupancyUnknown.delete(unknown); busyOrdinary.add(unknown); releaseMode = 'not_participating'
  coordinator.tickNow()
  check('[P] not_participating: няма известие „изведени сте“', autoExitNotices.length === 1, JSON.stringify(autoExitNotices))

  // Четири зелени → таймерът тръгва по сървърното състояние (all_present + 20 s).
  online.add(offline)
  coordinator.tickNow()
  const all = matchOf(tournamentId, free)
  const startAt = db.prepare(`SELECT attendance_resolved_at AS r, game_start_at AS g FROM tournament_matches WHERE match_id = ?`).get(anchor.matchId) as { r: string; g: string }
  check('[P] четири „online“ → all_present, game_start_at = resolved + 20 s', all.kind === 'all_present' && Math.round((Date.parse(startAt.g) - Date.parse(startAt.r.includes('T') ? startAt.r : startAt.r.replace(' ', 'T') + 'Z')) / 1000) === 20, JSON.stringify({ all, startAt }))
  roster = rosterOf()
  check('[P] снимката: всички четири са online', four.every((p) => roster.get(p)?.presence === 'online'), JSON.stringify([...roster.values()]))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

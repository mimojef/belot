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
import { VOLUNTARY_LEAVE_LEFT, VOLUNTARY_LEAVE_PENDING, voluntaryLeaveRetryLater, voluntaryLeaveRefused, type VoluntaryLeaveOutcome } from '../src/core/voluntaryLeave.js'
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
let releaseMode: 'pending' | 'retry' | 'refused' | 'left' = 'pending'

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
  isProfileBusyInOtherGame: (profileId) => busyOrdinary.has(profileId),
  releaseProfileFromOrdinaryGames: (profileId): VoluntaryLeaveOutcome => {
    releaseCalls.push(profileId)
    if (releaseMode === 'left') { busyOrdinary.delete(profileId); return VOLUNTARY_LEAVE_LEFT }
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

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

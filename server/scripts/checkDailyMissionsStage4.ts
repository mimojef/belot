/**
 * checkDailyMissionsStage4 — Етап 4: общите дневни мисии play_games / win_games за Белот, Свара
 * и „Не се сърди човече“, начислявани от ЕДИНИЯ писач на статистиката (същата транзакция, същата
 * SQLite връзка, защитени от същия ledger).
 *
 * Три основни сценария (всичко върху реални store-ове и реалните миграции):
 *   [A] Начисляване в трите игри — Белот (вкл. каталожен бот), Свара, Човече; играч, който играе и
 *       трите, натрупва игри/победи в двете мисии; staged/неактивни шаблони, останалите мисии и
 *       старият път missionStore.recordMatchCompletion не добавят нищо (няма дублиране)
 *   [B] Повторен мач и възстановяване без двойно начисляване — „Играй пак“/„Преиграй“ (нов
 *       stateVersion), повторно извикване, „рестартиран“ store, финал от трайния маркер, победа,
 *       маркирана впоследствие (Свара), стар финал преди cutover във всичките три игри — вкл.
 *       възстановяване и късна победа на Свара/Човече (без начисляване със задна дата)
 *   [C] Бот-контролиран победител и атомарност — победа чрез заместващ бот = игра без победа
 *       (Белот/Свара/Човече), върнал се победител = игра и победа; неуспешен запис на мисията
 *       връща обратно и статистиката (+ ledger), повторният опит начислява точно веднъж
 */

import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createMissionStore, getTodayDate } from '../src/db/missionStore.js'
import { getRoomStakeLedgerScope } from '../src/db/matchEconomyStore.js'
import { createActiveRoomSnapshotStore } from '../src/db/activeRoomSnapshotStore.js'
import { recordLudoMatchProgression } from '../src/game/ludoMatchProgression.js'
import { createSvaraProgression, getSvaraProgressionParticipants } from '../src/games/svara/svaraProgression.js'
import type { LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import type { ServerRoom, Seat, Team } from '../src/core/serverTypes.js'
import type { ServerAuthoritativeGameState } from '../src/game/serverGameTypes.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = resolve(__dirname, '..', 'database/migrations')

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: unknown): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err) }
}

async function applyMigrations(databaseFilePath: string): Promise<void> {
  const db = new DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA foreign_keys = ON;')
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) db.exec(await readFile(join(migrationsDir, file), 'utf8'))
  db.close()
}

console.log('\ncheckDailyMissionsStage4\n')

const workDir = await mkdtemp(join(tmpdir(), 'belot-missions-stage4-'))
const dbPath = join(workDir, 'main.db')
await applyMigrations(dbPath)
const store = await createPlayerProgressStore(dbPath)
const missionStore = await createMissionStore(dbPath)
const rawDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
rawDb.exec('PRAGMA foreign_keys = ON;')
const CUTOVER = Number((rawDb.prepare(`SELECT setting_value v FROM admin_settings WHERE setting_key = 'profile_stats_v2_cutover_ms'`).get() as { v: string }).v)
assert.ok(Number.isFinite(CUTOVER) && CUTOVER > 0, 'cutover трябва да е записан от миграцията')

// ─── Шаблони на мисиите: само нашите (миграциите може да са посели други) ───
const M_PLAY = 'mission-play-games'
const M_WIN = 'mission-win-games'
const M_CAPOT = 'mission-win-capot'
const M_ANNOUNCE = 'mission-announce-belot'
const M_STAGED_PLAY = 'mission-staged-play'
const M_INACTIVE_WIN = 'mission-inactive-win'
rawDb.exec('DELETE FROM mission_templates;')
{
  const ins = rawDb.prepare(`INSERT INTO mission_templates (mission_id, mission_type, title, target_count, reward_yellow_coins, is_active, is_staged, sort_order)
    VALUES (?, ?, ?, 3, 10, ?, ?, 0)`)
  ins.run(M_PLAY, 'play_games', 'Изиграй игри', 1, 0)
  ins.run(M_WIN, 'win_games', 'Спечели игри', 1, 0)
  ins.run(M_CAPOT, 'win_capot_games', 'Капо', 1, 0)
  ins.run(M_ANNOUNCE, 'announce_belot', 'Белот', 1, 0)
  ins.run(M_STAGED_PLAY, 'play_games', 'Staged', 1, 1) // още не е влязла в сила
  ins.run(M_INACTIVE_WIN, 'win_games', 'Неактивна', 0, 0)
}

function insertProfile(profileId: string, displayName: string, kind: 'human' | 'bot' = 'human'): void {
  rawDb.prepare(
    `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
     VALUES (?, NULL, ?, NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, 'active')`,
  ).run(profileId, kind, displayName, `${displayName.toLowerCase()}-${profileId}`)
}
const newProfile = (label: string): string => { const id = randomUUID(); insertProfile(id, label); return id }

type Stats = { c: number; w: number; bc: number; bw: number; sc: number; sw: number; lc: number; lw: number }
const ZERO: Stats = { c: 0, w: 0, bc: 0, bw: 0, sc: 0, sw: 0, lc: 0, lw: 0 }
function stats(profileId: string): Stats {
  const row = rawDb.prepare(`SELECT completed_games_count c, won_games_count w,
      belot_completed_games_count bc, belot_won_games_count bw, svara_completed_games_count sc,
      svara_won_games_count sw, ludo_completed_games_count lc, ludo_won_games_count lw
      FROM profile_progress WHERE profile_id = ?`).get(profileId) as Stats | undefined
  return row === undefined ? { ...ZERO } : { ...row }
}
const progressOf = (profileId: string, missionId: string): number =>
  (rawDb.prepare(`SELECT COALESCE(SUM(progress_count), 0) n FROM player_mission_progress WHERE profile_id = ? AND mission_id = ?`).get(profileId, missionId) as { n: number }).n
const played = (profileId: string): number => progressOf(profileId, M_PLAY)
const won = (profileId: string): number => progressOf(profileId, M_WIN)
// Всичко, което НЕ е общата play/win мисия: другите мисии + staged/неактивните шаблони.
const otherMissionRows = (profileId: string): number =>
  (rawDb.prepare(`SELECT COUNT(*) n FROM player_mission_progress WHERE profile_id = ? AND mission_id NOT IN (?, ?)`).get(profileId, M_PLAY, M_WIN) as { n: number }).n
const missionRows = (profileId: string): number =>
  (rawDb.prepare(`SELECT COUNT(*) n FROM player_mission_progress WHERE profile_id = ?`).get(profileId) as { n: number }).n
const ledgerRows = (scope: string): number =>
  (rawDb.prepare(`SELECT COUNT(*) n FROM profile_completed_game_ledger WHERE scope_id = ?`).get(scope) as { n: number }).n
const legacyRows = (roomId: string): number =>
  (rawDb.prepare(`SELECT COUNT(*) n FROM profile_match_results WHERE room_id = ?`).get(roomId) as { n: number }).n

// ─── Белот fixtures (както в checkProfileStatsMatchCounting) ───
function human(profileId: string) {
  return {
    kind: 'human' as const, playerId: randomUUID(), connectionId: null, isConnected: true,
    joinedAt: 0, lastSeenAt: 0, reconnectToken: null, permanentlyLeftAt: null,
    identity: { accountId: null, profileId, username: null, displayName: 'Player', avatarUrl: null, level: null, rankTitle: null, skillRating: null, gender: null },
  }
}
function catalogBot(botProfileId: string) {
  return { kind: 'bot' as const, playerId: randomUUID(), joinedAt: 0, botCode: 'b', difficulty: 'normal', botProfileId,
    identity: { accountId: null, profileId: null, username: null, displayName: 'Bot', avatarUrl: null, level: null, rankTitle: null, skillRating: 1000, gender: null } }
}
function endedState(winnerTeam: Team, endedAt: number, controlledByBot: Partial<Record<Seat, boolean>> = {}): ServerAuthoritativeGameState {
  const z = { teamA: 0, teamB: 0 }
  const pts = winnerTeam === 'A' ? { teamA: 160, teamB: 0 } : { teamA: 0, teamB: 160 }
  const player = (seat: Seat, team: Team) => ({ seat, team, mode: 'human', controlledByBot: controlledByBot[seat] === true })
  return {
    phase: 'match-ended', phaseEnteredAt: 0, targetScore: 151,
    players: { bottom: player('bottom', 'A'), right: player('right', 'B'), top: player('top', 'A'), left: player('left', 'B') },
    round: { dealerSeat: 'bottom', cutterSeat: null, firstBidderSeat: null, firstDealSeat: null, selectedCutIndex: null },
    deck: [], hands: { bottom: [], right: [], top: [], left: [] },
    bidding: { entries: [], currentSeat: null, winningBid: null, hasStarted: false, hasEnded: false, consecutivePasses: 0 },
    declarations: [], currentTrick: { leaderSeat: null, currentSeat: null, plays: [], winnerSeat: null, trickIndex: 0 },
    wonTricks: { A: [], B: [] }, playing: null,
    scoring: { winningBid: null, officialRoundPoints: pts, matchTotals: pts },
    matchEnded: { winnerTeam, targetScore: 151, finalScore: pts, endedAt },
    score: { round: {}, match: pts, carryOver: z },
    timer: { activeSeat: null, startedAt: null, durationMs: null, expiresAt: null },
  } as unknown as ServerAuthoritativeGameState
}
type SeatSpec = string | { bot: string }
function belotRoom(
  roomId: string,
  seats: Record<Seat, SeatSpec>,
  options: { winnerTeam?: Team; endedAt?: number; stateVersion?: number; controlledByBot?: Partial<Record<Seat, boolean>> } = {},
): ServerRoom {
  const participant = (spec: SeatSpec) => (typeof spec === 'string' ? human(spec) : catalogBot(spec.bot))
  const seat = (s: Seat, team: Team) => ({ seat: s, team, participant: participant(seats[s]) })
  return {
    id: roomId, status: 'playing', createdAt: 0, updatedAt: 0, hostPlayerId: null,
    config: { maxPlayers: 4, allowBots: true, isPrivate: false, joinCode: null, stakeAmount: 100, targetScore: 151, turnTimeMs: 15000, reconnectGraceMs: 30000, isGuestTrial: false },
    seats: { bottom: seat('bottom', 'A'), top: seat('top', 'A'), right: seat('right', 'B'), left: seat('left', 'B') },
    game: {
      phase: 'match-ended', stateVersion: options.stateVersion ?? 1, startedAt: 0, updatedAt: 0, activeTimerId: null, timerDeadlineAt: null,
      authoritativeState: endedState(options.winnerTeam ?? 'A', options.endedAt ?? Date.now() + 5000, options.controlledByBot ?? {}),
    },
    replayVotes: [], leaveVotes: [],
  } as unknown as ServerRoom
}
// Следващият мач в СЪЩАТА стая — както index.ts::applyReplayRestart (room.id остава, stateVersion+1).
function replayOf(previous: ServerRoom, options: { winnerTeam?: Team; endedAt?: number; controlledByBot?: Partial<Record<Seat, boolean>> } = {}): ServerRoom {
  return {
    ...previous, replayVotes: [], leaveVotes: [],
    game: { ...previous.game, stateVersion: previous.game.stateVersion + 1, authoritativeState: endedState(options.winnerTeam ?? 'A', options.endedAt ?? Date.now() + 5000, options.controlledByBot ?? {}) },
  } as unknown as ServerRoom
}
function newPlayers(label: string): Record<Seat, string> {
  return { bottom: newProfile(`${label} bottom`), top: newProfile(`${label} top`), right: newProfile(`${label} right`), left: newProfile(`${label} left`) }
}
const SEATS: Seat[] = ['bottom', 'right', 'top', 'left']

// Svara / Ludo fixtures (реалните помощници, без огледална логика)
const svaraMatch = (seats: string[], winnerId: string | null, byBot = false) =>
  ({ phase: 'finished', seats, winnerId, decidedWinner: { byBot } }) as never
function recordSvara(progression: ReturnType<typeof createSvaraProgression>, matchId: string, match: ReturnType<typeof svaraMatch>): void {
  const part = getSvaraProgressionParticipants(match)!
  for (const id of part.playerIds) progression.record(matchId, id, id === part.winnerId)
}
const ludoMatch = (matchId: string, players: Array<[string, string]>, winnerColor: string, botControlledColors: string[] = []) =>
  ({
    matchId,
    players: players.map(([profileId, color]) => ({ profileId, color })),
    state: { status: 'finished', winnerColor },
    botControlledColors,
  }) as unknown as LudoMatchSnapshot

const silenced = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const original = console.error
  console.error = () => {}
  try { return await fn() } finally { console.error = original }
}

// ═══════════════════════════════════════════════════════════════════════
// [A] Начисляване в трите игри
// ═══════════════════════════════════════════════════════════════════════
console.log('=== A: начисляване в Белот, Свара и Човече ===')

await check('[A] Белот + Свара + Човече: play_games/win_games за всяка игра; един играч натрупва и трите; без други мисии; без дублиране със стария път', async () => {
  // ── Белот: 3 човека + каталожен бот (статистика има, мисии — не) ──
  const botId = `catalog-bot-${randomUUID()}`
  insertProfile(botId, 'A catalog bot', 'bot')
  const h1 = newProfile('A h1 (общ)'); const h2 = newProfile('A h2'); const h3 = newProfile('A h3')
  const belot = belotRoom(`room-${randomUUID()}`, { bottom: h1, top: { bot: botId }, right: h2, left: h3 }, { winnerTeam: 'A' })
  assert.equal(store.recordCompletedMatchWithStats(belot).statsRecorded, true)
  assert.deepEqual([played(h1), won(h1)], [1, 1], 'победител от отбор A')
  assert.deepEqual([played(h2), won(h2)], [1, 0])
  assert.deepEqual([played(h3), won(h3)], [1, 0])
  assert.equal(stats(botId).bc, 1, 'каталожният бот има статистика (досегашно третиране)…')
  assert.equal(missionRows(botId), 0, '…но няма мисии (досегашното ограничение за допустимите участници)')

  // Старият път (декларационни мисии) се вика след писача, както в index.ts — не бива да добавя play/win.
  missionStore.recordMatchCompletion(belot)
  missionStore.recordMatchCompletion(belot)
  assert.deepEqual([played(h1), won(h1)], [1, 1], 'recordMatchCompletion не дублира play/win')
  assert.deepEqual([played(h2), won(h2)], [1, 0])

  // ── Свара: h1 печели ──
  const progression = createSvaraProgression(store)
  const s2 = newProfile('A svara 2'); const s3 = newProfile('A svara 3')
  recordSvara(progression, `svara-${randomUUID()}`, svaraMatch([h1, s2, s3], h1))
  assert.deepEqual([played(h1), won(h1)], [2, 2])
  assert.deepEqual([played(s2), won(s2)], [1, 0])
  assert.deepEqual([played(s3), won(s3)], [1, 0])

  // ── Човече: h1 губи (печели друг цвят) ──
  const l2 = newProfile('A ludo 2'); const l3 = newProfile('A ludo 3'); const l4 = newProfile('A ludo 4')
  const ludo = ludoMatch(`ludo-${randomUUID()}`, [[h1, 'red'], [l2, 'blue'], [l3, 'green'], [l4, 'yellow']], 'blue')
  assert.equal(recordLudoMatchProgression(store, ludo), true)
  assert.deepEqual([played(h1), won(h1)], [3, 2], 'h1: 3 игри (Белот+Свара+Човече), 2 победи')
  assert.deepEqual([played(l2), won(l2)], [1, 1])
  assert.deepEqual([played(l3), won(l3)], [1, 0])
  assert.deepEqual([played(l4), won(l4)], [1, 0])

  // Мисията е за ТЕКУЩИЯ дневен период (Europe/Sofia) — един ред на (профил, мисия, дата).
  const dates = rawDb.prepare(`SELECT date, progress_count n FROM player_mission_progress WHERE profile_id = ? AND mission_id = ?`).all(h1, M_PLAY) as Array<{ date: string; n: number }>
  assert.equal(dates.length, 1)
  assert.equal(dates[0]!.n, 3)
  assert.equal(dates[0]!.date, getTodayDate(), 'датата е текущият период (Europe/Sofia) — същата функция като при останалите мисии')

  // Другите мисии и staged/неактивните шаблони не се пипат; общата статистика е в синхрон.
  for (const id of [h1, h2, h3, s2, s3, l2, l3, l4]) assert.equal(otherMissionRows(id), 0, `без други мисии за ${id}`)
  assert.deepEqual(stats(h1), { ...ZERO, c: 3, w: 2, bc: 1, bw: 1, sc: 1, sw: 1, lc: 1, lw: 0 })

  // Играчите виждат прогреса си през обичайния път за четене (дневни мисии на профила).
  const daily = missionStore.getPlayerDailyMissions(h1, dates[0]!.date)
  assert.equal(daily.find((m) => m.missionId === M_PLAY)?.progressCount, 3)
  assert.equal(daily.find((m) => m.missionId === M_WIN)?.progressCount, 2)
})

// ═══════════════════════════════════════════════════════════════════════
// [B] Повторен мач и възстановяване без двойно начисляване
// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== B: повторен мач и възстановяване ===')

await check('[B] „Играй пак“/„Преиграй“ = нов мач (+1 всеки); повторно извикване, рестарт, финал от маркер, късно маркирана победа и стар финал преди cutover (Белот, Свара, Човече) — без двойно/задно начисляване', async () => {
  // ── „Играй пак“ → „Преиграй“ в същата стая: три различни мача, всеки точно веднъж ──
  const p = newPlayers('B')
  const m1 = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A' })
  const m2 = replayOf(m1, { winnerTeam: 'B' })
  const m3 = replayOf(m2, { winnerTeam: 'A' })
  assert.equal(m2.id, m1.id)
  assert.notEqual(getRoomStakeLedgerScope(m2), getRoomStakeLedgerScope(m1))
  for (const m of [m1, m2, m3]) assert.equal(store.recordCompletedMatchWithStats(m).statsRecorded, true)
  assert.deepEqual([played(p.bottom), won(p.bottom)], [3, 2])
  assert.deepEqual([played(p.right), won(p.right)], [3, 1])

  // Повторно извикване (дублирано известие) и „рестартиран“ store върху същата база.
  for (const m of [m1, m2, m3]) store.recordCompletedMatchWithStats(m)
  const restarted = await createPlayerProgressStore(dbPath)
  try { for (const m of [m1, m2, m3]) assert.equal(restarted.recordCompletedMatchWithStats(m).statsRecorded, true) } finally { restarted.close() }
  assert.deepEqual([played(p.bottom), won(p.bottom)], [3, 2], 'без дублиране')
  assert.deepEqual([played(p.left), won(p.left)], [3, 1], 'без дублиране')
  assert.equal(ledgerRows(getRoomStakeLedgerScope(m2)), 4)

  // ── Финал от трайния маркер (възстановяване след рестарт): живият път не е стигнал до статистиката ──
  const q = newPlayers('B marker')
  const pending = belotRoom(`room-${randomUUID()}`, q, { winnerTeam: 'B' })
  const snapshots = await createActiveRoomSnapshotStore(dbPath)
  try {
    snapshots.upsertRoom(pending)
    assert.equal(snapshots.finalizeMatch(pending, JSON.stringify(pending), pending.game.stateVersion, pending.game.startedAt), 1)
    const recoverFromMarker = async (): Promise<void> => {
      const finals = snapshots.listPendingFinals(50, null).filter((f) => f.roomId === pending.id)
      assert.equal(finals.length, 1, 'маркерът още чака')
      const recovery = await createPlayerProgressStore(dbPath) // нов процес след рестарт
      try { assert.equal(recovery.recordCompletedMatchWithStats(finals[0]!.room!).statsRecorded, true) } finally { recovery.close() }
    }
    await recoverFromMarker()
    assert.deepEqual([played(q.right), won(q.right)], [1, 1], 'възстановеният финал начислява точно веднъж')
    assert.deepEqual([played(q.bottom), won(q.bottom)], [1, 0])
    await recoverFromMarker() // втори опит на скенера
    store.recordCompletedMatchWithStats(pending) // и „късен“ жив опит
    assert.deepEqual([played(q.right), won(q.right)], [1, 1], 'без второ начисляване при повторно възстановяване')
    assert.deepEqual([played(q.left), won(q.left)], [1, 1])
  } finally { snapshots.close() }

  // ── Свара/Човече: повторно извикване и победа, маркирана впоследствие (did_win 0→1) ──
  const progression = createSvaraProgression(store)
  const a = newProfile('B svara a'); const b = newProfile('B svara b')
  const svaraId = `svara-${randomUUID()}`
  progression.record(svaraId, a, false) // първо записан без победа
  progression.record(svaraId, b, false)
  assert.deepEqual([played(a), won(a)], [1, 0])
  progression.record(svaraId, a, true) // късно маркиране: само победата (играта вече е начислена)
  assert.deepEqual([played(a), won(a)], [1, 1], 'играта не се удвоява, победата се добавя веднъж')
  progression.record(svaraId, a, true)
  progression.record(svaraId, a, false)
  assert.deepEqual([played(a), won(a)], [1, 1], 'повторното маркиране е no-op')
  assert.deepEqual(stats(a), { ...ZERO, c: 1, w: 1, sc: 1, sw: 1 }, 'мисията следва статистиката')
  const ludo = ludoMatch(`ludo-${randomUUID()}`, [[a, 'red'], [b, 'blue']], 'red')
  recordLudoMatchProgression(store, ludo)
  recordLudoMatchProgression(store, ludo)
  assert.deepEqual([played(a), won(a)], [2, 2])
  assert.deepEqual([played(b), won(b)], [2, 0])

  // ── Cutover: стар финал не начислява мисии със задна дата ──
  const o = newPlayers('B old')
  const oldRoomId = `room-${randomUUID()}`
  const old = belotRoom(oldRoomId, o, { winnerTeam: 'A', endedAt: CUTOVER - 60_000 })
  for (const seat of SEATS) { // вече отчетен от старата версия (profile_match_results + броячи; мисията е дадена от стария път)
    const win = seat === 'bottom' || seat === 'top' ? 1 : 0
    rawDb.prepare(`INSERT INTO profile_match_results (room_id, profile_id, team, did_win, is_guest_trial) VALUES (?, ?, ?, ?, 0)`).run(oldRoomId, o[seat], win ? 'A' : 'B', win)
    rawDb.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level, belot_completed_games_count, belot_won_games_count) VALUES (?, 1, ?, 1, 1, ?)`).run(o[seat], win, win)
  }
  assert.equal(store.recordCompletedMatchWithStats(old).statsRecorded, true)
  for (const seat of SEATS) assert.equal(missionRows(o[seat]), 0, `вече отчетен стар финал: без мисии (${seat})`)
  // Недовършен стар финал (маркер преди границата): статистиката се довършва, мисиите НЕ се начисляват със задна дата.
  const r = newPlayers('B old pending')
  const oldPending = belotRoom(`room-${randomUUID()}`, r, { winnerTeam: 'B', endedAt: CUTOVER - 1000 })
  assert.equal(store.recordCompletedMatchWithStats(oldPending).statsRecorded, true)
  assert.equal(stats(r.right).bc, 1, 'статистиката се довършва по стария гейт')
  for (const seat of SEATS) assert.equal(missionRows(r[seat]), 0, `недовършен стар финал: без мисии със задна дата (${seat})`)
  // Следващият мач в същата стая след границата вече начислява (точно веднъж).
  const afterCut = replayOf(old, { winnerTeam: 'B', endedAt: CUTOVER + 1000 })
  store.recordCompletedMatchWithStats(afterCut)
  store.recordCompletedMatchWithStats(afterCut)
  assert.deepEqual([played(o.right), won(o.right)], [1, 1])
  assert.deepEqual([played(o.bottom), won(o.bottom)], [1, 0])

  // ── Свара/Човече: същата защита за мач, приключил преди cutover (възстановяване и късна победа) ──
  // Времето на приключване се чете от трайния ред на мача (finished_at, UTC 'YYYY-MM-DD HH:MM:SS').
  const sqlTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
  const BEFORE = sqlTime(CUTOVER - 3_600_000)
  const AFTER = sqlTime(CUTOVER + 60_000)
  const svaraFinished = (matchId: string, finishedAt: string): void => {
    rawDb.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 1, 'finished', '{}', ?)`).run(matchId, finishedAt)
  }
  const ludoFinished = (matchId: string, finishedAt: string): void => {
    rawDb.prepare(`INSERT INTO ludo_room_matches (match_id, ludo_room_id, status, stake, player_count, players_json, winner_profile_id, finished_at) VALUES (?, 'room', 'finished', 0, 2, '[]', NULL, ?)`).run(matchId, finishedAt)
  }

  const [v1, v2, v3] = [newProfile('B old svara 1'), newProfile('B old svara 2'), newProfile('B old svara 3')]
  const oldSvara = `svara-${randomUUID()}`
  svaraFinished(oldSvara, BEFORE)
  recordSvara(progression, oldSvara, svaraMatch([v1, v2, v3], v1)) // възстановяване на стар финал
  recordSvara(progression, oldSvara, svaraMatch([v1, v2, v3], v1))
  assert.deepEqual(stats(v1), { ...ZERO, c: 1, w: 1, sc: 1, sw: 1 }, 'статистиката се довършва както досега')
  for (const id of [v1, v2, v3]) assert.equal(missionRows(id), 0, 'стар финал на Свара: без мисии със задна дата')
  // Късна регистрация на победа: стар мач (ред със снимка) и стар ledger ред без снимка (изчистена).
  const lateOldSvara = `svara-${randomUUID()}`
  svaraFinished(lateOldSvara, BEFORE)
  progression.record(lateOldSvara, v2, false)
  progression.record(lateOldSvara, v2, true)
  assert.deepEqual([stats(v2).sc, stats(v2).sw], [2, 1], 'победата се брои в статистиката (v2 е играл и oldSvara като загубил)')
  assert.equal(missionRows(v2), 0, 'късна победа върху стар мач: без мисия')
  const purgedSvara = `svara-${randomUUID()}`
  rawDb.prepare(`INSERT INTO profile_completed_game_ledger (scope_id, profile_id, source, did_win, recorded_at) VALUES (?, ?, 'svara_match', 0, '2000-01-01 00:00:00')`).run(purgedSvara, v3)
  progression.record(purgedSvara, v3, true)
  assert.equal(stats(v3).sw, 1)
  assert.equal(missionRows(v3), 0, 'стар ledger ред (записан преди cutover): без мисия, дори снимката да я няма')
  // Мач след cutover (възстановен или жив) начислява точно веднъж.
  const newSvara = `svara-${randomUUID()}`
  svaraFinished(newSvara, AFTER)
  recordSvara(progression, newSvara, svaraMatch([v1, v2, v3], v2))
  recordSvara(progression, newSvara, svaraMatch([v1, v2, v3], v2))
  assert.deepEqual([played(v1), won(v1), played(v2), won(v2), played(v3), won(v3)], [1, 0, 1, 1, 1, 0])

  const [w1, w2] = [newProfile('B old ludo 1'), newProfile('B old ludo 2')]
  const oldLudo = ludoMatch(`ludo-${randomUUID()}`, [[w1, 'red'], [w2, 'blue']], 'red')
  ludoFinished(oldLudo.matchId, BEFORE)
  assert.equal(recordLudoMatchProgression(store, oldLudo), true) // възстановяване на finished snapshot от стар мач
  assert.equal(recordLudoMatchProgression(store, oldLudo), true)
  assert.deepEqual([stats(w1).lc, stats(w1).lw, stats(w2).lc], [1, 1, 1], 'статистиката се довършва както досега')
  for (const id of [w1, w2]) assert.equal(missionRows(id), 0, 'стар финал на Човече: без мисии със задна дата')
  const lateOldLudo = ludoMatch(`ludo-${randomUUID()}`, [[w1, 'red'], [w2, 'blue']], 'red', ['red'])
  ludoFinished(lateOldLudo.matchId, BEFORE)
  recordLudoMatchProgression(store, lateOldLudo) // победител под бот: игра без победа
  recordLudoMatchProgression(store, { ...lateOldLudo, botControlledColors: [] } as LudoMatchSnapshot) // късно: победа
  assert.deepEqual([stats(w1).lc, stats(w1).lw], [2, 2], 'късната победа се брои в статистиката')
  for (const id of [w1, w2]) assert.equal(missionRows(id), 0, 'късна победа върху стар мач на Човече: без мисия')
  const newLudo = ludoMatch(`ludo-${randomUUID()}`, [[w1, 'red'], [w2, 'blue']], 'red')
  ludoFinished(newLudo.matchId, AFTER)
  recordLudoMatchProgression(store, newLudo)
  recordLudoMatchProgression(store, newLudo)
  assert.deepEqual([played(w1), won(w1), played(w2), won(w2)], [1, 1, 1, 0], 'мач след cutover начислява точно веднъж')
})

// ═══════════════════════════════════════════════════════════════════════
// [C] Бот-контролиран победител и атомарност при неуспешен запис
// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== C: заместващ бот и атомарност ===')

await check('[C] Победа чрез заместващ бот = игра без победа (Белот/Свара/Човече); върнал се победител = игра и победа; неуспешен запис на мисията връща обратно и статистиката', async () => {
  // ── Белот: bottom (победител) е под бот; партньорът top играе сам; после bottom се връща ──
  const p = newPlayers('C')
  const m1 = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A', controlledByBot: { bottom: true } })
  assert.equal(store.recordCompletedMatchWithStats(m1).statsRecorded, true)
  assert.deepEqual([played(p.bottom), won(p.bottom)], [1, 0], 'победител под заместващ бот: игра, не победа')
  assert.deepEqual([played(p.top), won(p.top)], [1, 1], 'партньорът под собствен контрол: игра и победа')
  assert.deepEqual([played(p.right), won(p.right)], [1, 0])
  const m2 = replayOf(m1, { winnerTeam: 'A', controlledByBot: {} })
  store.recordCompletedMatchWithStats(m2)
  assert.deepEqual([played(p.bottom), won(p.bottom)], [2, 1], 'върнал се победител: игра и победа')
  assert.deepEqual(stats(p.bottom), { ...ZERO, c: 2, w: 1, bc: 2, bw: 1 }, 'мисиите са в синхрон със статистиката')

  // ── Свара: победител, определен под бот (R23) → всички само игра ──
  const progression = createSvaraProgression(store)
  const [sa, sb, sc] = [newProfile('C svara a'), newProfile('C svara b'), newProfile('C svara c')]
  recordSvara(progression, `svara-${randomUUID()}`, svaraMatch([sa, sb, sc], sb, true))
  for (const id of [sa, sb, sc]) assert.deepEqual([played(id), won(id)], [1, 0], 'без победа при победител-бот')
  recordSvara(progression, `svara-${randomUUID()}`, svaraMatch([sa, sb, sc], sb, false)) // следващ мач: върнал се победител
  assert.deepEqual([played(sb), won(sb)], [2, 1])

  // ── Човече: бот-контролиран победител → игра без победа; върнал се → победа ──
  const [r1, r2, r3, r4] = [newProfile('C l1'), newProfile('C l2'), newProfile('C l3'), newProfile('C l4')]
  const roster: Array<[string, string]> = [[r1, 'red'], [r2, 'blue'], [r3, 'green'], [r4, 'yellow']]
  recordLudoMatchProgression(store, ludoMatch(`ludo-${randomUUID()}`, roster, 'red', ['red']))
  assert.deepEqual([played(r1), won(r1)], [1, 0])
  assert.deepEqual([played(r2), won(r2)], [1, 0])
  recordLudoMatchProgression(store, ludoMatch(`ludo-${randomUUID()}`, roster, 'red', []))
  assert.deepEqual([played(r1), won(r1)], [2, 1])

  // ── Атомарност (Белот): неуспех при мисията на 3-тия от 4 участници → нищо не остава ──
  const f = newPlayers('C fail')
  const failing = belotRoom(`room-${randomUUID()}`, f, { winnerTeam: 'A' })
  const scope = getRoomStakeLedgerScope(failing)
  // Ред на обработка: bottom, right, top, left → top е 3-ти; тригерите пазят и INSERT, и UPDATE на реда.
  rawDb.exec(`
    CREATE TRIGGER inject_mission_insert_failure BEFORE INSERT ON player_mission_progress
      WHEN NEW.profile_id = '${f.top}' BEGIN SELECT RAISE(ABORT, 'injected mission failure'); END;
    CREATE TRIGGER inject_mission_update_failure BEFORE UPDATE ON player_mission_progress
      WHEN NEW.profile_id = '${f.top}' BEGIN SELECT RAISE(ABORT, 'injected mission failure'); END;`)
  try {
    const outcome = await silenced(() => store.recordCompletedMatchWithStats(failing))
    assert.equal(outcome.statsRecorded, false, 'грешката се отчита, не се хвърля')
    for (const seat of SEATS) {
      assert.deepEqual(stats(f[seat]), ZERO, `${seat}: броячите са върнати`)
      assert.equal(missionRows(f[seat]), 0, `${seat}: мисиите са върнати`)
    }
    assert.equal(ledgerRows(scope), 0, 'без ledger редове')
    assert.equal(legacyRows(failing.id), 0, 'без profile_match_results редове')
    assert.equal(rawDb.isTransaction, false, 'няма отворена транзакция')
  } finally {
    rawDb.exec('DROP TRIGGER IF EXISTS inject_mission_insert_failure; DROP TRIGGER IF EXISTS inject_mission_update_failure;')
  }
  assert.equal(store.recordCompletedMatchWithStats(failing).statsRecorded, true, 'повторният опит успява')
  store.recordCompletedMatchWithStats(failing)
  assert.deepEqual([played(f.bottom), won(f.bottom)], [1, 1])
  assert.deepEqual([played(f.top), won(f.top)], [1, 1])
  assert.deepEqual([played(f.left), won(f.left)], [1, 0])
  assert.equal(ledgerRows(scope), 4, 'точно по един ред на участник')

  // ── Атомарност (Свара/Човече): неуспех при мисията → без ledger ред и без броячи; после точно веднъж ──
  const x = newProfile('C atomic x'); const y = newProfile('C atomic y')
  rawDb.exec(`
    CREATE TRIGGER inject_mission_insert_failure BEFORE INSERT ON player_mission_progress
      WHEN NEW.profile_id = '${x}' BEGIN SELECT RAISE(ABORT, 'injected mission failure'); END;
    CREATE TRIGGER inject_mission_update_failure BEFORE UPDATE ON player_mission_progress
      WHEN NEW.profile_id = '${x}' BEGIN SELECT RAISE(ABORT, 'injected mission failure'); END;`)
  const svaraScope = `svara-${randomUUID()}`
  const ludoSnapshot = ludoMatch(`ludo-${randomUUID()}`, [[x, 'red'], [y, 'blue']], 'red')
  try {
    const svaraResult = await silenced(() => store.recordCompletedGameForProfile(svaraScope, x, 'svara_match', true))
    assert.equal(svaraResult.ok, false, 'записът не успява и казва на викащия да опита пак')
    assert.deepEqual(stats(x), ZERO)
    assert.equal(missionRows(x), 0)
    assert.equal(ledgerRows(svaraScope), 0, 'ledger редът е върнат — следващият опит не е „вече отчетен“')
    assert.equal(await silenced(() => recordLudoMatchProgression(store, ludoSnapshot)), false, 'finished snapshot-ът не се маха при провал')
    assert.deepEqual(stats(x), ZERO)
    assert.equal(missionRows(x), 0)
    assert.deepEqual([played(y), won(y)], [1, 0], 'другият участник е отделна транзакция и е записан')
    assert.equal(rawDb.isTransaction, false)
  } finally {
    rawDb.exec('DROP TRIGGER IF EXISTS inject_mission_insert_failure; DROP TRIGGER IF EXISTS inject_mission_update_failure;')
  }
  assert.equal(store.recordCompletedGameForProfile(svaraScope, x, 'svara_match', true).ok, true)
  assert.equal(recordLudoMatchProgression(store, ludoSnapshot), true)
  assert.equal(recordLudoMatchProgression(store, ludoSnapshot), true)
  assert.deepEqual([played(x), won(x)], [2, 2], 'Свара + Човече — точно веднъж всяка')
  assert.deepEqual([played(y), won(y)], [1, 0], 'без дублиране за вече записания участник')
  assert.deepEqual(stats(x), { ...ZERO, c: 2, w: 2, sc: 1, sw: 1, lc: 1, lw: 1 })
})

rawDb.close()
missionStore.close()
store.close()
await rm(workDir, { recursive: true, force: true }).catch(() => {})

console.log('\n' + '═'.repeat(75))
console.log(`Passed: ${passed}  Failed: ${failed}`)
console.log('═'.repeat(75) + '\n')
process.exit(failed > 0 ? 1 : 0)

/**
 * checkProfileStatsMatchCounting — Етап 1: атомарно отчитане на завършените игри и отделни
 * броячи по игри (Белот / Свара / Ludo).
 *
 * Покрива (всичко върху реални store-ове и реалната миграция, без огледални копия на логиката):
 *   [M1] Миграцията инициализира шестте брояча от вече отчетеното; общите не се пипат;
 *        несъответствие се отчита, а не се „поправя“
 *   [M2] Реалният runner (ensureServerDatabaseReady): прилага миграцията, логва резултата,
 *        cutover се записва веднъж и не се мести при повторно стартиране
 *   [M3] Миграцията няма индекси/тригери; cutover е ≈ момента на прилагане
 *   [B1] Белот: нов мач -> +1 игра на всеки участник, победа само на печелившия отбор, ledger
 *        редове source='belot_match' със scope = `<room>:v<версия>`
 *   [B2] „Играй пак“ / „Преиграй“ (същата стая, stateVersion+1): всеки нов мач точно веднъж;
 *        повторно извикване и „рестарт“ (нов store върху същата база) не дублират
 *   [B3] Победител, управляван от заместващ бот -> игра, но НЕ победа; партньорът под собствен
 *        контрол и върнал се участник (controlledByBot=false) получават победа; ELO непроменено
 *   [B4] Каталожен бот (kind 'bot') запазва досегашното третиране; temp-bot-* се прескача;
 *        гост-пробна игра се отчита
 *   [B5] Cutover граница: мач, приключил преди границата, не увеличава повторно (стар гейт), а
 *        недовършен се отчита точно веднъж; endedAt >= граница -> ledger гейт; точно на границата
 *   [B6] Rollback: грешка на 3-ти от 4 участници -> нищо не е записано (ledger + броячи +
 *        profile_match_results); след отстраняване повторният опит записва точно веднъж
 *   [B7] Изтрит профил на седалка се прескача (без изключение и без частичен запис)
 *   [B8] Маркерът на финала се маха само при statsRecorded; изплащането не зависи от статистиката
 *   [S1] Свара: per-game броячи през реалния recordCompletedGameForProfile + реалните
 *        getSvaraProgressionParticipants / createSvaraProgression (победител-бот: без победа)
 *   [L1] Ludo: бот-контролиран победител -> игра, не победа; върнал се победител -> победа
 *   [X1] Непознат source увеличава само общите броячи (съвместимост)
 *   [C1] Общите броячи = сбор по игри за всички профили след всички сценарии
 */

import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { computeEloChange } from '../src/progression/rankProgression.js'
import { createMatchEconomyStore, getRoomStakeLedgerScope } from '../src/db/matchEconomyStore.js'
import { createActiveRoomSnapshotStore, type PendingRoomFinal } from '../src/db/activeRoomSnapshotStore.js'
import { createBelotSettlementScanner } from '../src/game/belotSettlementScan.js'
import { recordLudoMatchProgression } from '../src/game/ludoMatchProgression.js'
import { createSvaraProgression, getSvaraProgressionParticipants } from '../src/games/svara/svaraProgression.js'
import type { LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import type { ServerRoom, Seat, Team } from '../src/core/serverTypes.js'
import type { ServerAuthoritativeGameState } from '../src/game/serverGameTypes.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const migrationsDir = resolve(serverRoot, 'database/migrations')
const STAGE1_MIGRATION = '20261214_001_add_per_game_profile_stats_counters.sql'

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

async function applyMigrations(databaseFilePath: string, options: { skip?: string[] } = {}): Promise<void> {
  const db = new DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA foreign_keys = ON;')
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) {
    if (options.skip?.includes(file)) continue
    db.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  db.close()
}

console.log('\ncheckProfileStatsMatchCounting\n')

const workDir = await mkdtemp(join(tmpdir(), 'belot-stats-v2-'))

// ═══════════════════════════════════════════════════════════════════════
// M1: миграцията върху база със „стари“ данни
// ═══════════════════════════════════════════════════════════════════════
console.log('=== M: миграция ===')

await check('[M1] Инициализация от вече отчетеното (групирани UPDATE ... FROM); общите непроменени; несъответствието се отчита, не се поправя', async () => {
  const migPath = join(workDir, 'mig.db')
  await applyMigrations(migPath, { skip: [STAGE1_MIGRATION] })
  const db = new DatabaseSync(migPath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA foreign_keys = ON;')
  const addProfile = (id: string): void => {
    db.prepare(
      `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
       VALUES (?, NULL, 'human', NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, 'active')`,
    ).run(id, id, id.toLowerCase())
  }
  const addProgress = (id: string, completed: number, won: number): void => {
    db.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level) VALUES (?, ?, ?, 1)`).run(id, completed, won)
  }
  const addBelot = (room: string, id: string, win: number): void => {
    db.prepare(`INSERT INTO profile_match_results (room_id, profile_id, team, did_win, is_guest_trial) VALUES (?, ?, 'A', ?, 0)`).run(room, id, win)
  }
  const addLedger = (scope: string, id: string, source: string, win: number): void => {
    db.prepare(`INSERT INTO profile_completed_game_ledger (scope_id, profile_id, source, did_win) VALUES (?, ?, ?, ?)`).run(scope, id, source, win)
  }
  // P1: 3 Белот (2 победи) + 2 Свара (1) + 4 Ludo (1) = 9 игри / 4 победи — съвпада.
  addProfile('p1'); addProgress('p1', 9, 4)
  addBelot('r1', 'p1', 1); addBelot('r2', 'p1', 1); addBelot('r3', 'p1', 0)
  addLedger('s1', 'p1', 'svara_match', 1); addLedger('s2', 'p1', 'svara_match', 0)
  for (const [i, w] of [[1, 1], [2, 0], [3, 0], [4, 0]] as const) addLedger(`l${i}`, 'p1', 'ludo_match', w)
  // P2: общ брояч 5/1, но източниците дават 3/1 -> НЕСЪОТВЕТСТВИЕ (не се измислят стойности).
  addProfile('p2'); addProgress('p2', 5, 1)
  addBelot('r1', 'p2', 0); addBelot('r2', 'p2', 0); addLedger('l1', 'p2', 'ludo_match', 1)
  // P3: без игри.
  addProfile('p3'); addProgress('p3', 0, 0)
  // Профил с ledger ред от непознат source: не се брои в нито една игра.
  addProfile('p4'); addProgress('p4', 1, 0); addLedger('x1', 'p4', 'other_source', 0)
  // Временен бот с показни (seed-нати) стойности: не се отчита никога -> не е „несъответствие“.
  addProfile('temp-bot-demo'); addProgress('temp-bot-demo', 120, 50)

  const before = Date.now()
  db.exec('BEGIN;')
  db.exec(readFileSync(join(migrationsDir, STAGE1_MIGRATION), 'utf8'))
  db.exec('COMMIT;')
  const after = Date.now()

  const row = (id: string) => db.prepare(`SELECT completed_games_count c, won_games_count w,
      belot_completed_games_count bc, belot_won_games_count bw, svara_completed_games_count sc,
      svara_won_games_count sw, ludo_completed_games_count lc, ludo_won_games_count lw
      FROM profile_progress WHERE profile_id = ?`).get(id) as Record<string, number>
  assert.deepEqual({ ...row('p1') }, { c: 9, w: 4, bc: 3, bw: 2, sc: 2, sw: 1, lc: 4, lw: 1 })
  assert.deepEqual({ ...row('p2') }, { c: 5, w: 1, bc: 2, bw: 0, sc: 0, sw: 0, lc: 1, lw: 1 }, 'общият брояч не се пипа; per-game е ТОЧНО по източниците')
  assert.deepEqual({ ...row('p3') }, { c: 0, w: 0, bc: 0, bw: 0, sc: 0, sw: 0, lc: 0, lw: 0 })
  assert.deepEqual({ ...row('p4') }, { c: 1, w: 0, bc: 0, bw: 0, sc: 0, sw: 0, lc: 0, lw: 0 })

  const setting = (key: string) => (db.prepare(`SELECT setting_value v FROM admin_settings WHERE setting_key = ?`).get(key) as { v: string } | undefined)?.v
  // p2 (5 vs 3) и p4 (1 vs 0) не са равни -> 2 несъответствия, отчетени в admin_settings.
  assert.equal(setting('profile_stats_v2_init_mismatch_profiles'), '2')
  const cutover = Number(setting('profile_stats_v2_cutover_ms'))
  assert.ok(cutover >= before - 2000 && cutover <= after + 2000, `cutover ${cutover} трябва да е около момента на прилагане (${before}..${after})`)
  db.close()
})

await check('[M2] Реалният runner: прилага миграцията веднъж, логва „initialised“, cutover не се мести при повторно стартиране', async () => {
  const root = join(workDir, 'runner-root')
  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  for (const f of (await readdir(migrationsDir)).filter((x) => x.endsWith('.sql'))) {
    await copyFile(join(migrationsDir, f), join(root, 'database', 'migrations', f))
  }
  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
  let first
  try {
    first = await ensureServerDatabaseReady({ serverRootOverride: root })
  } finally {
    console.log = origLog
  }
  assert.ok(first.appliedMigrations.some((m) => m.filename === STAGE1_MIGRATION))
  assert.ok(logs.some((l) => l.includes('[profile-stats-v2] per-game counters initialised')), `очаквах лог за инициализацията; логове: ${logs.slice(-3).join(' | ')}`)

  const cutoverOf = (): string => {
    const db = new DatabaseSync(first.databaseFilePath, { open: true })
    try { return (db.prepare(`SELECT setting_value v FROM admin_settings WHERE setting_key = 'profile_stats_v2_cutover_ms'`).get() as { v: string }).v } finally { db.close() }
  }
  const cutover1 = cutoverOf()
  const second = await ensureServerDatabaseReady({ serverRootOverride: root })
  assert.equal(second.appliedCount, 0, 'повторното стартиране не прилага нищо')
  assert.equal(cutoverOf(), cutover1, 'cutover границата не се мести')
})

await check('[M3] Миграцията няма индекси/тригери/таймери; шестте колони са NOT NULL DEFAULT 0 с CHECK >= 0', () => {
  const sql = readFileSync(join(migrationsDir, STAGE1_MIGRATION), 'utf8').replace(/--[^\n]*/g, '')
  assert.ok(!/CREATE\s+(UNIQUE\s+)?INDEX/i.test(sql), 'без нови индекси')
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql), 'без тригери')
  const cols = ['belot', 'svara', 'ludo'].flatMap((g) => [`${g}_completed_games_count`, `${g}_won_games_count`])
  for (const c of cols) {
    assert.ok(new RegExp(`ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0\\s+CHECK \\(${c} >= 0\\)`).test(sql), `колона ${c}`)
  }
})

// ═══════════════════════════════════════════════════════════════════════
// Основна база за останалите сценарии (всички миграции; cutover = момента на създаване)
// ═══════════════════════════════════════════════════════════════════════
const dbPath = join(workDir, 'main.db')
await applyMigrations(dbPath)
const store = await createPlayerProgressStore(dbPath)
const rawDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
rawDb.exec('PRAGMA foreign_keys = ON;')
const CUTOVER = Number((rawDb.prepare(`SELECT setting_value v FROM admin_settings WHERE setting_key = 'profile_stats_v2_cutover_ms'`).get() as { v: string }).v)
assert.ok(Number.isFinite(CUTOVER) && CUTOVER > 0, 'cutover трябва да е записан от миграцията')

function insertProfile(profileId: string, displayName: string, kind: 'human' | 'bot' = 'human'): void {
  rawDb.prepare(
    `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
     VALUES (?, NULL, ?, NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, 'active')`,
  ).run(profileId, kind, displayName, `${displayName.toLowerCase()}-${profileId}`)
}

type Stats = { c: number; w: number; bc: number; bw: number; sc: number; sw: number; lc: number; lw: number }
function stats(profileId: string): Stats {
  const row = rawDb.prepare(`SELECT completed_games_count c, won_games_count w,
      belot_completed_games_count bc, belot_won_games_count bw, svara_completed_games_count sc,
      svara_won_games_count sw, ludo_completed_games_count lc, ludo_won_games_count lw
      FROM profile_progress WHERE profile_id = ?`).get(profileId) as Stats | undefined
  return row === undefined ? { c: 0, w: 0, bc: 0, bw: 0, sc: 0, sw: 0, lc: 0, lw: 0 } : { ...row }
}
const ZERO: Stats = { c: 0, w: 0, bc: 0, bw: 0, sc: 0, sw: 0, lc: 0, lw: 0 }
const belotStats = (c: number, w: number): Stats => ({ ...ZERO, c, w, bc: c, bw: w })
const rating = (profileId: string): number => (rawDb.prepare(`SELECT skill_rating r FROM profiles WHERE profile_id = ?`).get(profileId) as { r: number }).r
const ledgerRows = (scope: string): Array<{ profile_id: string; source: string; did_win: number }> =>
  rawDb.prepare(`SELECT profile_id, source, did_win FROM profile_completed_game_ledger WHERE scope_id = ? ORDER BY profile_id`).all(scope) as Array<{ profile_id: string; source: string; did_win: number }>
const legacyRows = (roomId: string): number => (rawDb.prepare(`SELECT COUNT(*) n FROM profile_match_results WHERE room_id = ?`).get(roomId) as { n: number }).n

// ─── Белот fixtures (по образец на checkCampaignBelotReliableReconciliation) ───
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
  options: { winnerTeam?: Team; endedAt?: number; stateVersion?: number; controlledByBot?: Partial<Record<Seat, boolean>>; isGuestTrial?: boolean } = {},
): ServerRoom {
  const participant = (spec: SeatSpec) => (typeof spec === 'string' ? human(spec) : catalogBot(spec.bot))
  const seat = (s: Seat, team: Team) => ({ seat: s, team, participant: participant(seats[s]) })
  return {
    id: roomId, status: 'playing', createdAt: 0, updatedAt: 0, hostPlayerId: null,
    config: { maxPlayers: 4, allowBots: true, isPrivate: false, joinCode: null, stakeAmount: 100, targetScore: 151, turnTimeMs: 15000, reconnectGraceMs: 30000, isGuestTrial: options.isGuestTrial ?? false },
    seats: { bottom: seat('bottom', 'A'), top: seat('top', 'A'), right: seat('right', 'B'), left: seat('left', 'B') },
    game: {
      phase: 'match-ended', stateVersion: options.stateVersion ?? 1, startedAt: 0, updatedAt: 0, activeTimerId: null, timerDeadlineAt: null,
      authoritativeState: endedState(options.winnerTeam ?? 'A', options.endedAt ?? Date.now() + 5000, options.controlledByBot ?? {}),
    },
    replayVotes: [], leaveVotes: [],
  } as unknown as ServerRoom
}
// Следващият мач в СЪЩАТА стая — точно каквото прави index.ts::applyReplayRestart (room.id остава,
// stateVersion+1, ново authoritative състояние).
function replayOf(previous: ServerRoom, options: { winnerTeam?: Team; endedAt?: number; controlledByBot?: Partial<Record<Seat, boolean>> } = {}): ServerRoom {
  return {
    ...previous, replayVotes: [], leaveVotes: [],
    game: { ...previous.game, stateVersion: previous.game.stateVersion + 1, authoritativeState: endedState(options.winnerTeam ?? 'A', options.endedAt ?? Date.now() + 5000, options.controlledByBot ?? {}) },
  } as unknown as ServerRoom
}
function newPlayers(label: string): Record<Seat, string> {
  const ids = { bottom: randomUUID(), top: randomUUID(), right: randomUUID(), left: randomUUID() } as Record<Seat, string>
  for (const [seat, id] of Object.entries(ids)) insertProfile(id, `${label} ${seat}`)
  return ids
}

// ═══════════════════════════════════════════════════════════════════════
// B: Белот
// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== B: Белот ===')

await check('[B1] Нов мач (след cutover): +1 игра на всички, победа само за печелившия отбор; ledger scope = <room>:v<версия>', () => {
  const p = newPlayers('B1')
  const room = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A' })
  const outcome = store.recordCompletedMatchWithStats(room)
  assert.equal(outcome.statsRecorded, true)
  assert.equal(outcome.completionLedger, 'written')
  for (const seat of ['bottom', 'top'] as const) assert.deepEqual(stats(p[seat]), belotStats(1, 1), seat)
  for (const seat of ['right', 'left'] as const) assert.deepEqual(stats(p[seat]), belotStats(1, 0), seat)
  const scope = getRoomStakeLedgerScope(room)
  assert.equal(scope, `${room.id}:v1`)
  const rows = ledgerRows(scope)
  assert.equal(rows.length, 4)
  assert.ok(rows.every((r) => r.source === 'belot_match'))
  assert.equal(rows.filter((r) => r.did_win === 1).length, 2)
  assert.equal(legacyRows(room.id), 4, 'profile_match_results продължава да се пише (безопасно връщане към стара версия)')
})

await check('[B2] „Играй пак“ / „Преиграй“ (същата стая, stateVersion+1): всеки нов мач точно веднъж; повторно извикване и „рестарт“ не дублират', async () => {
  const p = newPlayers('B2')
  const m1 = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A' })
  assert.equal(store.recordCompletedMatchWithStats(m1).statsRecorded, true)
  const m2 = replayOf(m1, { winnerTeam: 'B' })
  const m3 = replayOf(m2, { winnerTeam: 'A' })
  assert.equal(m2.id, m1.id)
  assert.notEqual(getRoomStakeLedgerScope(m2), getRoomStakeLedgerScope(m1))
  assert.equal(store.recordCompletedMatchWithStats(m2).statsRecorded, true)
  assert.equal(store.recordCompletedMatchWithStats(m3).statsRecorded, true)
  // bottom/top (A): печелят m1 и m3, губят m2; right/left (B): обратното
  assert.deepEqual(stats(p.bottom), belotStats(3, 2))
  assert.deepEqual(stats(p.right), belotStats(3, 1))

  // Повторно извикване (дублирано известие / повторна обработка) — и през „рестартиран“ store.
  store.recordCompletedMatchWithStats(m2)
  store.recordCompletedMatchWithStats(m3)
  const restarted = await createPlayerProgressStore(dbPath)
  try {
    assert.equal(restarted.recordCompletedMatchWithStats(m1).statsRecorded, true)
    assert.equal(restarted.recordCompletedMatchWithStats(m2).statsRecorded, true)
    assert.equal(restarted.recordCompletedMatchWithStats(m3).statsRecorded, true)
  } finally { restarted.close() }
  assert.deepEqual(stats(p.bottom), belotStats(3, 2), 'без дублиране')
  assert.deepEqual(stats(p.left), belotStats(3, 1), 'без дублиране')
  assert.equal(ledgerRows(getRoomStakeLedgerScope(m2)).length, 4)
  assert.equal(legacyRows(m1.id), 4, 'старият журнал е по (room_id, profile_id): една редица на участник за стаята')
})

await check('[B3] Победител под заместващ бот: +1 игра, 0 победа; партньор под собствен контрол и върнал се участник -> победа; ELO по резултата на отбора', () => {
  const p = newPlayers('B3')
  // bottom (победител) е под бот; top (партньорът му) играе сам; right/left губят.
  const room = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A', controlledByBot: { bottom: true } })
  const ratingBefore = { bottom: rating(p.bottom), top: rating(p.top), right: rating(p.right) }
  assert.equal(store.recordCompletedMatchWithStats(room).statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(1, 0), 'бот-управляваният победител получава игра, но не победа')
  assert.deepEqual(stats(p.top), belotStats(1, 1), 'партньорът под собствен контрол получава победа')
  assert.deepEqual(stats(p.right), belotStats(1, 0))
  const rows = Object.fromEntries(ledgerRows(getRoomStakeLedgerScope(room)).map((r) => [r.profile_id, r.did_win]))
  assert.equal(rows[p.bottom], 0)
  assert.equal(rows[p.top], 1)
  // ELO непроменено: печелившият отбор +Δ (включително седалката под бот), губещият −Δ.
  const up = computeEloChange(1000, 1000, true)
  const down = computeEloChange(1000, 1000, false)
  assert.equal(rating(p.bottom), Math.max(100, ratingBefore.bottom + up))
  assert.equal(rating(p.top), Math.max(100, ratingBefore.top + up))
  assert.equal(rating(p.right), Math.max(100, ratingBefore.right + down))

  // Следващ мач в същата стая: bottom се е върнал (controlledByBot=false) и печели под собствен контрол.
  const next = replayOf(room, { winnerTeam: 'A', controlledByBot: {} })
  assert.equal(store.recordCompletedMatchWithStats(next).statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(2, 1), 'върнал се участник, завършил като победител под собствен контрол -> победа')
})

await check('[B4] Каталожен бот: досегашното третиране (игра + победа); temp-bot-* се прескача; гост-пробна игра се отчита', () => {
  const human1 = randomUUID(); const human2 = randomUUID(); const botId = `catalog-bot-${randomUUID()}`
  insertProfile(human1, 'B4 h1'); insertProfile(human2, 'B4 h2'); insertProfile(botId, 'B4 bot', 'bot')
  const room = belotRoom(`room-${randomUUID()}`, { bottom: human1, top: { bot: botId }, right: human2, left: { bot: 'temp-bot-xyz' } }, { winnerTeam: 'A', isGuestTrial: true })
  assert.equal(store.recordCompletedMatchWithStats(room).statsRecorded, true)
  assert.deepEqual(stats(human1), belotStats(1, 1))
  assert.deepEqual(stats(botId), belotStats(1, 1), 'каталожният бот печели както досега')
  assert.deepEqual(stats(human2), belotStats(1, 0))
  assert.equal(rawDb.prepare(`SELECT COUNT(*) n FROM profile_progress WHERE profile_id = 'temp-bot-xyz'`).get()!.n, 0, 'временният бот няма нищо')
  assert.equal(ledgerRows(getRoomStakeLedgerScope(room)).length, 3, 'без ред за temp-bot')
  assert.equal(rawDb.prepare(`SELECT is_guest_trial g FROM profile_match_results WHERE room_id = ? AND profile_id = ?`).get(room.id, human1)!.g, 1)
  // Каталожен бот не е „заместващ“: дори controlledByBot=true на неговата седалка не отнема победата му.
  const room2 = belotRoom(`room-${randomUUID()}`, { bottom: human1, top: { bot: botId }, right: human2, left: { bot: 'temp-bot-xyz' } }, { winnerTeam: 'A', controlledByBot: { top: true } })
  store.recordCompletedMatchWithStats(room2)
  assert.deepEqual(stats(botId), belotStats(2, 2))
})

await check('[B5] Cutover граница: стар финал не се дублира; недовършен стар финал се отчита точно веднъж; >= граница -> ledger гейт', () => {
  const p = newPlayers('B5')
  const roomId = `room-${randomUUID()}`
  // (a) Мач, приключил ПРЕДИ границата и вече отчетен от старата версия: profile_match_results има
  // редовете, общите броячи вече са вдигнати (както би ги оставил старият код).
  const old = belotRoom(roomId, p, { winnerTeam: 'A', endedAt: CUTOVER - 60_000 })
  for (const seat of ['bottom', 'right', 'top', 'left'] as const) {
    const win = seat === 'bottom' || seat === 'top' ? 1 : 0
    rawDb.prepare(`INSERT INTO profile_match_results (room_id, profile_id, team, did_win, is_guest_trial) VALUES (?, ?, ?, ?, 0)`).run(roomId, p[seat], win ? 'A' : 'B', win)
    rawDb.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level, belot_completed_games_count, belot_won_games_count) VALUES (?, 1, ?, 1, 1, ?)`).run(p[seat], win, win)
  }
  assert.equal(store.recordCompletedMatchWithStats(old).statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(1, 1), 'вече отчетен стар финал не увеличава повторно')
  assert.equal(ledgerRows(getRoomStakeLedgerScope(old)).length, 0, 'старият финал не пише belot_match ledger')

  // (b) Следващ мач в същата стая СЛЕД границата -> ledger гейт -> отчита се (не е дубликат).
  const afterCut = replayOf(old, { winnerTeam: 'B', endedAt: CUTOVER + 1000 })
  assert.equal(store.recordCompletedMatchWithStats(afterCut).statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(2, 1))
  assert.deepEqual(stats(p.right), belotStats(2, 1))
  assert.equal(ledgerRows(getRoomStakeLedgerScope(afterCut)).length, 4)

  // (c) Недовършен стар финал (маркер след рестарт, преди границата, още не отчетен): точно веднъж, без ledger.
  const q = newPlayers('B5c')
  const pending = belotRoom(`room-${randomUUID()}`, q, { winnerTeam: 'B', endedAt: CUTOVER - 1000 })
  assert.equal(store.recordCompletedMatchWithStats(pending).statsRecorded, true)
  assert.equal(store.recordCompletedMatchWithStats(pending).statsRecorded, true)
  assert.deepEqual(stats(q.right), belotStats(1, 1))
  assert.deepEqual(stats(q.bottom), belotStats(1, 0))
  assert.equal(ledgerRows(getRoomStakeLedgerScope(pending)).length, 0, 'преди границата гейтът е profile_match_results')

  // (d) Точно на границата (endedAt === cutover) -> новият гейт.
  const r = newPlayers('B5d')
  const exact = belotRoom(`room-${randomUUID()}`, r, { winnerTeam: 'A', endedAt: CUTOVER })
  store.recordCompletedMatchWithStats(exact)
  assert.equal(ledgerRows(getRoomStakeLedgerScope(exact)).length, 4)
  store.recordCompletedMatchWithStats(exact)
  assert.deepEqual(stats(r.bottom), belotStats(1, 1))
})

await check('[B6] Rollback при грешка на 3-ти от 4 участници: нищо не остава записано; след отстраняване — точно веднъж', () => {
  const p = newPlayers('B6')
  const room = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A' })
  // Ред на обработка: bottom, right, top, left -> top е 3-ти.
  rawDb.exec(`CREATE TRIGGER inject_stats_failure BEFORE UPDATE ON profile_progress
    WHEN NEW.profile_id = '${p.top}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`)
  const origError = console.error
  console.error = () => {}
  let failedOutcome
  try { failedOutcome = store.recordCompletedMatchWithStats(room) } finally { console.error = origError }
  assert.equal(failedOutcome.statsRecorded, false, 'грешката се отчита, не се хвърля')
  for (const seat of ['bottom', 'right', 'top', 'left'] as const) {
    assert.deepEqual(stats(p[seat]), ZERO, `${seat}: броячите са върнати`)
  }
  assert.equal(ledgerRows(getRoomStakeLedgerScope(room)).length, 0, 'без ledger редове')
  assert.equal(legacyRows(room.id), 0, 'без profile_match_results редове')
  assert.equal(rating(p.bottom), 1000, 'ELO е върнато')
  assert.equal(rawDb.isTransaction, false)

  rawDb.exec('DROP TRIGGER inject_stats_failure')
  assert.equal(store.recordCompletedMatchWithStats(room).statsRecorded, true)
  assert.equal(store.recordCompletedMatchWithStats(room).statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(1, 1))
  assert.deepEqual(stats(p.top), belotStats(1, 1))
  assert.deepEqual(stats(p.left), belotStats(1, 0))
  assert.equal(ledgerRows(getRoomStakeLedgerScope(room)).length, 4)
})

await check('[B7] Изтрит профил на седалка се прескача: без изключение, останалите участници се отчитат', () => {
  const p = newPlayers('B7')
  const ghost = randomUUID() // никога не е бил в profiles
  const room = belotRoom(`room-${randomUUID()}`, { ...p, left: ghost }, { winnerTeam: 'A' })
  const outcome = store.recordCompletedMatchWithStats(room)
  assert.equal(outcome.statsRecorded, true)
  assert.deepEqual(stats(p.bottom), belotStats(1, 1))
  assert.deepEqual(stats(p.right), belotStats(1, 0))
  assert.equal(ledgerRows(getRoomStakeLedgerScope(room)).length, 3)
})

await check('[B8] index.ts: маркерът се маха само при statsRecorded; изплащането не зависи от статистиката; живият и възстановителният път ползват recordCompletedMatchWithStats', () => {
  const src = readFileSync(resolve(serverRoot, 'src/index.ts'), 'utf8').replace(/\/\/[^\n]*/g, '')
  assert.ok(/if \(completionLedger !== 'failed' && statsRecorded && payoutSettled\) \{\s*try \{\s*activeRoomSnapshotStore\.removeSettledFinal/.test(src), 'removeSettledFinal е гейтнат и от statsRecorded')
  assert.equal((src.match(/playerProgressStore\.recordCompletedMatchWithStats\(room\)/g) ?? []).length, 2, 'жив + възстановителен път')
  assert.ok(!/playerProgressStore\.recordCompletedMatch\(/.test(src), 'без старото директно извикване')
  const fromMarker = src.slice(src.indexOf('function completeBelotFinalFromMarker('), src.indexOf('const belotSettlementScanner'))
  assert.ok(/if \(!payoutSettled && completionLedger !== 'failed'\) \{/.test(fromMarker), 'гейтът на изплащането е непроменен (само кампанийният журнал)')
  assert.ok(!/statsRecorded[^\n]*\n[^\n]*payoutMatchWinners|payoutMatchWinners[^\n]*statsRecorded/.test(fromMarker), 'изплащането не се обвързва със statsRecorded')
})

await check('[B9] ELO: всеки действително нов мач (вкл. „Играй пак“/„Преиграй“) влияе точно веднъж; повторно извикване, „рестарт“ и вече отчетен стар финал не влияят; формулата е непроменена', async () => {
  const p = newPlayers('B9')
  rawDb.exec(`CREATE TABLE elo_audit (profile_id TEXT NOT NULL, old_rating INTEGER, new_rating INTEGER);
    CREATE TRIGGER elo_audit_trg AFTER UPDATE OF skill_rating ON profiles
    BEGIN INSERT INTO elo_audit VALUES (NEW.profile_id, OLD.skill_rating, NEW.skill_rating); END;`)
  try {
    const eloUpdates = (id: string): number => (rawDb.prepare(`SELECT COUNT(*) n FROM elo_audit WHERE profile_id = ?`).get(id) as { n: number }).n
    // Модел на формулата (непроменена): индивидуален рейтинг срещу средния на противниковия отбор.
    const model: Record<Seat, number> = { bottom: 1000, top: 1000, right: 1000, left: 1000 }
    const teamOf = (seat: Seat): Team => (seat === 'bottom' || seat === 'top' ? 'A' : 'B')
    const applyModel = (winner: Team): void => {
      const avg = (t: Team): number => { const s = (Object.keys(model) as Seat[]).filter((x) => teamOf(x) === t); return s.reduce((sum, x) => sum + model[x], 0) / s.length }
      const avgA = avg('A'); const avgB = avg('B')
      for (const seat of Object.keys(model) as Seat[]) {
        const t = teamOf(seat)
        model[seat] = Math.max(100, model[seat] + computeEloChange(model[seat], t === 'A' ? avgB : avgA, t === winner))
      }
    }
    const assertModel = (matches: number, label: string): void => {
      for (const seat of ['bottom', 'top', 'right', 'left'] as const) {
        assert.equal(rating(p[seat]), model[seat], `${label}: рейтингът на ${seat}`)
        assert.equal(eloUpdates(p[seat]), matches, `${label}: ELO обновявания на ${seat}`)
      }
    }

    // Четири поредни мача в СЪЩАТА стая („Играй пак“ → „Преиграй“ → …), различни победители.
    const winners: Team[] = ['A', 'B', 'A', 'A']
    const matches: ServerRoom[] = []
    for (const [i, winnerTeam] of winners.entries()) {
      const room = i === 0 ? belotRoom(`room-${randomUUID()}`, p, { winnerTeam }) : replayOf(matches[i - 1]!, { winnerTeam })
      matches.push(room)
      assert.equal(store.recordCompletedMatchWithStats(room).statsRecorded, true)
      applyModel(winnerTeam)
      assertModel(i + 1, `след мач ${i + 1}`)
    }

    // Повторна обработка на всички мачове (дублирано известие / скенер) и през „рестартиран“ store.
    for (const room of matches) store.recordCompletedMatchWithStats(room)
    const restarted = await createPlayerProgressStore(dbPath)
    try { for (const room of matches) restarted.recordCompletedMatchWithStats(room) } finally { restarted.close() }
    assertModel(4, 'след повторна обработка и рестарт')

    // Стар финал (преди cutover), който СТАРАТА версия вече е отчела (profile_match_results има редовете).
    const q = newPlayers('B9old')
    const oldRoomId = `room-${randomUUID()}`
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) {
      rawDb.prepare(`INSERT INTO profile_match_results (room_id, profile_id, team, did_win, is_guest_trial) VALUES (?, ?, ?, ?, 0)`)
        .run(oldRoomId, q[seat], teamOf(seat), teamOf(seat) === 'A' ? 1 : 0)
    }
    const alreadyCounted = belotRoom(oldRoomId, q, { winnerTeam: 'A', endedAt: CUTOVER - 60_000 })
    store.recordCompletedMatchWithStats(alreadyCounted)
    store.recordCompletedMatchWithStats(alreadyCounted)
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) {
      assert.equal(eloUpdates(q[seat]), 0, `вече отчетен стар финал: без ELO (${seat})`)
      assert.equal(rating(q[seat]), 1000)
    }

    // Недовършен стар финал, още неотчетен (маркер след рестарт): ELO точно веднъж.
    const r = newPlayers('B9pending')
    const pending = belotRoom(`room-${randomUUID()}`, r, { winnerTeam: 'B', endedAt: CUTOVER - 1000 })
    store.recordCompletedMatchWithStats(pending)
    store.recordCompletedMatchWithStats(pending)
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) assert.equal(eloUpdates(r[seat]), 1, `недовършен стар финал: точно едно ELO обновяване (${seat})`)
    assert.equal(rating(r.right), 1000 + computeEloChange(1000, 1000, true))
    assert.equal(rating(r.bottom), Math.max(100, 1000 + computeEloChange(1000, 1000, false)))

    // Неуспешна статистика не оставя „половин“ ELO; после точно веднъж.
    const s = newPlayers('B9fail')
    const failing = belotRoom(`room-${randomUUID()}`, s, { winnerTeam: 'A' })
    rawDb.exec(`CREATE TRIGGER inject_elo_failure BEFORE UPDATE ON profile_progress WHEN NEW.profile_id = '${s.left}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`)
    const origError = console.error
    console.error = () => {}
    try { assert.equal(store.recordCompletedMatchWithStats(failing).statsRecorded, false) } finally { console.error = origError }
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) assert.equal(eloUpdates(s[seat]), 0, `провал: ELO върнато (${seat})`)
    rawDb.exec('DROP TRIGGER inject_elo_failure')
    store.recordCompletedMatchWithStats(failing)
    store.recordCompletedMatchWithStats(failing)
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) assert.equal(eloUpdates(s[seat]), 1, `след отстраняване: точно веднъж (${seat})`)
  } finally {
    rawDb.exec('DROP TRIGGER IF EXISTS elo_audit_trg; DROP TRIGGER IF EXISTS inject_elo_failure; DROP TABLE IF EXISTS elo_audit;')
  }
})

await check('[B10] Белот финал: изплащането е успешно, статистиката — не → маркерът остава; скенерът довършва статистиката точно веднъж; без второ изплащане', async () => {
  const PRIZE = 180
  const p = newPlayers('B10')
  for (const id of Object.values(p)) {
    rawDb.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000`).run(id)
  }
  const wallet = (id: string): number => (rawDb.prepare(`SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?`).get(id) as { b: number }).b
  const room = belotRoom(`room-${randomUUID()}`, p, { winnerTeam: 'A' })
  const scope = getRoomStakeLedgerScope(room)
  const payoutRows = (): Array<{ profile_id: string; amount: number }> =>
    rawDb.prepare(`SELECT profile_id, amount FROM match_economy_ledger WHERE room_id = ? AND entry_type = 'winner_payout' ORDER BY profile_id`).all(scope) as Array<{ profile_id: string; amount: number }>
  const completionRows = (): number => (rawDb.prepare(`SELECT COUNT(*) n FROM belot_match_completion_ledger WHERE match_scope = ?`).get(scope) as { n: number }).n

  const economy = await createMatchEconomyStore(dbPath, { getPrize: () => PRIZE, failStop: (error: Error): never => { throw error } })
  const snapshots = await createActiveRoomSnapshotStore(dbPath)
  const noLog = (): void => {}
  const origError = console.error; const origWarn = console.warn
  try {
    // ─── Трайният маркер на финала (както го пише index.ts при match-ended) ───
    snapshots.upsertRoom(room)
    assert.equal(snapshots.finalizeMatch(room, JSON.stringify(room), room.game.stateVersion, room.game.startedAt), 1, 'маркерът е записан')
    assert.equal(snapshots.listPendingFinals(10, null).filter((f) => f.roomId === room.id).length, 1)

    // ─── Глуто на index.ts (completeBelotFinalSettlement / completeBelotFinalFromMarker), по оригинала ───
    let heldRetries = 0
    const settle = (r: ServerRoom, completionLedger: 'written' | 'skipped' | 'failed', statsRecorded: boolean, payoutSettled: boolean): 'settled' | 'pending' => {
      if (completionLedger !== 'failed' && statsRecorded && payoutSettled) { snapshots.removeSettledFinal(r.id, r.game.stateVersion); return 'settled' }
      heldRetries++ // ensureHeldPayoutRegistrationRetryTimer()
      return 'pending'
    }
    const completeFromMarker = (final: PendingRoomFinal): 'settled' | 'pending' => {
      const r = final.room!
      let completionLedger: 'written' | 'skipped' | 'failed' = 'failed'
      let statsRecorded = false
      try { const o = store.recordCompletedMatchWithStats(r); completionLedger = o.completionLedger; statsRecorded = o.statsRecorded } catch { /* нов опит */ }
      let payoutSettled = r.config.isGuestTrial === true
      if (!payoutSettled && completionLedger !== 'failed') {
        const payoutResult = economy.payoutMatchWinners(r)
        payoutSettled = payoutResult.ok || payoutResult.settled === true
      }
      return settle(r, completionLedger, statsRecorded, payoutSettled)
    }

    // ─── 1) ЖИВ път: провал в статистиката (инжектиран), изплащането успява ───
    rawDb.exec(`CREATE TRIGGER inject_stats_failure BEFORE UPDATE ON profile_progress WHEN NEW.profile_id = '${p.top}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`)
    console.error = noLog
    const live = store.recordCompletedMatchWithStats(room)
    console.error = origError
    assert.deepEqual(live, { completionLedger: 'written', statsRecorded: false }, 'кампанийният журнал е записан, статистиката — не')
    const livePayout = economy.payoutMatchWinners(room)
    assert.equal(livePayout.ok, true, 'изплащането не зависи от статистиката')
    assert.equal(settle(room, live.completionLedger, live.statsRecorded, livePayout.ok), 'pending', 'маркерът НЕ се маха при неуспешна статистика')
    assert.equal(snapshots.listPendingFinals(10, null).filter((f) => f.roomId === room.id).length, 1, 'маркерът е още там')
    for (const seat of ['bottom', 'right', 'top', 'left'] as const) assert.deepEqual(stats(p[seat]), ZERO, `${seat}: статистиката не е записана`)
    const paidOnce = payoutRows()
    assert.equal(paidOnce.length, 2)
    assert.ok(paidOnce.every((r) => r.amount === PRIZE && (r.profile_id === p.bottom || r.profile_id === p.top)))
    const walletsAfterPayout = Object.fromEntries(Object.values(p).map((id) => [id, wallet(id)]))
    assert.equal(wallet(p.bottom), 1_000_000 + PRIZE)
    assert.equal(wallet(p.right), 1_000_000)
    assert.equal(completionRows(), 4)

    // ─── 2) Скенерът (СЪЩЕСТВУВАЩИЯТ createBelotSettlementScanner) докато проблемът още съществува ───
    let clock = 1_000_000
    const scanner = createBelotSettlementScanner({
      list: (limit, after) => snapshots.listPendingFinals(limit, after).filter((f) => f.roomId === room.id),
      complete: completeFromMarker, now: () => clock, log: noLog,
    })
    console.error = noLog
    const stillFailing = scanner.runCycle()
    console.error = origError
    assert.equal(stillFailing.settled, 0, 'докато статистиката се проваля — не е уредено')
    assert.equal(payoutRows().length, 2, 'повторният опит не плаща втори път')
    for (const id of Object.values(p)) assert.equal(wallet(id), walletsAfterPayout[id], 'портфейлите са непроменени')

    // ─── 3) Проблемът е отстранен; след backoff скенерът довършва статистиката ───
    rawDb.exec('DROP TRIGGER inject_stats_failure')
    const tooEarly = scanner.runCycle()
    assert.equal(tooEarly.settled, 0, 'backoff още тече')
    clock += 31_000
    const recovered = scanner.runCycle()
    assert.equal(recovered.settled, 1, 'скенерът довършва финала без рестарт')
    assert.equal(snapshots.listPendingFinals(10, null).filter((f) => f.roomId === room.id).length, 0, 'маркерът е махнат')
    assert.deepEqual(stats(p.bottom), belotStats(1, 1))
    assert.deepEqual(stats(p.top), belotStats(1, 1))
    assert.deepEqual(stats(p.right), belotStats(1, 0))
    assert.deepEqual(stats(p.left), belotStats(1, 0))
    assert.equal(ledgerRows(scope).length, 4, 'ledger: точно по един ред на участник')

    // ─── 4) Без второ изплащане и без втори ред в журналите ───
    assert.deepEqual(payoutRows(), paidOnce, 'изплащането е точно веднъж — същите редове')
    for (const id of Object.values(p)) assert.equal(wallet(id), walletsAfterPayout[id], 'портфейлите са същите като след първото изплащане')
    assert.equal(completionRows(), 4, 'кампанийният журнал: без дубликати')
    const idle = scanner.runCycle()
    assert.equal(idle.read, 0, 'няма какво повече да се довършва')
    assert.deepEqual(stats(p.bottom), belotStats(1, 1), 'без дублиране при следващи цикли')
    assert.ok(heldRetries >= 2, 'докато беше неуредено, остана в съществуващия повторен опит')
  } finally {
    console.error = origError; console.warn = origWarn
    rawDb.exec('DROP TRIGGER IF EXISTS inject_stats_failure')
    economy.close(); snapshots.close()
  }
})

// ═══════════════════════════════════════════════════════════════════════
// S: Свара (реалните помощници)
// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== S/L/X: Свара, Ludo, непознат source ===')

await check('[S1] Свара: per-game броячи; победител-бот (R23) -> игра, не победа; повторно -> no-op', () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()]
  insertProfile(a, 'S1 a'); insertProfile(b, 'S1 b'); insertProfile(c, 'S1 c')
  const progression = createSvaraProgression(store)
  // Мач 1: победител a, под човешки контрол.
  const match1 = { phase: 'finished', seats: [a, b, c], winnerId: a, decidedWinner: { byBot: false } } as never
  const part1 = getSvaraProgressionParticipants(match1)!
  for (const id of part1.playerIds) progression.record('svara-m1', id, id === part1.winnerId)
  for (const id of part1.playerIds) progression.record('svara-m1', id, id === part1.winnerId) // повторно
  // Мач 2: победител b, но определен под заместващ бот -> без победа за никого.
  const match2 = { phase: 'finished', seats: [a, b, c], winnerId: b, decidedWinner: { byBot: true } } as never
  const part2 = getSvaraProgressionParticipants(match2)!
  assert.equal(part2.winnerId, null)
  for (const id of part2.playerIds) progression.record('svara-m2', id, id === part2.winnerId)
  assert.deepEqual(stats(a), { ...ZERO, c: 2, w: 1, sc: 2, sw: 1 })
  assert.deepEqual(stats(b), { ...ZERO, c: 2, w: 0, sc: 2, sw: 0 })
  assert.equal(progression.recordedCount('svara-m1'), 3)
})

await check('[L1] Ludo: бот-контролиран победител -> игра, не победа; върнал се победител -> победа; повторно -> no-op', () => {
  const [red, blue, green, yellow] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  for (const [i, id] of [red, blue, green, yellow].entries()) insertProfile(id, `L1 ${i}`)
  const mk = (matchId: string, winnerColor: string, botControlledColors: string[]) => ({
    matchId,
    players: [{ profileId: red, color: 'red' }, { profileId: blue, color: 'blue' }, { profileId: green, color: 'green' }, { profileId: yellow, color: 'yellow' }],
    state: { status: 'finished', winnerColor },
    botControlledColors,
  }) as unknown as LudoMatchSnapshot
  const botWin = mk(`ludo-${randomUUID()}`, 'red', ['red'])
  assert.equal(recordLudoMatchProgression(store, botWin), true)
  assert.equal(recordLudoMatchProgression(store, botWin), true)
  assert.deepEqual(stats(red), { ...ZERO, c: 1, w: 0, lc: 1, lw: 0 })
  assert.deepEqual(stats(blue), { ...ZERO, c: 1, w: 0, lc: 1, lw: 0 })
  // Следващ мач: red се е върнал (цветът не е в списъка) и печели.
  const ownWin = mk(`ludo-${randomUUID()}`, 'red', [])
  recordLudoMatchProgression(store, ownWin)
  assert.deepEqual(stats(red), { ...ZERO, c: 2, w: 1, lc: 2, lw: 1 })
  // Победител без бот, но друг цвят е под бот -> победата остава.
  const otherBot = mk(`ludo-${randomUUID()}`, 'green', ['blue'])
  recordLudoMatchProgression(store, otherBot)
  assert.deepEqual(stats(green), { ...ZERO, c: 3, w: 1, lc: 3, lw: 1 })
  // Стар формат на snapshot без полето botControlledColors (boot recovery от суров JSON) не гърми.
  const legacyShape = { ...mk(`ludo-${randomUUID()}`, 'yellow', []) } as Record<string, unknown>
  delete legacyShape.botControlledColors
  assert.equal(recordLudoMatchProgression(store, legacyShape as unknown as LudoMatchSnapshot), true)
  assert.equal(stats(yellow).lw, 1)
})

await check('[X1] Непознат source: увеличава само общите броячи (съвместимост), идемпотентно', () => {
  const id = randomUUID(); insertProfile(id, 'X1')
  assert.equal(store.recordCompletedGameForProfile('x-scope', id, 'some_future_game', true).recorded, true)
  assert.equal(store.recordCompletedGameForProfile('x-scope', id, 'some_future_game', true).recorded, false)
  assert.deepEqual(stats(id), { ...ZERO, c: 1, w: 1 })
})

// ═══════════════════════════════════════════════════════════════════════
// C1: съответствие общи ↔ сбор по игри след всички сценарии (без профили от непознати source-ове)
// ═══════════════════════════════════════════════════════════════════════
await check('[C1] След всички сценарии общите броячи = сбор по игри за всеки профил (освен X1 с непознат source)', () => {
  const bad = rawDb.prepare(`
    SELECT profile_id, completed_games_count, won_games_count,
           belot_completed_games_count + svara_completed_games_count + ludo_completed_games_count AS sc,
           belot_won_games_count + svara_won_games_count + ludo_won_games_count AS sw
    FROM profile_progress
    WHERE (completed_games_count <> belot_completed_games_count + svara_completed_games_count + ludo_completed_games_count
        OR won_games_count <> belot_won_games_count + svara_won_games_count + ludo_won_games_count)
      -- B5 (a) умишлено вмъква „стари“ редове с вече зададени общи + belot броячи (в синхрон)
  `).all() as Array<{ profile_id: string }>
  // единственото допустимо несъответствие е профилът от [X1] (непознат source -> само общи)
  assert.equal(bad.length, 1, `очаквах само профила от X1, получих ${JSON.stringify(bad)}`)
  assert.equal(rawDb.prepare(`SELECT COUNT(*) n FROM profile_completed_game_ledger WHERE scope_id = 'x-scope'`).get()!.n, 1)
})

rawDb.close()
store.close()
await rm(workDir, { recursive: true, force: true }).catch(() => {})

console.log('\n' + '═'.repeat(75))
console.log(`Passed: ${passed}  Failed: ${failed}`)
console.log('═'.repeat(75) + '\n')
process.exit(failed > 0 ? 1 : 0)

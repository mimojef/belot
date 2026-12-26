/**
 * checkCampaignBotParticipationUnified — ЕДИНЕН договор за приключил мач във ВСИЧКИ четири игри (Белот, „Не се сърди човече“, „Свара“, „Домино“): статистика, ниво, дневни мисии и кампании.
 *
 * Правилото (собственик, 27.12.2026): при приключил мач участникът получава изигран мач, прогрес на нивото и мисиите/кампаниите за УЧАСТИЕ — независимо от заместване с бот. Победата, мисията за
 * победа и кампанията за победа („Само при победа“) се отчитат само ако профилът НЕ е бил управляван от бот при приключването. При Белот оценката е ИНДИВИДУАЛНА (по място): човешкият партньор
 * на заместения получава победата си. Допустимостта (профил, период, вход, вид маса) и финансите не се променят; историческите начисления не се преизчисляват.
 *
 * Една таблица от очаквания се изпълнява през РЕАЛНИТЕ пътища на всяка игра — незабавното начисляване (куката) И повторната обработка (reconcile върху същите трайни данни), в две правила на кампанията:
 *   [1] Белот   — победител човек | заместен (партньорът печели) | заместени и двамата партньори
 *   [2] Човече  — победител човек | победител под заместващ бот
 *   [3] Свара   — победител човек | победител под заместващ бот
 *   [4] Домино  — победител човек | победител под заместващ бот
 *   [5] без преизчисляване: вече начислен ред (по старото правило) не се променя; повторно пускане не удвоява
 *   [6] статично: едно общо решение (campaignDidWin), никой път не изключва участник заради бот
 *
 * Пускане: npm run check:campaign-bot-unified (от папка server).
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'

import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore, type PlayerProgressStore } from '../src/db/playerProgressStore.js'
import { getRoomStakeLedgerScope } from '../src/db/matchEconomyStore.js'
import { createCampaignAdminStore, NEW_CAMPAIGN_DEFAULT_RULE, type CampaignAdminSaveInput, type CampaignAdminStore } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignsStore, type CampaignsStore } from '../src/campaigns/campaignsStore.js'
import { campaignDidWin, createCampaignCreditStore, type CampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import {
  reconcileMissingBelotCampaignCredits,
  reconcileMissingDominoCampaignCredits,
  reconcileMissingLudoCampaignCredits,
  reconcileMissingSvaraCampaignCredits,
  recordBelotMatchForCampaign,
  recordDominoMatchForCampaign,
  recordLudoMatchForCampaign,
  recordSvaraMatchForCampaign,
} from '../src/campaigns/campaignGameHooks.js'
import { recordLudoMatchProgression } from '../src/game/ludoMatchProgression.js'
import type { LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import { getSvaraProgressionParticipants, SVARA_PROGRESSION_SOURCE } from '../src/games/svara/svaraProgression.js'
import { createDominoCompletionHandler, DOMINO_COMPLETION_SOURCE, type DominoCompletionCampaignInput } from '../src/games/domino/integration/dominoCompletion.js'
import type { DominoOutboxEvent } from '../src/games/domino/store/index.js'
import type { Seat, ServerRoom, Team } from '../src/core/serverTypes.js'
import type { ServerAuthoritativeGameState } from '../src/game/serverGameTypes.js'
import { T0 } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try { await fn(); passedChecks += 1; console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`) } catch (error) { failedChecks += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }

const DAY = 86_400_000
const iso = (ms: number): string => new Date(ms).toISOString()
const sqliteSeconds = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const STAKE = 5000
const UNITS = 2

// ── Общата мигрирана база (шаблон) и среди ──────────────────────────────────────────────────────────────
const workDir = mkdtempSync(join(tmpdir(), 'pika-campaign-bot-unified-'))
const templatePath = join(workDir, 'template.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: templatePath })
{
  const db = new DatabaseSync(templatePath)
  db.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(STAKE, 8000)
  const ins = db.prepare(`INSERT OR IGNORE INTO mission_templates (mission_id, mission_type, title, target_count, reward_yellow_coins, is_active, is_staged, sort_order) VALUES (?, ?, ?, 3, 10, 1, 0, 0)`)
  ins.run('m-play-uni', 'play_games', 'Изиграй игри')
  ins.run('m-win-uni', 'win_games', 'Спечели игри')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  db.close()
}

type Env = { path: string; raw: DatabaseSync; progress: PlayerProgressStore; admin: CampaignAdminStore; campaigns: CampaignsStore; credit: CampaignCreditStore; close: () => void }
let envSeq = 0
async function makeEnv(): Promise<Env> {
  envSeq += 1
  const path = join(workDir, `env-${envSeq}.sqlite`)
  const template = new DatabaseSync(templatePath)
  template.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`)
  template.close()
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const progress = await createPlayerProgressStore(path)
  const admin = await createCampaignAdminStore(path)
  const campaigns = await createCampaignsStore(path)
  const credit = await createCampaignCreditStore(path)
  return { path, raw, progress, admin, campaigns, credit, close: () => { credit.close(); campaigns.close(); admin.close(); progress.close(); raw.close() } }
}
function profile(env: Env, id: string): void {
  env.raw.prepare(`INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, 'human')`).run(id, id, id.toLowerCase())
}
type Mode = 'winner_only' | 'all_participants'
function createCampaign(env: Env, mode: Mode): string {
  profile(env, 'admin-uni')
  const actor = { type: 'admin' as const, profileId: 'admin-uni' }
  const input: CampaignAdminSaveInput = {
    name: 'Кампания единна', startsAt: iso(Date.now() - 3 * DAY), endsAt: iso(Date.now() + 3 * DAY), unitNameSingular: 'тиква', unitNamePlural: 'тикви',
    earnRules: [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 1_000, rewards: [{ rewardType: 'yellow_coins', amount: 100 }] }],
    // Общото правило важи за ВСИЧКИ четири игри (Домино — изрично включено) и за двата вида маса (Белот пази случайна/частна).
    defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true, creditMode: mode, unitsPerWin: UNITS },
    tableKinds: { private: true, random: true },
  }
  const saved = env.admin.saveCampaignConfiguration(input, actor)
  assert(saved.ok, `save: ${JSON.stringify(saved)}`)
  const activated = env.campaigns.activateCampaign(saved.value.campaignId, new Date(), actor)
  assert(activated.ok, `activate: ${JSON.stringify(activated)}`)
  return saved.value.campaignId
}
const one = <T>(db: DatabaseSync, sql: string, ...params: unknown[]): T => {
  const row = db.prepare(sql).get(...(params as Array<string | number | null>))
  return (row === undefined ? undefined : { ...row }) as T
}
const progressOf = (env: Env, id: string): { completed: number; won: number } => {
  const row = one<{ c: number; w: number } | undefined>(env.raw, 'SELECT completed_games_count AS c, won_games_count AS w FROM profile_progress WHERE profile_id = ?', id)
  return { completed: row?.c ?? 0, won: row?.w ?? 0 }
}
const missions = (env: Env, id: string): { play: number; win: number } => ({
  play: Number(one<{ n: number }>(env.raw, "SELECT COALESCE(SUM(progress_count), 0) AS n FROM player_mission_progress WHERE profile_id = ? AND mission_id = 'm-play-uni'", id).n),
  win: Number(one<{ n: number }>(env.raw, "SELECT COALESCE(SUM(progress_count), 0) AS n FROM player_mission_progress WHERE profile_id = ? AND mission_id = 'm-win-uni'", id).n),
})
const unitsByProfile = (env: Env, sourceType: string, sourceId: string): Record<string, number> => {
  const rows = env.raw.prepare('SELECT profile_id AS id, units_amount AS units FROM campaign_unit_ledger WHERE source_type = ? AND source_id = ? AND units_amount > 0 ORDER BY profile_id').all(sourceType, sourceId) as Array<{ id: string; units: number }>
  return Object.fromEntries(rows.map((row) => [row.id, row.units]))
}

// ── Адаптери: как всяка игра приключва мач през РЕАЛНИТЕ си пътища ─────────────────────────────────────

type Scenario = { name: string; botControlled: readonly string[]; winners: readonly string[] }
type Adapter = {
  game: string
  sourceType: 'belot_win' | 'ludo_win' | 'svara_win' | 'domino_win'
  participants: readonly string[]
  scenarios: readonly Scenario[]
  /** Приключва мач: статистика + (hook=true: незабавна кампания). Връща идентификатора на мача в журнала на кампаниите. */
  finish: (env: Env, scenario: Scenario, hook: boolean) => Promise<string>
  /** Повторна обработка върху същите трайни данни. */
  reconcile: (env: Env) => Promise<void>
}

// ── Белот ──
type HumanParticipant = ReturnType<typeof makeHuman>
function makeHuman(profileId: string) {
  return {
    kind: 'human' as const, playerId: randomUUID(), connectionId: null, isConnected: true, joinedAt: 0, lastSeenAt: 0, reconnectToken: null, permanentlyLeftAt: null,
    identity: { accountId: null, profileId, username: null, displayName: 'Player', avatarUrl: null, level: null, rankTitle: null, skillRating: null, gender: null },
  }
}
function belotState(winnerTeam: Team, endedAt: number, botSeats: readonly Seat[]): ServerAuthoritativeGameState {
  const zero = { teamA: 0, teamB: 0 }
  const pts = winnerTeam === 'A' ? { teamA: 160, teamB: 0 } : { teamA: 0, teamB: 160 }
  const player = (seat: Seat, team: Team) => ({ seat, team, mode: 'human', controlledByBot: botSeats.includes(seat) })
  return {
    phase: 'match-ended', phaseEnteredAt: 0, targetScore: 151,
    players: { bottom: player('bottom', 'A'), right: player('right', 'B'), top: player('top', 'A'), left: player('left', 'B') },
    round: { dealerSeat: 'bottom', cutterSeat: null, firstBidderSeat: null, firstDealSeat: null, selectedCutIndex: null },
    deck: [], hands: { bottom: [], right: [], top: [], left: [] },
    bidding: { entries: [], currentSeat: null, winningBid: null, hasStarted: false, hasEnded: false, consecutivePasses: 0 },
    declarations: [], currentTrick: { leaderSeat: null, currentSeat: null, plays: [], winnerSeat: null, trickIndex: 0 }, wonTricks: { A: [], B: [] }, playing: null,
    scoring: { winningBid: { seat: 'bottom', contract: 'suit', trumpSuit: 'clubs', doubled: false, redoubled: false }, rawHandPoints: zero, rawHandTricksWon: zero, declarationPoints: zero, belotePoints: zero, sumPoints: zero, officialRoundPoints: pts, matchTotals: pts, carryOver: zero, isCapotRound: false, isNonCapotRound: true, outcomeLabel: 'Направена', outcomeShortLabel: 'Направена', outcome: 'made', counterMultiplier: 1 },
    matchEnded: { winnerTeam, targetScore: 151, finalScore: pts, endedAt },
    score: { round: { tricks: zero, declarations: zero, belote: zero, lastTen: zero, capot: zero, total: zero }, match: pts, carryOver: zero },
    timer: { activeSeat: null, startedAt: null, durationMs: null, expiresAt: null },
  } as unknown as ServerAuthoritativeGameState
}
function belotRoom(roomId: string, seatProfiles: Record<Seat, string>, botSeats: readonly Seat[], endedAt: number): ServerRoom {
  const humans: Record<Seat, HumanParticipant> = { bottom: makeHuman(seatProfiles.bottom), top: makeHuman(seatProfiles.top), right: makeHuman(seatProfiles.right), left: makeHuman(seatProfiles.left) }
  return {
    id: roomId, status: 'playing', createdAt: 0, updatedAt: 0, hostPlayerId: null,
    config: { maxPlayers: 4, allowBots: true, isPrivate: true, isPrivateTableOrigin: true, joinCode: null, stakeAmount: STAKE, targetScore: 151, turnTimeMs: 15000, reconnectGraceMs: 30000, isGuestTrial: false },
    seats: { bottom: { seat: 'bottom', team: 'A', participant: humans.bottom }, top: { seat: 'top', team: 'A', participant: humans.top }, right: { seat: 'right', team: 'B', participant: humans.right }, left: { seat: 'left', team: 'B', participant: humans.left } },
    game: { phase: 'match-ended', stateVersion: 1, startedAt: 0, updatedAt: 0, activeTimerId: null, timerDeadlineAt: null, authoritativeState: belotState('A', endedAt, botSeats) },
    replayVotes: [], leaveVotes: [],
  } as unknown as ServerRoom
}
const BELOT_SEATS: Record<Seat, string> = { bottom: 'b-bottom', top: 'b-top', right: 'b-right', left: 'b-left' }
const belot: Adapter = {
  game: 'Белот', sourceType: 'belot_win', participants: Object.values(BELOT_SEATS),
  scenarios: [
    { name: 'победител човек (двамата партньори печелят)', botControlled: [], winners: ['b-bottom', 'b-top'] },
    { name: 'заместен е един от победителите: партньорът му печели, заместеният — само участие', botControlled: ['b-bottom'], winners: ['b-top'] },
    { name: 'заместени са и двамата победители: никой не печели', botControlled: ['b-bottom', 'b-top'], winners: [] },
  ],
  finish: async (env, scenario, hook) => {
    for (const id of Object.values(BELOT_SEATS)) profile(env, id)
    const botSeats = (Object.entries(BELOT_SEATS) as Array<[Seat, string]>).filter(([, id]) => scenario.botControlled.includes(id)).map(([seat]) => seat)
    const room = belotRoom(`room-${randomUUID()}`, BELOT_SEATS, botSeats, Date.now() + 1000)
    const result = env.progress.recordCompletedMatch(room)
    assert(result === 'written', `belot recordCompletedMatch: ${result}`)
    if (hook) recordBelotMatchForCampaign({ campaignCreditStore: env.credit, room, isTournamentMatch: false })
    return getRoomStakeLedgerScope(room)
  },
  reconcile: async (env) => { await reconcileMissingBelotCampaignCredits(env.path, env.credit, { limit: 100 }) },
}

// ── „Не се сърди човече“ ──
const LUDO_PLAYERS = ['l-red', 'l-yellow', 'l-green', 'l-blue']
const LUDO_COLORS = ['red', 'yellow', 'green', 'blue'] as const
const ludo: Adapter = {
  game: 'Не се сърди човече', sourceType: 'ludo_win', participants: LUDO_PLAYERS,
  scenarios: [
    { name: 'победител човек', botControlled: [], winners: ['l-red'] },
    { name: 'победител под заместващ бот: участник без победа', botControlled: ['l-red'], winners: [] },
  ],
  finish: async (env, scenario, hook) => {
    for (const id of LUDO_PLAYERS) profile(env, id)
    const matchId = `ludo-${randomUUID()}`
    const players = LUDO_PLAYERS.map((profileId, index) => ({ profileId, displayName: profileId, avatarUrl: null, color: LUDO_COLORS[index]! }))
    const snapshot = {
      matchId, ludoRoomId: `room-${matchId}`, stake: STAKE, revision: 4, serverNow: 0, deadlineAt: null, players,
      state: { status: 'finished', winnerColor: 'red', leftColors: [], activeColor: 'red', turnPhase: 'waiting_for_roll', turnVersion: 1 },
      events: [], botControlledColors: LUDO_PLAYERS.map((id, index) => (scenario.botControlled.includes(id) ? LUDO_COLORS[index]! : null)).filter((color): color is typeof LUDO_COLORS[number] => color !== null), diceLuckByColor: {},
    } as unknown as LudoMatchSnapshot
    // Трайният запис на приключилия мач (историята, откъдето чете повторната обработка) — както го оставя runtime-ът.
    env.raw.prepare(`INSERT INTO ludo_room_matches (match_id, ludo_room_id, status, stake, player_count, players_json, winner_profile_id, finished_at) VALUES (?, ?, 'finished', ?, 4, ?, 'l-red', ?)`)
      .run(matchId, `room-${matchId}`, STAKE, JSON.stringify(players), sqliteSeconds(Date.now()))
    assert(recordLudoMatchProgression(env.progress, snapshot), 'ludo progression')
    if (hook) assert(recordLudoMatchForCampaign({ campaignCreditStore: env.credit, snapshot, eventAt: new Date() }), 'ludo campaign hook')
    return matchId
  },
  reconcile: async (env) => { await reconcileMissingLudoCampaignCredits(env.path, env.credit, { limit: 100 }) },
}

// ── „Свара“ ──
const SVARA_PLAYERS = ['s-1', 's-2', 's-3']
const svara: Adapter = {
  game: 'Свара', sourceType: 'svara_win', participants: SVARA_PLAYERS,
  scenarios: [
    { name: 'победител човек', botControlled: [], winners: ['s-1'] },
    { name: 'победител под заместващ бот: участник без победа', botControlled: ['s-1'], winners: [] },
  ],
  finish: async (env, scenario, hook) => {
    for (const id of SVARA_PLAYERS) profile(env, id)
    const matchId = `svara-${randomUUID()}`
    const byBot = scenario.botControlled.includes('s-1')
    // Приключил платен мач — както го оставя лобито: снимка + финансов ред (откъдето четат и незабавното начисляване, и повторната обработка).
    env.raw.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 5, 'finished', '{}', ?)`).run(matchId, sqliteSeconds(Date.now()))
    env.raw.prepare(`INSERT INTO svara_match_finance (match_id, attempt, ledger_scope, status, terms_json, participants_json, winner_profile_id, winner_controlled_by_bot) VALUES (?, 1, ?, 'paid', ?, ?, 's-1', ?)`)
      .run(matchId, `${matchId}:a1`, JSON.stringify({ gameKey: 'svara', entryFee: STAKE, paidEntries: SVARA_PLAYERS.length }), JSON.stringify(SVARA_PLAYERS), byBot ? 1 : 0)
    // Статистиката — през правилото на играта за участниците и победата (победител под бот → без победа).
    const participants = getSvaraProgressionParticipants({ phase: 'finished', seats: SVARA_PLAYERS, winnerId: 's-1', decidedWinner: { playerId: 's-1', byBot } } as never)
    assert(participants !== null, 'svara participants')
    for (const id of participants.playerIds) assert(env.progress.recordCompletedGameForProfile(matchId, id, SVARA_PROGRESSION_SOURCE, id === participants.winnerId).ok, 'svara stats')
    if (hook) assert(recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId }), 'svara campaign hook')
    return matchId
  },
  reconcile: async (env) => { await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { limit: 100 }) },
}

// ── „Домино“ ──
const DOMINO_PLAYERS = ['d-1', 'd-2', 'd-3', 'd-4']
function dominoEvent(matchId: string, winnerControlledByBot: boolean, finishedAt: number): DominoOutboxEvent {
  return {
    outboxId: 1, matchId, eventType: 'match-finished', idempotencyKey: `domino:match-finished:${matchId}`, createdAt: finishedAt, deliveredAt: null, deliveryAttempts: 0,
    payload: { v: 1, event: 'match-finished', matchId, revision: 9, finishedAt, winnerId: 'd-1', reason: 'target', winnerControlledByBot, initialPlayerCount: 4, entryFee: STAKE, participants: DOMINO_PLAYERS.map((profileId, seat) => ({ profileId, seat, status: seat === 3 ? 'leaving' : 'active', score: 10 * seat })) },
  }
}
const domino: Adapter = {
  game: 'Домино', sourceType: 'domino_win', participants: DOMINO_PLAYERS,
  scenarios: [
    { name: 'победител човек', botControlled: [], winners: ['d-1'] },
    { name: 'победител под заместващ бот: участник без победа', botControlled: ['d-1'], winners: [] },
  ],
  finish: async (env, scenario, hook) => {
    for (const id of DOMINO_PLAYERS) profile(env, id)
    const matchId = `domino-${randomUUID()}`
    const finishedAt = Date.now()
    const byBot = scenario.botControlled.includes('d-1')
    // Трайните таблици на мача (откъдето чете повторната обработка) — както ги оставя хранилището.
    env.raw.prepare(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, finished_at_ms) VALUES (?, 1, 3, 'finished', '{}', ?, ?, ?, ?)`).run(matchId, '0'.repeat(64), finishedAt - 60_000, finishedAt, finishedAt)
    env.raw.prepare(`INSERT INTO domino_match_tables (match_id, table_id, creator_profile_id, entry_fee, capacity, turn_seconds, target_score, settings_json, started_at_ms) VALUES (?, ?, 'd-1', ?, 4, 15, 100, '{}', ?)`).run(matchId, `table-${matchId}`, STAKE, finishedAt - 60_000)
    DOMINO_PLAYERS.forEach((id, seat) => env.raw.prepare(`INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment, final_score) VALUES (?, ?, ?, ?, 0, ?)`).run(matchId, id, seat, seat === 3 ? 'leaving' : 'active', 10 * seat))
    env.raw.prepare(`INSERT INTO domino_match_results (match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms) VALUES (?, 'd-1', 'target', ?, 4, 3, ?)`).run(matchId, byBot ? 1 : 0, finishedAt)
    const handler = createDominoCompletionHandler({
      recordProfile: (id, profileId, didWin) => env.progress.recordCompletedGameForProfile(id, profileId, DOMINO_COMPLETION_SOURCE, didWin).ok,
      ...(hook ? {
        readEntryFee: () => ({ status: 'ok' as const, value: STAKE }),
        rewardCampaign: (input: DominoCompletionCampaignInput) => recordDominoMatchForCampaign({ campaignCreditStore: env.credit, matchId: input.matchId, entryFee: input.entryFee, finishedAtMs: input.finishedAtMs, winnerProfileId: input.winnerProfileId, winnerControlledByBot: input.winnerControlledByBot, participants: input.participants }),
      } : {}),
    })
    assert(handler.handle(dominoEvent(matchId, byBot, finishedAt)) === 'done', 'domino handler')
    void T0
    return matchId
  },
  reconcile: async (env) => { await reconcileMissingDominoCampaignCredits(env.path, env.credit, { limit: 100 }) },
}

const ADAPTERS: readonly Adapter[] = [belot, ludo, svara, domino]

/** Един и същ договор за всяка игра, всяко правило на кампанията и двата пътя (незабавно / повторна обработка). */
async function runContract(adapter: Adapter, scenario: Scenario): Promise<void> {
  for (const mode of ['winner_only', 'all_participants'] as const) {
    const results: Record<string, Record<string, number>> = {}
    for (const path of ['hook', 'reconcile'] as const) {
      const env = await makeEnv()
      try {
        createCampaign(env, mode)
        const sourceId = await adapter.finish(env, scenario, path === 'hook')
        if (path === 'reconcile') await adapter.reconcile(env)
        const label = `${adapter.game} / ${scenario.name} / ${mode} / ${path}`
        // Статистика, ниво и мисии: изигран мач за ВСЕКИ участник; победа само за непод управление на бот.
        for (const id of adapter.participants) {
          const won = scenario.winners.includes(id)
          eq(progressOf(env, id), { completed: 1, won: won ? 1 : 0 }, `${label}: стат. ${id}`)
          eq(missions(env, id), { play: 1, win: won ? 1 : 0 }, `${label}: мисии ${id}`)
        }
        // Кампании: „Само при победа“ — само победителите; „Всички участници“ — ВСИЧКИ (и заместените).
        const units = unitsByProfile(env, adapter.sourceType, sourceId)
        const expected = Object.fromEntries((mode === 'winner_only' ? [...scenario.winners] : [...adapter.participants]).sort().map((id) => [id, UNITS]))
        eq(units, expected, `${label}: кампания`)
        results[path] = units
        // Повторно пускане на повторната обработка и на куката — нищо ново.
        await adapter.reconcile(env)
        eq(unitsByProfile(env, adapter.sourceType, sourceId), expected, `${label}: идемпотентно`)
      } finally { env.close() }
    }
    eq(results.hook, results.reconcile, `${adapter.game} / ${scenario.name} / ${mode}: незабавното начисляване и повторната обработка дават ЕДНО И СЪЩО`)
  }
}

for (const [index, adapter] of ADAPTERS.entries()) {
  await check(`[${index + 1}] ${adapter.game}: ${adapter.scenarios.map((scenario) => scenario.name).join(' · ')} (статистика, ниво, мисии, кампании; незабавно и повторна обработка)`, async () => {
    for (const scenario of adapter.scenarios) await runContract(adapter, scenario)
  })
}

// ── [5] без преизчисляване на историята ─────────────────────────────────────────────────────────────

await check('[5] без преизчисляване: вече начислен ред (по старото правило) остава непроменен; новото решение важи само за още неначисленото; повторно пускане не удвоява', async () => {
  const env = await makeEnv()
  try {
    for (const id of Object.values(BELOT_SEATS)) profile(env, id)
    const campaignId = createCampaign(env, 'winner_only')
    const room = belotRoom(`room-${randomUUID()}`, BELOT_SEATS, ['bottom'], Date.now() + 1000)
    const sourceId = getRoomStakeLedgerScope(room)
    // Историческо начисление по СТАРОТО правило: заместеният е начислен като победител (2 единици).
    const old = env.credit.creditCampaignUnits({ profileId: 'b-bottom', sourceType: 'belot_win', sourceId, eventAt: new Date(), stakeAmount: STAKE, didWin: true, tableKind: 'private' })
    ok(old.ok, 'the historical credit exists')
    const before = unitsByProfile(env, 'belot_win', sourceId)
    eq(before, { 'b-bottom': UNITS })
    env.progress.recordCompletedMatch(room)
    recordBelotMatchForCampaign({ campaignCreditStore: env.credit, room, isTournamentMatch: false })
    await reconcileMissingBelotCampaignCredits(env.path, env.credit, { limit: 100 })
    const after = unitsByProfile(env, 'belot_win', sourceId)
    eq(after['b-bottom'], UNITS, 'the existing row is neither removed nor changed')
    eq(after['b-top'], UNITS, 'the not-yet-credited partner is credited as a winner (individual evaluation)')
    eq(Object.keys(after).sort(), ['b-bottom', 'b-top'], 'nobody else earns')
    eq(Number(one<{ n: number }>(env.raw, 'SELECT COUNT(*) AS n FROM campaign_unit_ledger WHERE campaign_id = ? AND source_id = ?', campaignId, sourceId).n), 2, 'no duplicates')
  } finally { env.close() }
})

// ── [6] статично ─────────────────────────────────────────────────────────────────────────────────

await check('[6] статично: едно общо решение (campaignDidWin); никой път не изключва участник заради бот; журналът на Белот носи индивидуалната победа', () => {
  eq([campaignDidWin(true, false), campaignDidWin(true, true), campaignDidWin(false, false), campaignDidWin(false, true)], [true, false, false, false], 'only an outcome win without bot control is a win')
  const read = (rel: string): string => readFileSync(join(serverRoot, rel), 'utf8')
  const hooks = read('src/campaigns/campaignGameHooks.ts')
  ok(!/NOT \(f\.winner_controlled_by_bot = 1 AND je\.value = f\.winner_profile_id\)/.test(hooks), 'the Svara reconciliation no longer excludes the bot winner')
  ok(!/if \(match\.winnerControlledByBot && row\.participant_profile_id === match\.winnerProfileId\) return/.test(hooks), 'no early return for the bot-controlled winner')
  ok(!/filter\(\(profileId\) => !\(match\.winnerControlledByBot/.test(hooks), 'the Svara fast path keeps every participant')
  ok(/campaignDidWin\(getTeamBySeat\(seat\) === winnerTeam, isHumanSeatBotControlledAtMatchEnd\(room, seat\)\)/.test(hooks), 'Belot decides per seat')
  ok(/const didWin = didLudoPlayerWinForStats\(snapshot, player\.color\)/.test(hooks), 'Ludo uses the same function as the statistics')
  const archive = read('src/campaigns/campaignArchiveStore.ts')
  ok(!/NOT \(f\.winner_controlled_by_bot = 1 AND je\.value = f\.winner_profile_id\)/.test(archive), 'the archive readiness does not exclude the bot winner either')
  const progress = read('src/db/playerProgressStore.ts')
  ok(/isHumanSeatBotControlledAtMatchEnd\(room, seat\)/.test(progress) && /outcome\.countsAsWin \? 1 : 0,\s*\n\s*belotLedgerStakeAmount/.test(progress), 'Belot statistics use the same helper and the journal carries the individual win')
  ok(readFileSync(join(serverRoot, '..', 'docs', 'campaign-bot-participation-unified.md'), 'utf8').includes('campaignDidWin'), 'the rule and the found differences are documented')
})

console.log(`\nCampaign bot participation unified (check:campaign-bot-unified): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)

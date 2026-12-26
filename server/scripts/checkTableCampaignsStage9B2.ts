/**
 * checkTableCampaignsStage9B2 — Етап 9Б (допълнение) на Домино: (1) миграциите 002–004 запазват ВСИЧКИ съществуващи данни и кампаниите на останалите игри; (2) разграничението между „изигран мач“ и „победа“ при
 * победител, управляван от бот, за МИСИИТЕ и за КАМПАНИИТЕ; (3) периодичната повторна обработка на кампаниите (и за кампания със ЗАДНА дата) за Домино; (4) готовността за архивиране от реалните мачове;
 * (5) сървърната страна на прозореца „Победа!“ (протокол и справка за спечелените единици). РЕАЛНИ миграции (runner-ът), РЕАЛНИТЕ хранилища на статистика и кампании, РЕАЛНИЯТ обработчик на outbox.
 * Целеви проверки; без мутационни тестове и пълна регресия. Реалният сървър (WebSocket) е покрит от checkCampaignMatchCreditWebSocketAuthorization ([W8]–[W11]); браузърът — от
 * scripts/checkDominoCampaignCreditClientStage9B.ts.
 *
 *   [1] миграции 002+003+004: пълна снимка на ВСЯКА таблица преди/след (всички стари колони и редове са непроменени), същите обекти, същите колони на пренаписаните таблици; интегритет; допустими нови стойности;
 *       кампаниите на Белот/Човече/Свара начисляват точно както преди; Домино при изключено правило не начислява
 *   [2] мисии и кампании: „изигран мач“ и „победа“ при победител с бот — таблица на всички комбинации (правило „Само при победа“ / „Всички участници“ × победител човек / бот)
 *   [3] периодична повторна обработка: кампания със задна дата; победител с бот; безплатен/анулиран/текущ/извън периода; идемпотентност; съвпадение с outbox пътя; курсор; нов процес
 *   [4] задачата (job): Домино е в тика, в здравето и в бройките; прозорецът по дни → милисекунди; пропуснати начисления се довършват
 *   [5] готовността за архивиране: от реалните мачове (не от outbox); бот-победителят като „изигран мач“; приключване и архив
 *   [6] прозорецът „Победа!“ (сървър): протоколът приема „domino“; справката по профил и мач; чужд профил/мач/вид → нищо
 *   [7] статично: документация, свързване, без други игри в обработчика
 *
 * Пускане: npm run check:domino-campaigns-stage9b2 (от папка server).
 */
import { strict as assert } from 'node:assert'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'

import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore, type PlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createCampaignAdminStore, NEW_CAMPAIGN_DEFAULT_RULE, type CampaignAdminSaveInput, type CampaignAdminStore } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignsStore, type CampaignsStore } from '../src/campaigns/campaignsStore.js'
import { campaignGameSourceTypeOfGameKind, createCampaignCreditStore, isDominoCampaignWin, type CampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import { createCampaignArchiveStore, type CampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import {
  createCampaignCreditReconciliationJob,
  reconcileMissingDominoCampaignCredits,
  reconciliationEventWindowMsClause,
  recordDominoMatchForCampaign,
} from '../src/campaigns/campaignGameHooks.js'
import { serializeCampaignEarnRuleSet } from '../src/campaigns/campaignEarnRuleSet.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { createDominoCompletionHandler, DOMINO_COMPLETION_SOURCE, type DominoCompletionCampaignInput } from '../src/games/domino/integration/dominoCompletion.js'
import type { DominoOutboxEvent } from '../src/games/domino/store/index.js'
import { T0 } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const DAY = 86_400_000
const iso = (ms: number): string => new Date(ms).toISOString()
const NOW = Date.now()

// ── Общата мигрирана база (шаблон) и среди ──────────────────────────────────────────────────────────────

const workDir = mkdtempSync(join(tmpdir(), 'pika-domino-campaigns-9b2-'))
const templatePath = join(workDir, 'template.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: templatePath })
{
  const db = new DatabaseSync(templatePath)
  db.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(5000, 8000)
  const ins = db.prepare(`INSERT OR IGNORE INTO mission_templates (mission_id, mission_type, title, target_count, reward_yellow_coins, is_active, is_staged, sort_order) VALUES (?, ?, ?, 3, 10, 1, 0, 0)`)
  ins.run('m-play-9b2', 'play_games', 'Изиграй игри')
  ins.run('m-win-9b2', 'win_games', 'Спечели игри')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  db.close()
}

type Env = {
  path: string
  raw: DatabaseSync
  progress: PlayerProgressStore
  admin: CampaignAdminStore
  campaigns: CampaignsStore
  credit: CampaignCreditStore
  archive: CampaignArchiveStore
  close: () => void
}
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
  const archive = await createCampaignArchiveStore(path, credit)
  return { path, raw, progress, admin, campaigns, credit, archive, close: () => { archive.close(); credit.close(); campaigns.close(); admin.close(); progress.close(); raw.close() } }
}
function profile(env: Env, id: string): string {
  env.raw.prepare(`INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, 'human')`).run(id, id, id.toLowerCase())
  return id
}
const one = <T>(db: DatabaseSync, sql: string, ...params: unknown[]): T => {
  const row = db.prepare(sql).get(...(params as Array<string | number | null>))
  return (row === undefined ? undefined : { ...row }) as T
}
const missionCount = (env: Env, id: string, missionId: string): number => Number(one<{ n: number }>(env.raw, 'SELECT COALESCE(SUM(progress_count), 0) AS n FROM player_mission_progress WHERE profile_id = ? AND mission_id = ?', id, missionId).n)
const dominoCounters = (env: Env, id: string): [number, number, number, number] => {
  const row = one<{ c: number; w: number; dc: number; dw: number }>(env.raw, 'SELECT completed_games_count AS c, won_games_count AS w, domino_completed_games_count AS dc, domino_won_games_count AS dw FROM profile_progress WHERE profile_id = ?', id)
  return [row.c, row.w, row.dc, row.dw]
}
const unitsOf = (env: Env, matchId: string): Array<[string, number]> =>
  (env.raw.prepare(`SELECT profile_id AS id, units_amount AS units FROM campaign_unit_ledger WHERE source_type = 'domino_win' AND source_id = ? AND units_amount > 0 ORDER BY profile_id`).all(matchId) as Array<{ id: string; units: number }>).map((row) => [row.id, row.units])
const dominoLedgerRows = (env: Env): number => Number(one<{ n: number }>(env.raw, "SELECT COUNT(*) AS n FROM campaign_unit_ledger WHERE source_type = 'domino_win'").n)

function finishedEvent(matchId: string, participants: string[], winnerId: string, winnerControlledByBot: boolean, finishedAt = T0 + 600_000, entryFee = 5000): DominoOutboxEvent {
  return {
    outboxId: 1, matchId, eventType: 'match-finished', idempotencyKey: `domino:match-finished:${matchId}`, createdAt: finishedAt, deliveredAt: null, deliveryAttempts: 0,
    payload: { v: 1, event: 'match-finished', matchId, revision: 9, finishedAt, winnerId, reason: 'target', winnerControlledByBot, initialPlayerCount: participants.length, entryFee, participants: participants.map((profileId, seat) => ({ profileId, seat, status: seat === 3 ? 'leaving' : 'active', score: 10 * seat })) },
  }
}

/** Обработчикът върху РЕАЛНИТЕ хранилища на средата (като в index.ts). */
function realHandler(env: Env, options: { entryFee?: number | null } = {}) {
  const errors: unknown[] = []
  const handler = createDominoCompletionHandler({
    recordProfile: (matchId, profileId, didWin) => env.progress.recordCompletedGameForProfile(matchId, profileId, DOMINO_COMPLETION_SOURCE, didWin).ok,
    readEntryFee: () => ({ status: 'ok' as const, value: options.entryFee === undefined ? 5000 : options.entryFee }),
    rewardCampaign: (input: DominoCompletionCampaignInput) => recordDominoMatchForCampaign({
      campaignCreditStore: env.credit, matchId: input.matchId, entryFee: input.entryFee, finishedAtMs: input.finishedAtMs, winnerProfileId: input.winnerProfileId, winnerControlledByBot: input.winnerControlledByBot, participants: input.participants,
    }),
    onError: (cause) => { errors.push(cause) },
  })
  return { handler, errors }
}

/** Приключил (или анулиран/текущ) мач на Домино, записан директно в таблиците на изолираната схема (както го оставя хранилището на мачовете). */
function insertDominoMatch(env: Env, match: { id: string; players: string[]; winner: string; bot: boolean; fee: number; finishedAt: number; status?: 'finished' | 'cancelled' | 'in-progress' }): void {
  const status = match.status ?? 'finished'
  env.raw.prepare(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, finished_at_ms, cancelled_at_ms)
    VALUES (?, 1, 3, ?, '{}', ?, ?, ?, ?, ?)`).run(match.id, status, '0'.repeat(64), match.finishedAt - 60_000, match.finishedAt, status === 'finished' ? match.finishedAt : null, status === 'cancelled' ? match.finishedAt : null)
  env.raw.prepare(`INSERT INTO domino_match_tables (match_id, table_id, creator_profile_id, entry_fee, capacity, turn_seconds, target_score, settings_json, started_at_ms)
    VALUES (?, ?, ?, ?, ?, 15, 100, '{}', ?)`).run(match.id, `table-${match.id}`, match.players[0]!, match.fee, match.players.length <= 2 ? 2 : 4, match.finishedAt - 60_000)
  match.players.forEach((profileId, seat) => {
    env.raw.prepare(`INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment, final_score) VALUES (?, ?, ?, ?, 0, ?)`)
      .run(match.id, profileId, seat, status === 'finished' && seat === 3 ? 'leaving' : 'active', status === 'finished' ? 10 * seat : null)
  })
  if (status === 'finished') {
    env.raw.prepare(`INSERT INTO domino_match_results (match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms) VALUES (?, ?, 'target', ?, ?, 3, ?)`)
      .run(match.id, match.winner, match.bot ? 1 : 0, match.players.length <= 2 ? 2 : 4, match.finishedAt)
  }
}

const FOUR = ['a', 'b', 'c', 'd']
const campaignWindow = { startMs: T0 - DAY, endMs: NOW + DAY }
function saveInput(options: { earnRules?: CampaignAdminSaveInput['earnRules']; defaultRule?: CampaignAdminSaveInput['defaultRule'] }): CampaignAdminSaveInput {
  return {
    name: 'Кампания Домино 9Б2', startsAt: iso(campaignWindow.startMs), endsAt: iso(campaignWindow.endMs), unitNameSingular: 'тиква', unitNamePlural: 'тикви',
    earnRules: options.earnRules ?? [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 1_000, rewards: [{ rewardType: 'yellow_coins', amount: 100 }] }],
    ...(options.defaultRule === undefined ? {} : { defaultRule: options.defaultRule }),
  }
}
function createCampaign(env: Env, options: Parameters<typeof saveInput>[0]): string {
  profile(env, 'admin-9b2')
  const actor = { type: 'admin' as const, profileId: 'admin-9b2' }
  const saved = env.admin.saveCampaignConfiguration(saveInput(options), actor)
  assert(saved.ok, `save: ${JSON.stringify(saved)}`)
  const activated = env.campaigns.activateCampaign(saved.value.campaignId, new Date(), actor)
  assert(activated.ok, `activate: ${JSON.stringify(activated)}`)
  return saved.value.campaignId
}
// „Домино“ се включва ИЗРИЧНО: по подразбиране нова кампания не го включва, докато е в затворен тест (Етап 10).
const winnerOnly = { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true, creditMode: 'winner_only' as const, unitsPerWin: 2 }
const allParticipants = { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true, creditMode: 'all_participants' as const, unitsPerWin: 2 }

// ── [1] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[1] миграции 002+003+004: пълна снимка преди/след; същите обекти и колони; интегритет; нови допустими стойности; кампаниите на останалите игри начисляват като преди', async () => {
  const root = join(workDir, 'mig-root')
  mkdirSync(join(root, 'database', 'migrations'), { recursive: true })
  const all = readdirSync(join(serverRoot, 'database', 'migrations')).filter((name) => name.endsWith('.sql')).sort()
  const newOnes = ['20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql']
  ok(newOnes.every((name) => all.includes(name)) && all.indexOf(newOnes[0]!) < all.indexOf(newOnes[1]!) && all.indexOf(newOnes[1]!) < all.indexOf(newOnes[2]!), 'the three migrations exist and are ordered')
  eq(all.slice(-4), ['20261226_001_create_domino_store.sql', ...newOnes], 'they are the last migrations')
  for (const name of all) if (!newOnes.includes(name)) cpSync(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
  const first = await ensureServerDatabaseReady({ serverRootOverride: root })
  const db = new DatabaseSync(first.databaseFilePath, { enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA foreign_keys = ON;')
    // ── Живи данни: профили, прогрес, кампании на ВСИЧКИ досегашни игри, правила, версии, начисления, награди, архив, курсори ──
    for (const id of ['p1', 'p2', 'p3']) db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, 'human')`).run(id, id, id)
    db.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, belot_completed_games_count) VALUES ('p1', 12, 5, 6), ('p2', 7, 3, 2), ('p3', 0, 0, 0)`).run()
    const campaign = db.prepare(`INSERT INTO campaigns (campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural, default_rule_enabled, default_rule_belot, default_rule_ludo, default_rule_svara, default_rule_units_per_win, default_rule_credit_mode, archived_at)
      VALUES (?, ?, ?, ?, ?, 'тиква', 'тикви', ?, ?, ?, ?, ?, ?, ?)`)
    campaign.run('c-active', 'Активна', 'active', '2026-01-01T00:00:00.000Z', '2027-12-31T00:00:00.000Z', 1, 1, 1, 0, 2, 'winner_only', null)
    campaign.run('c-done', 'Приключила', 'finished', '2025-01-01T00:00:00.000Z', '2025-12-31T00:00:00.000Z', 0, 0, 0, 0, 1, 'winner_only', '2026-01-02 00:00:00')
    const rule = db.prepare('INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES (?, ?, ?, ?, ?)')
    rule.run('c-active', 'svara', 5000, 3, 'all_participants'); rule.run('c-active', 'belot', 1000, 5, 'winner_only'); rule.run('c-done', 'ludo', 5000, 1, 'winner_only')
    const liveRules = { individual: new Map([['svara:5000', { unitsPerWin: 3, creditMode: 'all_participants' as const }], ['belot:1000', { unitsPerWin: 5, creditMode: 'winner_only' as const }]]), defaultRule: { enabled: true, belot: true, ludo: true, svara: false, domino: false, unitsPerWin: 2, creditMode: 'winner_only' as const }, tableKinds: null }
    db.prepare(`INSERT INTO campaign_rule_versions (campaign_id, version_no, effective_from, rules_json) VALUES ('c-active', 1, '1970-01-01T00:00:00.000Z', ?)`).run(serializeCampaignEarnRuleSet(liveRules))
    const ledger = db.prepare('INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at, created_at, deleted_profile_id_snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    ledger.run('c-active', 'p1', 'belot_win', 'room-1:v1', 2, '2026-12-01T10:00:00.000Z', '2026-12-01 10:00:01', null)
    ledger.run('c-active', 'p1', 'ludo_win', 'ludo-1', 2, '2026-12-02T10:00:00.000Z', '2026-12-02 10:00:01', null)
    ledger.run('c-active', 'p2', 'svara_win', 'svara-1', 3, '2026-12-03T10:00:00.000Z', '2026-12-03 10:00:01', null)
    ledger.run('c-active', 'p1', 'package_purchase', 'pk-1', 4, '2026-12-04T10:00:00.000Z', '2026-12-04 10:00:01', null)
    ledger.run('c-active', null, 'admin_adjustment', 'adj-1', 1, '2026-12-05T10:00:00.000Z', '2026-12-05 10:00:01', 'gone-profile')
    ledger.run('c-done', 'p2', 'ludo_win', 'ludo-2', 1, '2025-06-01T10:00:00.000Z', '2025-06-01 10:00:01', null)
    db.prepare(`INSERT INTO campaign_profile_totals (campaign_id, profile_id, units_total) VALUES ('c-active', 'p1', 8), ('c-active', 'p2', 3), ('c-done', 'p2', 1)`).run()
    db.prepare(`INSERT INTO campaign_reward_tiers (tier_id, campaign_id, threshold_units) VALUES ('t1', 'c-active', 10)`).run()
    db.prepare(`INSERT INTO campaign_tier_rewards (tier_reward_id, tier_id, reward_type, reward_payload_json) VALUES ('tr1', 't1', 'yellow_coins', '{"amount":100}')`).run()
    db.prepare(`INSERT INTO campaign_reward_claims (campaign_id, profile_id, tier_reward_id, granted_reward_ref) VALUES ('c-active', 'p1', 'tr1', 'ref-1')`).run()
    db.prepare(`INSERT INTO campaign_reward_notifications (notification_id, campaign_id, profile_id, status, payload_json) VALUES ('n1', 'c-active', 'p1', 'pending', '{"x":1}')`).run()
    db.prepare(`INSERT INTO campaign_events (event_id, campaign_id, event_type, payload_json) VALUES ('e1', 'c-active', 'created', '{}')`).run()
    db.prepare(`INSERT INTO campaign_manual_adjustments (adjustment_id, campaign_id, profile_id, units_delta, reason) VALUES ('adj-1', 'c-active', 'p1', 5, 'ръчно')`).run()
    db.prepare(`INSERT INTO campaign_package_earn_rules (campaign_id, package_key, units_per_purchase) VALUES ('c-active', 'coins-1', 3)`).run()
    db.prepare(`INSERT INTO campaign_archive_summary (campaign_id, ended_reason, participants_count, total_units, units_from_belot, units_from_ludo, units_from_purchases, units_from_admin_adjustments, rewards_granted_count, units_from_svara) VALUES ('c-done', 'expired', 1, 1, 0, 1, 0, 0, 0, 0)`).run()
    db.prepare(`INSERT INTO campaign_archive_top10 (campaign_id, rank, profile_id, display_name_at_archive, units_total, rank_title_at_archive) VALUES ('c-done', 1, 'p2', 'p2', 1, 'Ранг 1')`).run()
    const cursors = ['belot_win', 'belot_win_legacy', 'ludo_win', 'svara_win', 'package_purchase_coin', 'package_purchase_bundle', 'package_purchase_vip']
    cursors.forEach((type, index) => db.prepare('INSERT OR REPLACE INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES (?, ?, ?, ?)').run(type, `2026-12-0${index + 1} 10:00:00`, `src-${index}`, `p${(index % 3) + 1}`))

    type TableDump = { columns: string[]; rows: string[] }
    const dumpAll = (connection: DatabaseSync): Map<string, TableDump> => {
      const dumps = new Map<string, TableDump>()
      const tables = (connection.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name)
      for (const table of tables) {
        const columns = (connection.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all() as Array<{ name: string }>).map((row) => row.name)
        const rows = (connection.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>).map((row) => JSON.stringify(columns.map((column) => [column, row[column] ?? null])))
        dumps.set(table, { columns, rows })
      }
      return dumps
    }
    const objectsOf = (connection: DatabaseSync): string[] => (connection.prepare("SELECT type || ':' || name || ':' || tbl_name AS id FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id)
    const infoOf = (connection: DatabaseSync, table: string): unknown[] => connection.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all().map((row) => ({ ...row }))
    const before = dumpAll(db)
    const objectsBefore = objectsOf(db)
    const rebuilt = ['campaign_earn_rules', 'campaign_unit_ledger', 'campaign_credit_reconciliation_state']
    const infoBefore = rebuilt.map((table) => infoOf(db, table))
    ok(before.get('campaign_unit_ledger')!.rows.length >= 6 && before.get('campaign_credit_reconciliation_state')!.rows.length === 7, 'the seeded data is in place')
    db.close()

    // ── Трите миграции през същия runner ──
    for (const name of newOnes) cpSync(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
    await ensureServerDatabaseReady({ serverRootOverride: root })
    const after = new DatabaseSync(first.databaseFilePath, { enableForeignKeyConstraints: true })
    try {
      after.exec('PRAGMA foreign_keys = ON;')
      const dumpAfter = dumpAll(after)
      // 1) всяка таблица: нито един ред не е изгубен/променен (по старите колони); новите колони са само в трите очаквани таблици
      const added: Record<string, string[]> = {}
      for (const [table, beforeDump] of before) {
        const afterDump = dumpAfter.get(table)
        ok(afterDump !== undefined, `table ${table} still exists`)
        const extra = afterDump!.columns.filter((column) => !beforeDump.columns.includes(column))
        if (extra.length > 0) added[table] = extra
        ok(beforeDump.columns.every((column) => afterDump!.columns.includes(column)), `no column of ${table} was lost`)
        const projected = (after.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>).map((row) => JSON.stringify(beforeDump.columns.map((column) => [column, row[column] ?? null])))
        if (table === 'server_migrations') {
          eq(projected.filter((row) => !newOnes.some((name) => row.includes(name))).sort(), [...beforeDump.rows].sort(), 'server_migrations: the old rows are intact, only the three new ones were added')
          eq(projected.length, beforeDump.rows.length + 3, 'exactly three migrations recorded')
        } else {
          eq([...projected].sort(), [...beforeDump.rows].sort(), `table ${table}: every row is byte-identical`)
        }
      }
      eq(added, {
        profile_progress: ['domino_completed_games_count', 'domino_won_games_count'],
        campaigns: ['default_rule_domino'],
        campaign_archive_summary: ['units_from_domino'],
      }, 'the only new columns are the three documented ones')
      // 2) същите обекти (таблици, индекси, тригери) и същите колони на пренаписаните таблици
      eq(objectsOf(after), objectsBefore, 'the same tables, indexes and triggers exist (the rebuilt tables got their indexes back)')
      eq(rebuilt.map((table) => infoOf(after, table)), infoBefore, 'the rebuilt tables have identical columns (type, NOT NULL, default, key)')
      eq((after.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map((row) => row.integrity_check), ['ok'], 'integrity check')
      eq(after.prepare('PRAGMA foreign_key_check').all().length, 0, 'no foreign key violation')
      // 3) новите стойности: допустими; непознатите — още отказани
      after.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES ('c-active', 'domino', 5000, 1, 'winner_only')`).run()
      after.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-active', 'p1', 'domino_win', 'dm-x', 1, '2026-12-06T10:00:00.000Z')`).run()
      after.prepare(`INSERT INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES ('domino_win', '1', 'm', 'p1')`).run()
      for (const type of cursors) after.prepare('INSERT OR REPLACE INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES (?, ?, ?, ?)').run(type, 'again', 'again', 'again')
      assert.throws(() => after.prepare(`INSERT INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES ('chess_win', '', '', '')`).run(), /CHECK/i)
      assert.throws(() => after.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-active', 'p1', 'chess_win', 'x', 1, '2026-12-06T10:00:00.000Z')`).run(), /CHECK/i)
      assert.throws(() => after.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES ('c-active', 'chess', 5000, 1)`).run(), /CHECK/i)
      assertions += 3
      after.prepare("DELETE FROM campaign_credit_reconciliation_state WHERE source_type = 'domino_win'").run()
      after.prepare("DELETE FROM campaign_earn_rules WHERE game_kind = 'domino'").run()
      after.prepare("DELETE FROM campaign_unit_ledger WHERE source_type = 'domino_win'").run()
      // 4) досегашните кампании: Домино е изключено; нови колони = 0
      eq(after.prepare('SELECT campaign_id, default_rule_domino FROM campaigns ORDER BY campaign_id').all().map((row) => ({ ...row })), [{ campaign_id: 'c-active', default_rule_domino: 0 }, { campaign_id: 'c-done', default_rule_domino: 0 }], 'existing campaigns have Domino switched off')
      eq(after.prepare('SELECT profile_id, domino_completed_games_count AS c, domino_won_games_count AS w FROM profile_progress ORDER BY profile_id').all().map((row) => ({ ...row })), [{ profile_id: 'p1', c: 0, w: 0 }, { profile_id: 'p2', c: 0, w: 0 }, { profile_id: 'p3', c: 0, w: 0 }], 'existing profiles start Domino counters at 0')
      eq({ ...after.prepare("SELECT units_from_domino AS d FROM campaign_archive_summary WHERE campaign_id = 'c-done'").get() }, { d: 0 }, 'the existing archive has 0 Domino units')
    } finally { after.close() }

    // ── Функционално: кампаниите на останалите игри начисляват като преди; Домино (изключено правило) — не ──
    const credit = await createCampaignCreditStore(first.databaseFilePath)
    try {
      const at = new Date('2026-12-10T10:00:00.000Z')
      const results = {
        belot: credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'belot_win', sourceId: 'room-9:v1', eventAt: at, stakeAmount: 1000, didWin: true, tableKind: 'private' }),
        ludo: credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'ludo_win', sourceId: 'ludo-9', eventAt: at, stakeAmount: 5000, didWin: true, tableKind: 'private' }),
        svaraLoser: credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'svara_win', sourceId: 'svara-9', eventAt: at, stakeAmount: 5000, didWin: false, tableKind: 'private' }),
        belotLoser: credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'belot_win', sourceId: 'room-10:v1', eventAt: at, stakeAmount: 1000, didWin: false, tableKind: 'private' }),
      }
      ok(results.belot.ok && results.ludo.ok && results.svaraLoser.ok, `credits succeed: ${JSON.stringify(results)}`)
      ok(!results.belotLoser.ok && results.belotLoser.reason === 'not_winner', 'a Belot loser still earns nothing under „only on win“')
      const unitsFor = (type: 'belot_win' | 'ludo_win' | 'svara_win', id: string, atIso: string | null): number | undefined => credit.getMatchCreditSnapshot('p3', type, id, atIso)?.unitsAmount
      eq([unitsFor('belot_win', 'room-9', at.toISOString()), unitsFor('ludo_win', 'ludo-9', null), unitsFor('svara_win', 'svara-9', null)], [5, 2, 3], 'Belot individual rule 5, Ludo default rule 2, Svara individual all-participants rule 3 (a loser) — as before')
      const domino = credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'domino_win', sourceId: 'dm-9', eventAt: at, stakeAmount: 5000, didWin: true, tableKind: 'private' })
      ok(domino.ok === true || domino.ok === false, 'the Domino call never throws')
      eq(credit.getMatchCreditSnapshot('p3', 'domino_win', 'dm-9', null), null, 'Domino earns nothing in an old campaign (no Domino rule, default rule switched off)')
    } finally { credit.close() }
    // Повторно изпълнение на runner-а: нищо.
    const countMigrations = (): number => { const c = new DatabaseSync(first.databaseFilePath); try { return Number((c.prepare('SELECT COUNT(*) AS n FROM server_migrations').get() as { n: number }).n) } finally { c.close() } }
    const recordedBefore = countMigrations()
    await ensureServerDatabaseReady({ serverRootOverride: root })
    eq(countMigrations(), recordedBefore, 'a second run applies nothing')
  } finally { try { if (db.isOpen) db.close() } catch { /* затворена */ } }
})

// ── [2] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[2] мисии и кампании: „изигран мач“ и „победа“ при победител с бот — всички комбинации (правило „Само при победа“ / „Всички участници“ × победител човек / бот)', async () => {
  // Единственото общо правило на решението за победа.
  eq([isDominoCampaignWin('c', 'c', false), isDominoCampaignWin('c', 'c', true), isDominoCampaignWin('a', 'c', false), isDominoCampaignWin('a', 'c', true)], [true, false, false, false], 'only a human winner wins')
  const cases: Array<{ mode: 'winner_only' | 'all_participants'; bot: boolean; campaignUnits: Array<[string, number]> }> = [
    { mode: 'winner_only', bot: false, campaignUnits: [['c', 2]] },
    { mode: 'winner_only', bot: true, campaignUnits: [] },
    { mode: 'all_participants', bot: false, campaignUnits: [['a', 2], ['b', 2], ['c', 2], ['d', 2]] },
    { mode: 'all_participants', bot: true, campaignUnits: [['a', 2], ['b', 2], ['c', 2], ['d', 2]] },
  ]
  for (const entry of cases) {
    const env = await makeEnv()
    try {
      for (const id of FOUR) profile(env, id)
      createCampaign(env, { defaultRule: entry.mode === 'winner_only' ? winnerOnly : allParticipants })
      const { handler, errors } = realHandler(env)
      const label = `${entry.mode} / winner ${entry.bot ? 'bot-controlled' : 'human'}`
      eq(handler.handle(finishedEvent('mx-1', FOUR, 'c', entry.bot)), 'done', label)
      // Мисии и прогрес: „изигран мач“ — за всички (и за победителя с бот); „победа“ — само за човешкия победител.
      eq(FOUR.map((id) => missionCount(env, id, 'm-play-9b2')), [1, 1, 1, 1], `${label}: the played-match mission counts for everyone, incl. the bot-controlled winner`)
      eq(FOUR.map((id) => missionCount(env, id, 'm-win-9b2')), entry.bot ? [0, 0, 0, 0] : [0, 0, 1, 0], `${label}: the win mission only for a human winner`)
      eq(FOUR.map((id) => dominoCounters(env, id)), FOUR.map((id): [number, number, number, number] => [1, !entry.bot && id === 'c' ? 1 : 0, 1, !entry.bot && id === 'c' ? 1 : 0]), `${label}: +1 played match for all; +1 win only for a human winner`)
      // Кампании: „Само при победа“ — само човешки победител; „Всички участници“ (кампания за изигран мач) — всички, и победителят с бот.
      eq(unitsOf(env, 'mx-1'), entry.campaignUnits, `${label}: campaign units`)
      // Повторна обработка на същото събитие и на мача от таблиците — нищо ново (и в двата пътя еднакви факти).
      for (let i = 0; i < 2; i += 1) handler.handle(finishedEvent('mx-1', FOUR, 'c', entry.bot))
      eq(unitsOf(env, 'mx-1'), entry.campaignUnits, `${label}: a repeat adds nothing`)
      eq(FOUR.map((id) => missionCount(env, id, 'm-play-9b2')), [1, 1, 1, 1], `${label}: missions are not accrued twice`)
      eq(errors, [], `${label}: no errors`)
    } finally { env.close() }
  }
})

// ── [3] ──────────────────────────────────────────────────────────────────────────────────────────────

/** Мачовете на сценария за повторната обработка (всички преди създаването на кампанията — „задна дата“). */
function seedBackdatedMatches(env: Env): void {
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) profile(env, id)
  const base = T0 + 600_000
  insertDominoMatch(env, { id: 'h1', players: FOUR, winner: 'a', bot: false, fee: 5000, finishedAt: base + 1_000 })
  insertDominoMatch(env, { id: 'b1', players: FOUR, winner: 'b', bot: true, fee: 5000, finishedAt: base + 2_000 })
  insertDominoMatch(env, { id: 'two', players: ['e', 'f'], winner: 'f', bot: false, fee: 5000, finishedAt: base + 3_000 })
  insertDominoMatch(env, { id: 'free', players: FOUR, winner: 'a', bot: false, fee: 0, finishedAt: base + 4_000 })
  insertDominoMatch(env, { id: 'cancelled', players: FOUR, winner: 'a', bot: false, fee: 5000, finishedAt: base + 5_000, status: 'cancelled' })
  insertDominoMatch(env, { id: 'running', players: FOUR, winner: 'a', bot: false, fee: 5000, finishedAt: base + 6_000, status: 'in-progress' })
  insertDominoMatch(env, { id: 'old', players: FOUR, winner: 'a', bot: false, fee: 5000, finishedAt: T0 - 10 * DAY })
  insertDominoMatch(env, { id: 'pre', players: FOUR, winner: 'c', bot: false, fee: 5000, finishedAt: base + 7_000 })
}
const MATCH_IDS = ['h1', 'b1', 'two', 'free', 'cancelled', 'running', 'old', 'pre']

for (const mode of ['winner_only', 'all_participants'] as const) {
  await check(`[3] повторна обработка (${mode}): кампания със задна дата начислява приключилите мачове; бот-победител; безплатен/анулиран/текущ/стар — нищо; идемпотентност; съвпадение с outbox; курсор; нов процес`, async () => {
    const env = await makeEnv()
    try {
      seedBackdatedMatches(env)
      // Мачът „pre“ е начислен още през outbox пътя — ПРЕДИ кампанията да съществува?  Не: кампанията се създава след мачовете; „pre“ се начислява веднага след създаването (пътят на outbox) и после се сверява.
      createCampaign(env, { defaultRule: mode === 'winner_only' ? winnerOnly : allParticipants })
      const viaOutbox = recordDominoMatchForCampaign({ campaignCreditStore: env.credit, matchId: 'pre', entryFee: 5000, finishedAtMs: T0 + 600_000 + 7_000, winnerProfileId: 'c', winnerControlledByBot: false, participants: FOUR })
      ok(viaOutbox, 'the outbox path credits "pre"')
      const preUnits = unitsOf(env, 'pre')
      const everyoneOrWinner = (winner: string, players: string[]): Array<[string, number]> => (mode === 'winner_only' ? [[winner, 2]] : players.map((id): [string, number] => [id, 2]).sort((x, y) => x[0].localeCompare(y[0])))
      eq(preUnits, everyoneOrWinner('c', FOUR), 'the outbox path: winner only / everyone')
      eq(MATCH_IDS.filter((id) => id !== 'pre').flatMap((id) => unitsOf(env, id)), [], 'nothing else is credited yet — the matches finished before the campaign existed')

      // Първият проход (без състояние): довършва пропуснатото.
      const first = await reconcileMissingDominoCampaignCredits(env.path, env.credit, { limit: 100 })
      eq([first.failed, first.skippedInvalid], [0, 0], 'no failures')
      ok(first.scanned >= 8, `scanned the candidate rows (${first.scanned})`)
      eq(unitsOf(env, 'h1'), everyoneOrWinner('a', FOUR), 'h1: human winner — winner only / everyone')
      // Победител, управляван от бот: „Само при победа“ — никой; „Всички участници“ — всички (и победителят като изигран мач).
      eq(unitsOf(env, 'b1'), mode === 'winner_only' ? [] : everyoneOrWinner('b', FOUR), 'b1: bot-controlled winner')
      eq(unitsOf(env, 'two'), everyoneOrWinner('f', ['e', 'f']), 'two: a two-player match')
      for (const id of ['free', 'cancelled', 'running', 'old']) eq(unitsOf(env, id), [], `${id}: not credited (free / cancelled / running / outside the period)`)
      eq(unitsOf(env, 'pre'), preUnits, 'the match already credited through the outbox is not credited twice')
      const afterFirst = dominoLedgerRows(env)
      // Идемпотентност: втори и трети проход — нищо ново.
      for (let i = 0; i < 2; i += 1) {
        const again = await reconcileMissingDominoCampaignCredits(env.path, env.credit, { limit: 100 })
        eq([again.failed, dominoLedgerRows(env)], [0, afterFirst], 'a repeat pass changes nothing')
      }
      // Пътят на outbox върху вече начисления мач — нищо ново.
      recordDominoMatchForCampaign({ campaignCreditStore: env.credit, matchId: 'h1', entryFee: 5000, finishedAtMs: T0 + 600_000 + 1_000, winnerProfileId: 'a', winnerControlledByBot: false, participants: FOUR })
      eq(dominoLedgerRows(env), afterFirst, 'the outbox path after the pass changes nothing')

      // Курсор (durable): малки страници; завършва; състоянието е записано; повторният проход не пише.
      const cursorEnv = await makeEnv()
      try {
        seedBackdatedMatches(cursorEnv)
        createCampaign(cursorEnv, { defaultRule: mode === 'winner_only' ? winnerOnly : allParticipants })
        let guard = 0
        for (; guard < 30; guard += 1) {
          const step = await reconcileMissingDominoCampaignCredits(cursorEnv.path, cursorEnv.credit, { limit: 3, useDurableCursor: true, pageSize: 2, maxExaminedRows: 4 })
          eq(step.failed, 0)
          const done = MATCH_IDS.every((id) => JSON.stringify(unitsOf(cursorEnv, id)) === JSON.stringify(unitsOf(env, id)))
          if (done) break
        }
        ok(guard < 30, `the cursor reaches the end in small pages (${guard} steps)`)
        const cursor = one<{ cursor_event_at: string; cursor_source_id: string }>(cursorEnv.raw, "SELECT cursor_event_at, cursor_source_id FROM campaign_credit_reconciliation_state WHERE source_type = 'domino_win'")
        ok(cursor !== undefined && /^\d+$/.test(cursor.cursor_event_at) && cursor.cursor_source_id !== '', `the durable cursor is stored (${JSON.stringify(cursor)})`)
        for (const id of MATCH_IDS) eq(unitsOf(cursorEnv, id), unitsOf(env, id), `${id}: the paged pass gives the same result as the full pass`)
      } finally { cursorEnv.close() }

      // Нов процес: нови хранилища върху същата база — същият резултат, без дубли.
      const freshCredit = await createCampaignCreditStore(env.path)
      try {
        const restarted = await reconcileMissingDominoCampaignCredits(env.path, freshCredit, { limit: 100 })
        eq([restarted.failed, dominoLedgerRows(env)], [0, afterFirst], 'a new process finds nothing missing')
      } finally { freshCredit.close() }
    } finally { env.close() }
  })
}

await check('[3] повторна обработка: недоставен/неуспешен outbox — пропуснато начисление се довършва, без да се разчита на outbox; изтрит профил; без таблици на Домино', async () => {
  const env = await makeEnv()
  try {
    for (const id of ['a', 'b']) profile(env, id)
    createCampaign(env, { defaultRule: winnerOnly })
    // Мач с анонимизиран участник (изтрит профил): не спира останалите; няма начисление за него.
    insertDominoMatch(env, { id: 'del', players: ['a', 'deleted-0123456789abcdef0123456789abcdef'], winner: 'a', bot: false, fee: 5000, finishedAt: T0 + 700_000 })
    insertDominoMatch(env, { id: 'ok1', players: ['a', 'b'], winner: 'b', bot: false, fee: 5000, finishedAt: T0 + 701_000 })
    const result = await reconcileMissingDominoCampaignCredits(env.path, env.credit, { limit: 100 })
    eq(result.failed, 0)
    eq(unitsOf(env, 'del'), [['a', 2]], 'the other participant is credited; the deleted profile earns nothing and blocks nothing')
    eq(unitsOf(env, 'ok1'), [['b', 2]])
    // Стара база без таблиците на Домино: нищо за обработване, без грешка.
    const plain = join(workDir, 'no-domino.sqlite')
    const copy = new DatabaseSync(env.path)
    copy.exec(`VACUUM INTO '${plain.replace(/'/g, "''")}'`)
    copy.close()
    const stripped = new DatabaseSync(plain)
    stripped.exec('PRAGMA foreign_keys = OFF; DROP TABLE IF EXISTS domino_outbox; DROP TABLE IF EXISTS domino_match_economy_ledger; DROP TABLE IF EXISTS domino_match_financial_terms; DROP TABLE IF EXISTS domino_match_results; DROP TABLE IF EXISTS domino_match_players; DROP TABLE IF EXISTS domino_match_tables; DROP TABLE IF EXISTS domino_match_snapshots;')
    stripped.close()
    const noDomino = await reconcileMissingDominoCampaignCredits(plain, env.credit, { limit: 100, useDurableCursor: true })
    eq({ ...noDomino }, { scanned: 0, credited: 0, skippedInvalid: 0, failed: 0, cursorWrapped: false }, 'without the Domino tables there is nothing to do')
  } finally { env.close() }
})

// ── [4] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[4] задачата (job): Домино е в тика, в здравето и в бройките; прозорецът по дни → милисекунди; верифициран проход; пропуснатото се довършва', async () => {
  // Прозорецът (дни → ms).
  eq(reconciliationEventWindowMsClause('s.x', undefined), { sql: '', params: [] }, 'no window → no filter')
  const bounded = reconciliationEventWindowMsClause('s.x', { fromInclusive: '2026-12-01', toExclusive: '2026-12-03' })
  eq(bounded.params, [Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 3)], 'UTC days become milliseconds')
  const open = reconciliationEventWindowMsClause('s.x', { fromInclusive: '', toExclusive: '99999' })
  eq(open.params, [0, Number.MAX_SAFE_INTEGER], 'unbounded ends stay unbounded')
  eq(reconciliationEventWindowMsClause('s.x', { fromInclusive: 'не-дата', toExclusive: '2026-12-03' }).params, [], 'an unparseable bound removes the filter (fail-open)')

  const env = await makeEnv()
  try {
    seedBackdatedMatches(env)
    createCampaign(env, { defaultRule: winnerOnly })
    const job = createCampaignCreditReconciliationJob({
      databaseFilePath: env.path,
      campaignCreditStore: env.credit,
      limit: 100,
      hasCreditCandidateCampaign: () => env.credit.hasCreditCandidateCampaign(),
      getCreditCandidateWindows: () => env.credit.listCreditCandidateWindows(),
      getCreditScanHints: () => env.credit.getCreditScanHints(),
      getCreditConfigFingerprint: () => env.credit.getCreditConfigFingerprint(),
    })
    await job.tickNow()
    const health = job.getHealth()
    eq(health.lastError, null, 'the tick succeeded')
    ok(health.lastDominoResult !== null && health.lastDominoResult.scanned > 0 && health.lastDominoResult.failed === 0, `the health shows the Domino result: ${JSON.stringify(health.lastDominoResult)}`)
    ok(health.lastTickRowsBySource !== null && health.lastTickRowsBySource.domino > 0 && health.lastTickExaminedBySource!.domino > 0, `the per-source counters include Domino: ${JSON.stringify(health.lastTickRowsBySource)}`)
    ok(health.lastTickEventWindow !== null, 'the campaign window was applied')
    eq(unitsOf(env, 'h1'), [['a', 2]], 'the tick credited a backdated winner')
    eq(unitsOf(env, 'old'), [], 'a match outside the scan window is not credited')
    // Пропуснато начисление: изтрит ред от ledger-а → следващият tick (нов проход при смяна на отпечатъка/в нов процес) го довършва.
    env.raw.prepare("DELETE FROM campaign_unit_ledger WHERE source_type = 'domino_win' AND source_id = 'two'").run()
    env.raw.prepare("DELETE FROM campaign_profile_totals WHERE profile_id IN ('e', 'f')").run()
    const second = createCampaignCreditReconciliationJob({
      databaseFilePath: env.path, campaignCreditStore: env.credit, limit: 100,
      hasCreditCandidateCampaign: () => env.credit.hasCreditCandidateCampaign(), getCreditCandidateWindows: () => env.credit.listCreditCandidateWindows(),
      getCreditScanHints: () => env.credit.getCreditScanHints(), getCreditConfigFingerprint: () => env.credit.getCreditConfigFingerprint(),
    })
    await second.tickNow()
    eq(unitsOf(env, 'two'), [['f', 2]], 'a missed credit is completed by the periodic pass (a new process always starts a pass)')
    eq(second.getHealth().lastError, null)
    // Без кандидат-кампания задачата пропуска сканирането (както за останалите игри).
    const idleEnv = await makeEnv()
    try {
      seedBackdatedMatches(idleEnv)
      const idle = createCampaignCreditReconciliationJob({ databaseFilePath: idleEnv.path, campaignCreditStore: idleEnv.credit, hasCreditCandidateCampaign: () => idleEnv.credit.hasCreditCandidateCampaign() })
      await idle.tickNow()
      eq([idle.getHealth().lastSkipReason, idle.getHealth().lastDominoResult, dominoLedgerRows(idleEnv)], ['no_credit_candidate_campaign', null, 0], 'no candidate campaign → the scan is skipped')
    } finally { idleEnv.close() }
  } finally { env.close() }
})

// ── [5] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[5] готовността за архивиране: от реалните мачове (не от outbox); бот-победителят като „изигран мач“; приключване и архив', async () => {
  const modes: Array<{ mode: 'winner_only' | 'all_participants'; pending: number }> = [
    // winner_only: дължими са само човешките победители — h1 (a), two (f), pre (c); b1 (бот-победител) — не.
    { mode: 'winner_only', pending: 3 },
    // all_participants: всички участници на платените приключили мачове в периода: h1 4 + b1 4 + two 2 + pre 4.
    { mode: 'all_participants', pending: 14 },
  ]
  for (const entry of modes) {
    const env = await makeEnv()
    try {
      seedBackdatedMatches(env)
      const campaignId = createCampaign(env, { defaultRule: entry.mode === 'winner_only' ? winnerOnly : allParticipants })
      env.raw.prepare('UPDATE campaigns SET ends_at = ? WHERE campaign_id = ?').run(iso(T0 + DAY), campaignId)
      const finished = env.campaigns.finishCampaign(campaignId, new Date(), { type: 'admin', profileId: 'admin-9b2' })
      assert(finished.ok, `finish: ${JSON.stringify(finished)}`)
      const blocked = env.archive.getArchivalReadiness(campaignId)
      ok(blocked.ok && blocked.readiness.pendingDominoWin === entry.pending, `${entry.mode}: pending ${entry.pending}, got ${JSON.stringify(blocked.ok ? blocked.readiness : blocked)}`)
      ok(blocked.ok && !blocked.ready, 'not ready to archive while credits are missing')
      eq(env.archive.archiveCampaign(campaignId, { type: 'admin', profileId: 'admin-9b2' }, null).ok, false, 'archiving is refused')
      // Довършва се от периодичната обработка (кампанията е приключила, но още неархивирана → кандидат).
      const pass = await reconcileMissingDominoCampaignCredits(env.path, env.credit, { limit: 100 })
      eq(pass.failed, 0)
      const clear = env.archive.getArchivalReadiness(campaignId)
      ok(clear.ok && clear.readiness.pendingDominoWin === 0 && clear.ready, `${entry.mode}: nothing pending after the pass: ${JSON.stringify(clear.ok ? clear.readiness : clear)}`)
      const archived = env.archive.archiveCampaign(campaignId, { type: 'admin', profileId: 'admin-9b2' }, null)
      ok(archived.ok, `archive: ${JSON.stringify(archived)}`)
      if (archived.ok) {
        const expectedUnits = entry.mode === 'winner_only' ? 3 * 2 : 14 * 2
        eq([archived.detail.summary.unitsFromDomino, archived.detail.summary.totalUnits], [expectedUnits, expectedUnits], `${entry.mode}: the Domino units are in the summary and the total`)
      }
    } finally { env.close() }
  }
})

// ── [6] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[6] прозорецът „Победа!“ (сървър): протоколът приема „domino“; справката по профил и мач (победа, загуба, победител с бот); чужд профил/мач/вид → нищо', async () => {
  // Протокол.
  const parsed = parseClientMessage(JSON.stringify({ type: 'request_campaign_match_credit', gameKind: 'domino', roomId: 'dm-1' }))
  eq(parsed, { type: 'request_campaign_match_credit', gameKind: 'domino', roomId: 'dm-1', matchEndedAt: undefined }, 'the Domino game kind is accepted (no matchEndedAt, like Ludo/Svara)')
  eq(parseClientMessage(JSON.stringify({ type: 'request_campaign_match_credit', gameKind: 'chess', roomId: 'dm-1' })), null, 'an unknown game kind is rejected')
  eq(parseClientMessage(JSON.stringify({ type: 'request_campaign_match_credit', gameKind: 'domino' })), null, 'a missing match id is rejected')
  eq(parseClientMessage(JSON.stringify({ type: 'request_campaign_match_credit', gameKind: 'domino', roomId: 'dm-1', matchEndedAt: 'x' })), null, 'a malformed timestamp is rejected')
  // Съпоставянето „вид игра на съобщението → вид начисление“ (единственото място; index.ts само го вика).
  eq((['belot', 'ludo', 'svara', 'domino'] as const).map((kind) => campaignGameSourceTypeOfGameKind(kind)), ['belot_win', 'ludo_win', 'svara_win', 'domino_win'], 'game kind → ledger kind')
  // Справка: „Само при победа“ + „Всички участници“.
  for (const mode of ['winner_only', 'all_participants'] as const) {
    const env = await makeEnv()
    try {
      for (const id of FOUR) profile(env, id)
      createCampaign(env, { defaultRule: mode === 'winner_only' ? winnerOnly : allParticipants })
      const { handler } = realHandler(env)
      handler.handle(finishedEvent('w-human', FOUR, 'a', false))
      handler.handle(finishedEvent('w-bot', FOUR, 'a', true))
      const lookup = (profileId: string, matchId: string) => env.credit.getMatchCreditSnapshot(profileId, 'domino_win', matchId, null)
      const winner = lookup('a', 'w-human')
      ok(winner !== null && winner.unitsAmount === 2 && winner.unitNamePlural === 'тикви' && winner.unitNameSingular === 'тиква', `${mode}: the winner sees the units`)
      eq(lookup('b', 'w-human')?.unitsAmount ?? null, mode === 'winner_only' ? null : 2, `${mode}: a loser sees units only under „all participants“ (the window shows them for a loss too)`)
      eq(lookup('a', 'w-bot')?.unitsAmount ?? null, mode === 'winner_only' ? null : 2, `${mode}: a bot-controlled winner sees units only as a played match`)
      eq(lookup('a', 'no-such-match'), null, 'an unknown match → nothing')
      eq(lookup('zz', 'w-human'), null, 'a stranger → nothing')
      // Видът е част от ключа: същият идентификатор като друг вид не намира реда.
      eq([env.credit.getMatchCreditSnapshot('a', 'ludo_win', 'w-human', null), env.credit.getMatchCreditSnapshot('a', 'svara_win', 'w-human', null)], [null, null], 'ludo/svara never see a domino_win row')
      // Справката е само за четене.
      const rows = dominoLedgerRows(env)
      lookup('a', 'w-human'); lookup('b', 'w-human')
      eq(dominoLedgerRows(env), rows, 'the lookup writes nothing')
    } finally { env.close() }
  }
})

// ── [7] ──────────────────────────────────────────────────────────────────────────────────────────────

await check('[7] статично: документация и свързване; обработчикът на Домино не назовава други игри; точно един източник на решението „победа“', () => {
  const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8')
  const docs = read('docs/domino-architecture.md')
  ok(/## 54\. Етап 9Б/.test(docs) && /20261226_004_campaigns_domino_reconciliation_cursor/.test(docs) && /reconcileMissingDominoCampaignCredits/.test(docs) && /check:domino-campaigns-stage9b2/.test(docs), 'section 54 documents the reconciliation, the migration and the check')
  ok(/54\.8/.test(docs), 'section 54.8 (the addition) exists')
  const hooks = read('server/src/campaigns/campaignGameHooks.ts')
  ok(/reconcileMissingDominoCampaignCredits\(\s*\n\s*deps\.databaseFilePath/.test(hooks), 'the periodic job calls the Domino reconciliation')
  ok((hooks.match(/isDominoCampaignWin\(/g) ?? []).length >= 2, 'the immediate credit and the periodic pass use the same decision')
  ok(!/winnerControlledByBot && profileId === deps\.winnerProfileId/.test(hooks), 'the bot-controlled winner is no longer filtered out of the campaign participants')
  const archive = read('server/src/campaigns/campaignArchiveStore.ts')
  ok(/isDominoCampaignWin\(row\.profile_id/.test(archive) && !/delivered_at_ms IS NULL/.test(archive), 'the archive readiness uses the same decision and scans the real matches (not the outbox)')
  const completion = read('server/src/games/domino/integration/dominoCompletion.ts')
  ok(!/(Belot|Svara|Ludo|belot|svara|ludo)/.test(completion.replace(/\/\/[^\n]*/g, '')), 'the Domino handler names no other game')
  const index = read('server/src/index.ts')
  ok(/reconcileMissingDominoCampaignCredits|createCampaignCreditReconciliationJob/.test(index), 'index.ts runs the shared reconciliation job (Domino is part of its tick)')
})

console.log(`\nDomino campaigns Stage 9B-2 (check:domino-campaigns-stage9b2): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)

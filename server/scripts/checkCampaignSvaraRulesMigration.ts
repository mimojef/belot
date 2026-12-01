/**
 * checkCampaignSvaraRulesMigration.ts — миграция
 * 20261201_001_campaigns_svara_default_rule_table_kinds.sql върху база СЪС
 * съществуващи кампании, правила, начисления, награди, архиви и курсори
 * (не само празна база). Реалният runner (ensureServerDatabaseReady), реалният
 * набор миграции, изолирана временна директория.
 *
 *   [M1] всички миграции без новата → данни, характерни за production
 *   [M2] новата миграция се прилага; повторен старт — нищо ново (идемпотентно)
 *   [M3] всички съществуващи редове са запазени точно (кампании, правила,
 *        начисления, общи суми, прагове, получени награди, архиви, курсори,
 *        Белот журнал)
 *   [M4] досегашните кампании: общото правило изключено, без филтър по вид
 *        маса; архивите: units_from_svara = 0; Белот журнал: table_kind NULL
 *   [M5] CHECK: 'svara' / 'svara_win' се приемат; невалидни стойности — не
 *   [M6] FOREIGN KEY след пресъздаването — работят; foreign_key_check и
 *        integrity_check — чисти; индексите — налице
 *   [M7] „Свара“: приключилите мачове по finished_at — покриващ индекс (без
 *        четене на snapshot_json)
 *
 *   node server/node_modules/tsx/dist/cli.mjs server/scripts/checkCampaignSvaraRulesMigration.ts
 */
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'

const NEW_MIGRATION = '20261201_001_campaigns_svara_default_rule_table_kinds.sql'
let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
function rejects(fn: () => unknown, message: string): void {
  let threw = false
  try { fn() } catch { threw = true }
  assert(threw, message)
}

console.log('\ncheckCampaignSvaraRulesMigration\n')
const serverRoot = resolve(process.cwd(), process.cwd().endsWith('server') ? '.' : 'server')
const sourceMigrations = join(serverRoot, 'database', 'migrations')
const allMigrations = (await readdir(sourceMigrations, { withFileTypes: true }))
  .filter((e) => e.isFile() && extname(e.name).toLowerCase() === '.sql').map((e) => e.name).sort((a, b) => a.localeCompare(b, 'en'))
assert(allMigrations.includes(NEW_MIGRATION), 'новата миграция липсва')

const root = await mkdtemp(join(tmpdir(), 'belot-campaign-svara-migration-'))
const migrationsDir = join(root, 'database', 'migrations')
await mkdir(migrationsDir, { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
const databaseFile = join(root, 'database', 'data', 'belot-v2.sqlite')
const open = () => { const db = new DatabaseSync(databaseFile, { enableForeignKeyConstraints: true }); db.exec('PRAGMA foreign_keys = ON;'); return db }

/** Таблица → редове (сортирани), само дадените колони — за точно сравнение преди/след. */
function dump(db: DatabaseSync, table: string, columns: string[]): string {
  return JSON.stringify(db.prepare(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY ${columns.join(', ')}`).all())
}
const DUMPS: Array<[string, string[]]> = [
  ['campaigns', ['campaign_id', 'name', 'status', 'starts_at', 'ends_at', 'unit_name_singular', 'unit_name_plural', 'gift_sender_profile_id', 'archived_at', 'deleted_at', 'created_at', 'updated_at']],
  ['campaign_earn_rules', ['campaign_id', 'game_kind', 'stake_amount', 'units_per_win', 'credit_mode']],
  ['campaign_package_earn_rules', ['campaign_id', 'package_key', 'units_per_purchase']],
  ['campaign_reward_tiers', ['tier_id', 'campaign_id', 'threshold_units', 'created_at']],
  ['campaign_tier_rewards', ['tier_reward_id', 'tier_id', 'reward_type', 'reward_payload_json', 'created_at']],
  ['campaign_unit_ledger', ['campaign_id', 'profile_id', 'source_type', 'source_id', 'units_amount', 'event_at', 'created_at', 'deleted_profile_id_snapshot']],
  ['campaign_profile_totals', ['campaign_id', 'profile_id', 'units_total', 'updated_at']],
  ['campaign_reward_claims', ['campaign_id', 'profile_id', 'tier_reward_id', 'granted_reward_ref', 'claimed_at', 'deleted_profile_id_snapshot']],
  ['campaign_archive_summary', ['campaign_id', 'ended_reason', 'participants_count', 'total_units', 'units_from_belot', 'units_from_ludo', 'units_from_purchases', 'units_from_admin_adjustments', 'rewards_granted_count', 'archived_at']],
  ['campaign_credit_reconciliation_state', ['source_type', 'cursor_event_at', 'cursor_source_id', 'cursor_profile_id', 'updated_at']],
  ['belot_match_completion_ledger', ['match_scope', 'profile_id', 'room_id', 'team', 'did_win', 'stake_amount', 'ended_at', 'is_guest_trial']],
]

const ids = {
  p1: randomUUID(), p2: randomUUID(), pGone: randomUUID(),
  archived: randomUUID(), draft: randomUUID(), tier: randomUUID(), tierReward: randomUUID(),
}
let before = new Map<string, string>()

try {
  await check('[M1] всички миграции без новата + данни като в production', async () => {
    for (const name of allMigrations.filter((n) => n !== NEW_MIGRATION)) await cp(join(sourceMigrations, name), join(migrationsDir, name))
    await ensureServerDatabaseReady({ serverRootOverride: root })
    const db = open()
    try {
      const profile = db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)`)
      profile.run(ids.p1, 'Играч 1', 'играч 1'); profile.run(ids.p2, 'Играч 2', 'играч 2'); profile.run(ids.pGone, 'Изтрит', 'изтрит')
      const campaign = db.prepare(`INSERT INTO campaigns (campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural, archived_at) VALUES (?, ?, ?, ?, ?, 'тиква', 'тикви', ?)`)
      campaign.run(ids.archived, 'Хелоуин 2026', 'finished', '2026-10-20T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-06 10:00:00')
      campaign.run(ids.draft, 'Коледа 2026', 'draft', '2026-12-20T00:00:00.000Z', '2027-01-05T00:00:00.000Z', null)
      const rule = db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES (?, ?, ?, ?, ?)`)
      rule.run(ids.archived, 'belot', 5000, 3, 'winner_only'); rule.run(ids.archived, 'ludo', 10000, 2, 'all_participants'); rule.run(ids.draft, 'belot', 20000, 0, 'winner_only')
      db.prepare(`INSERT INTO campaign_package_earn_rules (campaign_id, package_key, units_per_purchase) VALUES (?, 'coins_small', 4)`).run(ids.archived)
      db.prepare(`INSERT INTO campaign_reward_tiers (tier_id, campaign_id, threshold_units) VALUES (?, ?, 5)`).run(ids.tier, ids.archived)
      db.prepare(`INSERT INTO campaign_tier_rewards (tier_reward_id, tier_id, reward_type, reward_payload_json) VALUES (?, ?, 'yellow_coins', '{"amount":1000}')`).run(ids.tierReward, ids.tier)
      const ledger = db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES (?, ?, ?, ?, ?, ?)`)
      ledger.run(ids.archived, ids.p1, 'belot_win', 'room-1:v1', 3, '2026-10-21T10:00:00.000Z')
      ledger.run(ids.archived, ids.p1, 'ludo_win', 'ludo-match-1', 2, '2026-10-22T10:00:00.000Z')
      ledger.run(ids.archived, ids.p2, 'ludo_win', 'ludo-match-1', 2, '2026-10-22T10:00:00.000Z')
      ledger.run(ids.archived, ids.p2, 'package_purchase', 'purchase-1', 4, '2026-10-23T10:00:00.000Z')
      ledger.run(ids.archived, ids.p1, 'admin_adjustment', 'adj-1', 1, '2026-10-24T10:00:00.000Z')
      ledger.run(ids.archived, ids.pGone, 'belot_win', 'room-2:v1', 0, '2026-10-25T10:00:00.000Z')
      const totals = db.prepare(`INSERT INTO campaign_profile_totals (campaign_id, profile_id, units_total) VALUES (?, ?, ?)`)
      totals.run(ids.archived, ids.p1, 6); totals.run(ids.archived, ids.p2, 6)
      db.prepare(`INSERT INTO campaign_reward_claims (campaign_id, profile_id, tier_reward_id, granted_reward_ref) VALUES (?, ?, ?, 'tx-1')`).run(ids.archived, ids.p1, ids.tierReward)
      db.prepare(`INSERT INTO campaign_archive_summary (campaign_id, ended_reason, participants_count, total_units, units_from_belot, units_from_ludo, units_from_purchases, units_from_admin_adjustments, rewards_granted_count) VALUES (?, 'expired', 2, 12, 3, 4, 4, 1, 1)`).run(ids.archived)
      for (const [source, cursor] of [['belot_win', 'room-1:v1'], ['belot_win_legacy', ''], ['ludo_win', 'ludo-match-1'], ['package_purchase_coin', 'purchase-1']] as const) {
        db.prepare(`INSERT OR REPLACE INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES (?, '2026-10-22T10:00:00.000Z', ?, ?)`).run(source, cursor, ids.p1)
      }
      db.prepare(`INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial) VALUES ('room-1:v1', ?, 'room-1', 'A', 1, 5000, '2026-10-21T10:00:00.000Z', 0)`).run(ids.p1)
      db.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES ('svara-1', 1, 9, 'finished', '{"big":"snapshot"}', '2026-11-28 10:00:00')`).run()
      // Изтрит профил: FK SET NULL + snapshot (както production изтриването).
      db.prepare(`UPDATE campaign_unit_ledger SET deleted_profile_id_snapshot = profile_id WHERE profile_id = ?`).run(ids.pGone)
      db.prepare(`DELETE FROM profiles WHERE profile_id = ?`).run(ids.pGone)
      before = new Map(DUMPS.map(([table, cols]) => [table, dump(db, table, cols)]))
      assert(JSON.parse(before.get('campaign_unit_ledger')!).length === 6, 'начисленията са записани')
    } finally { db.close() }
  })

  await check('[M2] новата миграция се прилага; повторен старт — идемпотентен', async () => {
    await cp(join(sourceMigrations, NEW_MIGRATION), join(migrationsDir, NEW_MIGRATION))
    const first = await ensureServerDatabaseReady({ serverRootOverride: root })
    assert(first.appliedCount === 1, `appliedCount=${first.appliedCount}`)
    const second = await ensureServerDatabaseReady({ serverRootOverride: root })
    assert(second.appliedCount === 0, `повторно: appliedCount=${second.appliedCount}`)
  })

  const db = open()
  try {
    await check('[M3] всички съществуващи редове са запазени точно', () => {
      for (const [table, cols] of DUMPS) assert(dump(db, table, cols) === before.get(table), `${table}: редовете се различават`)
    })

    await check('[M4] досегашните кампании: общото правило изключено, без филтър; архив units_from_svara=0; Белот table_kind NULL', () => {
      const rows = db.prepare(`SELECT default_rule_enabled AS e, default_rule_belot AS b, default_rule_ludo AS l, default_rule_svara AS s, default_rule_units_per_win AS u, default_rule_credit_mode AS m, include_private_tables AS ip, include_random_tables AS ir FROM campaigns`).all() as Array<Record<string, unknown>>
      assert(rows.length === 2, 'две кампании')
      for (const r of rows) {
        assert(r.e === 0 && r.b === 0 && r.l === 0 && r.s === 0 && r.u === 1 && r.m === 'winner_only', `общо правило: ${JSON.stringify(r)}`)
        assert(r.ip === null && r.ir === null, `видове маси: ${JSON.stringify(r)}`)
      }
      assert((db.prepare(`SELECT units_from_svara AS v FROM campaign_archive_summary`).get() as { v: number }).v === 0, 'units_from_svara')
      assert((db.prepare(`SELECT table_kind AS v FROM belot_match_completion_ledger`).get() as { v: unknown }).v === null, 'table_kind')
    })

    await check('[M5] CHECK: Свара и новите полета се приемат; невалидните — не', () => {
      db.exec('SAVEPOINT m5')
      db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES (?, 'svara', 5000, 2)`).run(ids.draft)
      rejects(() => db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES (?, 'poker', 5000, 2)`).run(ids.draft), 'game_kind poker')
      rejects(() => db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES (?, 'ludo', 5000, -1)`).run(ids.draft), 'units < 0')
      db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES (?, ?, 'svara_win', 'svara-1', 1, '2026-11-28T10:00:00.000Z')`).run(ids.archived, ids.p1)
      rejects(() => db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES (?, ?, 'poker_win', 'x', 1, '2026-11-28T10:00:00.000Z')`).run(ids.archived, ids.p1), 'source_type poker_win')
      rejects(() => db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES (?, ?, 'belot_win', 'room-1:v1', 9, '2026-10-21T10:00:00.000Z')`).run(ids.archived, ids.p1), 'двоен ключ в книгата')
      db.prepare(`INSERT INTO campaign_credit_reconciliation_state (source_type) VALUES ('svara_win')`).run()
      rejects(() => db.prepare(`INSERT INTO campaign_credit_reconciliation_state (source_type) VALUES ('poker')`).run(), 'курсор poker')
      db.prepare(`UPDATE campaigns SET default_rule_enabled = 1, default_rule_svara = 1, include_private_tables = 1, include_random_tables = 0 WHERE campaign_id = ?`).run(ids.draft)
      rejects(() => db.prepare(`UPDATE campaigns SET default_rule_units_per_win = 0 WHERE campaign_id = ?`).run(ids.draft), 'общо правило 0 единици')
      rejects(() => db.prepare(`UPDATE campaigns SET default_rule_credit_mode = 'x' WHERE campaign_id = ?`).run(ids.draft), 'credit_mode x')
      rejects(() => db.prepare(`UPDATE campaigns SET include_random_tables = 2 WHERE campaign_id = ?`).run(ids.draft), 'include_random_tables 2')
      db.prepare(`UPDATE belot_match_completion_ledger SET table_kind = 'random'`).run()
      rejects(() => db.prepare(`UPDATE belot_match_completion_ledger SET table_kind = 'tournament'`).run(), 'table_kind tournament')
      db.exec('ROLLBACK TO m5'); db.exec('RELEASE m5')
    })

    await check('[M6] FOREIGN KEY след пресъздаването; foreign_key_check/integrity_check; индекси', () => {
      rejects(() => db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES ('няма', 'svara', 5000, 1)`).run(), 'FK earn_rules → campaigns')
      rejects(() => db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('няма', ?, 'svara_win', 's', 1, 'x')`).run(ids.p1), 'FK ledger → campaigns')
      rejects(() => db.prepare(`DELETE FROM campaigns WHERE campaign_id = ?`).run(ids.archived), 'ON DELETE RESTRICT към кампанията')
      db.exec('SAVEPOINT m6')
      db.prepare(`DELETE FROM campaign_profile_totals WHERE profile_id = ?`).run(ids.p2)
      db.prepare(`DELETE FROM profiles WHERE profile_id = ?`).run(ids.p2)
      const orphaned = db.prepare(`SELECT COUNT(*) AS c FROM campaign_unit_ledger WHERE profile_id IS NULL AND source_id IN ('ludo-match-1', 'purchase-1')`).get() as { c: number }
      assert(orphaned.c === 2, `ON DELETE SET NULL в книгата: ${orphaned.c}`)
      db.exec('ROLLBACK TO m6'); db.exec('RELEASE m6')
      assert((db.prepare('PRAGMA foreign_key_check').all()).length === 0, 'foreign_key_check')
      assert((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check === 'ok', 'integrity_check')
      const indexes = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name))
      for (const name of ['idx_campaign_unit_ledger_profile', 'idx_campaign_unit_ledger_event_at', 'sqlite_autoindex_campaign_unit_ledger_1', 'sqlite_autoindex_campaign_earn_rules_1', 'sqlite_autoindex_campaign_credit_reconciliation_state_1', 'idx_svara_match_snapshots_finished_at']) {
        assert(indexes.has(name), `индекс ${name}`)
      }
      assert(!indexes.has('campaign_unit_ledger_new') && (db.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE '%\\_new' ESCAPE '\\'`).get() as { c: number }).c === 0, 'без временни таблици')
    })

    await check('[M7] „Свара“: приключилите мачове по finished_at — покриващ индекс, без snapshot_json', () => {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT match_id, finished_at FROM svara_match_snapshots WHERE match_status = 'finished' AND finished_at >= ? ORDER BY finished_at, match_id`).all('2026-11-01 00:00:00') as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
      assert(/COVERING INDEX idx_svara_match_snapshots_finished_at/.test(plan), `план: ${plan}`)
      const rows = db.prepare(`SELECT match_id, finished_at FROM svara_match_snapshots WHERE match_status = 'finished' AND finished_at >= ?`).all('2026-11-01 00:00:00') as Array<{ match_id: string }>
      assert(rows.length === 1 && rows[0]!.match_id === 'svara-1', 'намерен мачът')
    })
  } finally { db.close() }
} finally {
  await rm(root, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

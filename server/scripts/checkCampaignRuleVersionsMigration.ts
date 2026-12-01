/**
 * checkCampaignRuleVersionsMigration.ts — самостоятелен тест на миграция
 * 20261201_002_campaign_rule_versions.sql върху база, в която историческите
 * данни са заредени ПРЕДИ прилагането ѝ.
 *
 *  Сценарий А (само 002): всички други миграции → данни → 002.
 *  Сценарий Б (както в production): всички преди 001 → данни → 001 и 002 заедно.
 *  [V1] данните са заредени преди миграцията (таблицата още не съществува)
 *  [V2] прилага се; повторен старт — нищо
 *  [V3] ВСИЧКИ съществуващи таблици: същите редове (А — байт по байт; Б — досегашните колони)
 *  [V4] новата таблица: празна, схема, ограничения, FK; foreign_key_check / integrity_check
 *  [V5] активна стара кампания: вече начисленото остава, повторната обработка довършва
 *       пропуснатия мач по досегашното правило, без двойно начисляване
 *  [V6] първа редакция: досегашните правила стават базова версия; старите мачове са по нея
 *  [V7] архивираната кампания остава непокътната
 *
 *   cd server && npx tsx scripts/checkCampaignRuleVersionsMigration.ts
 */
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createCampaignAdminStore } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import { createCampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import { reconcileMissingBelotCampaignCredits } from '../src/campaigns/campaignGameHooks.js'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'
const M1 = '20261201_001_campaigns_svara_default_rule_table_kinds.sql'
const M2 = '20261201_002_campaign_rule_versions.sql'
let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
const eq = (a: unknown, b: unknown, m: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${m}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)
function rejects(fn: () => unknown, message: string): void { let threw = false; try { fn() } catch { threw = true } assert(threw, message) }

const source = join(import.meta.dirname, '..', 'database', 'migrations')
const all = (await readdir(source)).filter((n) => extname(n) === '.sql').sort()
assert(all.includes(M1) && all.includes(M2), 'миграциите липсват')
const DAY = 86_400_000
const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()

type Dump = Map<string, { columns: string[]; rows: string }>
function dumpAll(db: DatabaseSync, only?: Dump): Dump {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'server_migrations'`).all() as Array<{ name: string }>).map((t) => t.name)
  const out: Dump = new Map()
  for (const table of only ? [...only.keys()] : tables) {
    const columns = only ? only.get(table)!.columns : (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name)
    const rows = (db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all() as unknown[]).map((r) => JSON.stringify(r, (_k, v) => typeof v === 'bigint' ? String(v) : v)).sort()
    out.set(table, { columns, rows: rows.join('\n') })
  }
  return out
}

for (const scenario of ['А', 'Б'] as const) {
  console.log(`\nСценарий ${scenario}`)
  const root = await mkdtemp(join(tmpdir(), 'belot-rule-versions-'))
  const migrations = join(root, 'database', 'migrations')
  await mkdir(migrations, { recursive: true }); await mkdir(join(root, 'database', 'data'), { recursive: true })
  const file = join(root, 'database', 'data', 'belot-v2.sqlite')
  const later = scenario === 'А' ? [M2] : [M1, M2]
  let db: DatabaseSync | null = null
  let before: Dump = new Map()
  try {
    await check(`[${scenario}/V1] историческите данни са заредени ПРЕДИ миграцията`, async () => {
      for (const name of all.filter((n) => !later.includes(n))) await cp(join(source, name), join(migrations, name))
      await ensureServerDatabaseReady({ serverRootOverride: root })
      const d = new DatabaseSync(file); d.exec('PRAGMA foreign_keys = ON;')
      try {
        assert(d.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'campaign_rule_versions'`).get() === undefined, 'таблицата още не съществува')
        for (const id of ['p1', 'p2', 'p3', 'gone']) d.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)`).run(id, id, id)
        const campaign = d.prepare(`INSERT INTO campaigns (campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural, archived_at) VALUES (?, ?, ?, ?, ?, 'тиква', 'тикви', ?)`)
        campaign.run('archived', 'Хелоуин', 'finished', '2026-10-20T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-06 10:00:00')
        campaign.run('active', 'Активна', 'active', iso(NOW - 5 * DAY), iso(NOW + 5 * DAY), null)
        const rule = d.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES (?, ?, ?, ?, ?)`)
        rule.run('archived', 'belot', 5000, 3, 'winner_only'); rule.run('archived', 'ludo', 10000, 2, 'all_participants')
        rule.run('active', 'belot', 5000, 4, 'winner_only')
        for (const c of ['archived', 'active']) {
          d.prepare(`INSERT INTO campaign_reward_tiers (tier_id, campaign_id, threshold_units) VALUES (?, ?, 1000)`).run(`t-${c}`, c)
          d.prepare(`INSERT INTO campaign_tier_rewards (tier_reward_id, tier_id, reward_type, reward_payload_json) VALUES (?, ?, 'yellow_coins', '{"amount":1000}')`).run(`tr-${c}`, `t-${c}`)
        }
        const ledger = d.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES (?, ?, ?, ?, ?, ?)`)
        ledger.run('archived', 'p1', 'belot_win', 'r0:v1', 3, '2026-10-21T10:00:00.000Z'); ledger.run('archived', 'gone', 'ludo_win', 'l0', 2, '2026-10-22T10:00:00.000Z')
        ledger.run('active', 'p1', 'belot_win', 'r1:v1', 4, iso(NOW - 2 * DAY))
        const totals = d.prepare(`INSERT INTO campaign_profile_totals (campaign_id, profile_id, units_total) VALUES (?, ?, ?)`)
        totals.run('archived', 'p1', 3); totals.run('active', 'p1', 4)
        d.prepare(`INSERT INTO campaign_reward_claims (campaign_id, profile_id, tier_reward_id, granted_reward_ref) VALUES ('archived', 'p1', 'tr-archived', 'tx')`).run()
        d.prepare(`INSERT INTO campaign_archive_summary (campaign_id, ended_reason, participants_count, total_units, units_from_belot, units_from_ludo, units_from_purchases, units_from_admin_adjustments, rewards_granted_count) VALUES ('archived', 'expired', 2, 5, 3, 2, 0, 0, 1)`).run()
        const bm = d.prepare(`INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial) VALUES (?, ?, ?, 'A', ?, 5000, ?, 0)`)
        bm.run('r1:v1', 'p1', 'r1', 1, iso(NOW - 2 * DAY)); bm.run('r2:v1', 'p2', 'r2', 1, iso(NOW - DAY)); bm.run('r2:v1', 'p3', 'r2', 0, iso(NOW - DAY))
        d.prepare(`INSERT OR REPLACE INTO campaign_credit_reconciliation_state (source_type, cursor_event_at, cursor_source_id, cursor_profile_id) VALUES ('belot_win', ?, 'r1:v1', 'p1')`).run(iso(NOW - 2 * DAY))
        for (let i = 0; i < 50; i += 1) {
          d.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 9, 'finished', ?, '2026-11-28 10:00:00')`).run(`s${i}`, JSON.stringify({ pad: 'x'.repeat(3000) }))
          d.prepare(`INSERT INTO svara_match_finance (match_id, attempt, ledger_scope, status, terms_json, participants_json, winner_profile_id) VALUES (?, 1, ?, 'paid', '{"entryFee":5000}', '["p1","p2"]', 'p1')`).run(`s${i}`, `s${i}:a1`)
        }
        d.prepare(`UPDATE campaign_unit_ledger SET deleted_profile_id_snapshot = profile_id WHERE profile_id = 'gone'`).run()
        d.prepare(`DELETE FROM profiles WHERE profile_id = 'gone'`).run()
        before = dumpAll(d)
        assert(before.get('campaign_unit_ledger')!.rows.split('\n').length === 3 && before.get('svara_match_finance')!.rows.split('\n').length === 50, 'данните са записани')
      } finally { d.close() }
    })

    await check(`[${scenario}/V2] прилага се (${later.length}); повторен старт — нищо`, async () => {
      for (const name of later) await cp(join(source, name), join(migrations, name))
      eq((await ensureServerDatabaseReady({ serverRootOverride: root })).appliedCount, later.length, 'приложени')
      eq((await ensureServerDatabaseReady({ serverRootOverride: root })).appliedCount, 0, 'повторно')
    })
    db = new DatabaseSync(file); db.exec('PRAGMA foreign_keys = ON;')
    const open = db

    await check(`[${scenario}/V3] всички ${before.size} таблици: съществуващите редове са същите`, () => {
      const after = dumpAll(open, before)
      for (const [table, value] of before) assert(after.get(table)!.rows === value.rows, `${table}: различни редове`)
      if (scenario === 'А') {
        const now = dumpAll(open)
        eq([...now.keys()].filter((t) => !before.has(t)), ['campaign_rule_versions'], 'единствената нова таблица')
        for (const [table, value] of before) eq(now.get(table)!.columns, value.columns, `${table}: колони`)
      }
    })

    await check(`[${scenario}/V4] новата таблица: празна, ограничения, FK; foreign_key_check / integrity_check`, () => {
      eq((open.prepare('SELECT COUNT(*) AS c FROM campaign_rule_versions').get() as { c: number }).c, 0, 'празна')
      const insert = (id: string, no: number, json: string) => open.prepare(`INSERT INTO campaign_rule_versions (campaign_id, version_no, effective_from, rules_json) VALUES (?, ?, '', ?)`).run(id, no, json)
      open.exec('SAVEPOINT v4')
      insert('active', 1, '{}')
      rejects(() => insert('active', 1, '{}'), 'двоен номер'); rejects(() => insert('active', 0, '{}'), 'номер 0')
      rejects(() => insert('active', 2, 'не е json'), 'невалиден JSON'); rejects(() => insert('няма', 1, '{}'), 'FK към кампания')
      open.exec('ROLLBACK TO v4'); open.exec('RELEASE v4')
      eq(open.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
      eq((open.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok', 'integrity_check')
    })

    const credit = await createCampaignCreditStore(file)
    const admin = await createCampaignAdminStore(file)
    const archive = await createCampaignArchiveStore(file, credit)
    try {
      const units = (scope: string) => open.prepare(`SELECT profile_id, units_amount FROM campaign_unit_ledger WHERE source_id = ? ORDER BY profile_id`).all(scope).map((r) => Object.values(r as object))
      await check(`[${scenario}/V5] активна стара кампания: пропуснатият мач — по досегашното правило; без двойно начисляване`, async () => {
        await reconcileMissingBelotCampaignCredits(file, credit, { useDurableCursor: true })
        await reconcileMissingBelotCampaignCredits(file, credit, { useDurableCursor: true })
        eq([units('r1:v1'), units('r2:v1')], [[['p1', 4]], [['p2', 4]]], 'начисления (неизвестен вид маса — допустим при стара кампания)')
        eq([credit.getProfileCampaignTotal('active', 'p1'), credit.getProfileCampaignTotal('active', 'p2'), credit.getProfileCampaignTotal('active', 'p3')], [4, 4, 0], 'общо')
        eq((open.prepare('SELECT COUNT(*) AS c FROM campaign_rule_versions').get() as { c: number }).c, 0, 'само начисляването не създава версии')
      })
      await check(`[${scenario}/V6] първа редакция: базова версия с досегашните правила; старите мачове — по нея, новите — по новата`, () => {
        const row = admin.getSnapshot().campaigns.find((c) => c.campaignId === 'active')!
        const stake = admin.getSnapshot().referenceData.allowedStakes.belot.find((s) => s === 5000)
        assert(stake === 5000 || row.earnRules[0]!.stakeAmount === 5000, 'вход')
        const saved = admin.saveCampaignConfiguration({ campaignId: 'active', name: row.name, startsAt: row.startsAt, endsAt: row.endsAt, unitNameSingular: 'тиква', unitNamePlural: 'тикви', giftSenderProfileId: null,
          earnRules: [{ gameKind: 'belot', stakeAmount: 5000, unitsPerWin: 9, creditMode: 'winner_only' }], packageEarnRules: [], rewardTiers: row.rewardTiers }, { type: 'admin', profileId: 'p1' })
        assert(saved.ok, JSON.stringify(saved))
        const versions = open.prepare('SELECT version_no, effective_from, rules_json FROM campaign_rule_versions ORDER BY version_no').all() as Array<{ version_no: number; effective_from: string; rules_json: string }>
        eq(versions.map((v) => [v.version_no, v.effective_from === '', JSON.parse(v.rules_json).individual[0].unitsPerWin, JSON.parse(v.rules_json).tableKinds, JSON.parse(v.rules_json).defaultRule.enabled]), [[1, true, 4, null, false], [2, false, 9, null, false]], 'версии')
        const creditAt = (id: string, ms: number) => { const r = credit.creditCampaignUnits({ profileId: 'p3', sourceType: 'belot_win', sourceId: id, eventAt: new Date(ms), stakeAmount: 5000, didWin: true, tableKind: null }); return r.ok ? r.unitsCredited : r.reason }
        eq([creditAt('old', NOW - 3 * DAY), creditAt('new', Date.now() + 60_000)], [4, 9], 'стар / нов мач')
      })
      await check(`[${scenario}/V7] архивираната кампания е непокътната`, () => {
        const detail = archive.getArchiveDetail('archived')
        eq([detail?.summary.totalUnits, detail?.summary.unitsFromBelot, detail?.summary.unitsFromLudo, detail?.summary.unitsFromSvara, detail?.summary.rewardsGrantedCount], [5, 3, 2, 0, 1], 'обобщение')
        const r = credit.creditCampaignUnits({ profileId: 'p2', sourceType: 'belot_win', sourceId: 'x', eventAt: new Date('2026-10-25T10:00:00.000Z'), stakeAmount: 5000, didWin: true, tableKind: null })
        eq(r.ok ? 'credited' : r.reason, 'no_eligible_campaign', 'без ново начисляване')
        rejects(() => open.prepare(`DELETE FROM campaigns WHERE campaign_id = 'active'`).run(), 'кампания с версии не се изтрива (RESTRICT)')
      })
    } finally { archive.close(); admin.close(); credit.close() }
  } finally {
    db?.close()
    await rm(root, { recursive: true, force: true })
  }
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

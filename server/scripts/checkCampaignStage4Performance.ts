/**
 * checkCampaignStage4Performance.ts — финална проверка на производителността.
 * Реални миграции; голяма история на „Свара“ с тежки snapshot-и.
 *
 *  [F1] изключен флаг: hook-овете и повторната обработка не докосват базата
 *  [F2] включен флаг без приложима кампания: без транзакция и без сканиране
 *  [F3] действаща кампания: цената на мач не зависи от размера на историята
 *  [F4] повторна обработка и архив: четат само периода, не цялата история
 *  [F5] snapshot_json: нито една кампанийна заявка не го чете (SQLite authorizer),
 *       а сканирането и архивът изобщо не отварят таблицата — само индекса (bytecode)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'

const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
// Наблюдение: всеки prepare/exec на кампанийните връзки (преди да се заредят store-овете).
const statements: string[] = []
const execs: string[] = []
const jsonReads: string[] = []
let observing = false
let opened = 0
const proto = sqlite.DatabaseSync.prototype as any
const originalPrepare = proto.prepare, originalExec = proto.exec, originalAll = null
void originalAll
proto.prepare = function (sql: string) { if (observing) statements.push(sql); return originalPrepare.call(this, sql) }
proto.exec = function (sql: string) { if (observing) execs.push(sql.trim().split(/[\s;]/)[0]!.toUpperCase()); return originalExec.call(this, sql) }
const watched = new WeakSet<object>()
function watch(db: any): void {
  if (watched.has(db)) return
  watched.add(db)
  db.setAuthorizer((action: number, a: string | null, b: string | null) => {
    if (action === 20 && a === 'svara_match_snapshots' && b === 'snapshot_json') jsonReads.push(`${a}.${b}`)
    return 0
  })
}
// Всяка връзка, която подготвя заявка, получава authorizer (read на колона = код 20, SQLITE_READ).
const observedPrepare = proto.prepare
proto.prepare = function (sql: string) { if (observing) { opened += watched.has(this) ? 0 : 1; watch(this) } return observedPrepare.call(this, sql) }

const { createCampaignCreditStore } = await import('../src/campaigns/campaignCreditStore.js')
const { createCampaignArchiveStore } = await import('../src/campaigns/campaignArchiveStore.js')
const { createCampaignAdminStore } = await import('../src/campaigns/campaignAdminStore.js')
const { createCampaignsStore } = await import('../src/campaigns/campaignsStore.js')
const { recordSvaraMatchForCampaign, createCampaignCreditReconciliationJob, reconcileMissingSvaraCampaignCredits } = await import('../src/campaigns/campaignGameHooks.js')

let passed = 0, failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m) }
const DAY = 86_400_000, NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const seconds = (ms: number) => iso(ms).slice(0, 19).replace('T', ' ')
const dir = mkdtempSync(join(tmpdir(), 'campaign-perf-'))
const PAD = 'x'.repeat(16_000) // ~16 KB snapshot (реалните са от този порядък)

async function build(history: number) {
  const file = join(dir, `h${history}.sqlite`)
  await ensureServerDatabaseReady({ databaseFilePathOverride: file })
  const raw = new sqlite.DatabaseSync(file)
  raw.exec('BEGIN')
  for (const id of ['p1', 'p2', 'boss']) raw.prepare('INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, id, id)
  const snap = raw.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 9, 'finished', ?, ?)`)
  const fin = raw.prepare(`INSERT INTO svara_match_finance (match_id, attempt, ledger_scope, status, terms_json, participants_json, winner_profile_id) VALUES (?, 1, ?, 'paid', '{"entryFee":5000}', '["p1","p2"]', 'p1')`)
  const match = (id: string, ms: number) => { snap.run(id, `{"pad":"${PAD}"}`, seconds(ms)); fin.run(id, `${id}:a1`) }
  for (let i = 0; i < history; i += 1) match(`old-${i}`, NOW - 400 * DAY + i * 60_000) // история далеч преди кампанията
  raw.exec('COMMIT')
  raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  return { file, raw, match }
}
const ms = async (fn: () => unknown): Promise<number> => { const t = performance.now(); await fn(); return performance.now() - t }
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const reset = () => { statements.length = 0; execs.length = 0; jsonReads.length = 0; opened = 0 }

const small = await build(200), large = await build(8_000)
const actor = { type: 'admin' as const, profileId: 'boss' }
async function activate(env: typeof small) {
  const admin = await createCampaignAdminStore(env.file), campaigns = await createCampaignsStore(env.file)
  const saved = admin.saveCampaignConfiguration({ name: 'Кампания', startsAt: iso(NOW - 2 * DAY), endsAt: iso(NOW + DAY), unitNameSingular: 'т', unitNamePlural: 'т', giftSenderProfileId: null, earnRules: [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 100_000, rewards: [{ rewardType: 'yellow_coins', amount: 1 }] }] }, actor)
  assert(saved.ok && campaigns.activateCampaign(saved.value.campaignId, new Date(), actor).ok, JSON.stringify(saved))
  const id = saved.value.campaignId
  return { id, finish: () => { env.raw.prepare('UPDATE campaigns SET ends_at = ? WHERE campaign_id = ?').run(iso(NOW - 60_000), id); assert(campaigns.finishCampaign(id, new Date(), actor).ok, 'finish') }, close: () => { admin.close(); campaigns.close() } }
}
const jobFor = (file: string, credit: any) => createCampaignCreditReconciliationJob({ databaseFilePath: file, campaignCreditStore: credit, hasCreditCandidateCampaign: () => credit.hasCreditCandidateCampaign(), getCreditCandidateWindows: () => credit.listCreditCandidateWindows(), getCreditScanHints: () => credit.getCreditScanHints() })

try {
  await check('[F1] изключен флаг: hook-овете, повторната обработка и job-ът не подготвят нито една заявка', async () => {
    delete process.env.CAMPAIGNS_FEATURE_ENABLED
    const forbidden = new Proxy({}, { get: (_t, key) => { throw new Error(`достъп до store: ${String(key)}`) } }) as any
    reset(); observing = true
    try {
      assert(recordSvaraMatchForCampaign({ campaignCreditStore: forbidden, matchId: 'old-1' }) === true, 'hook')
      const r = await reconcileMissingSvaraCampaignCredits(large.file, forbidden, { useDurableCursor: true })
      assert(r.scanned === 0, 'сканиране')
      const job = createCampaignCreditReconciliationJob({ databaseFilePath: large.file, campaignCreditStore: forbidden, hasCreditCandidateCampaign: () => { throw new Error('gate') } })
      await job.tickNow()
      assert(job.getHealth().lastError === null, String(job.getHealth().lastError))
      assert(statements.length === 0 && execs.length === 0, `заявки: ${statements.length}/${execs.length}`)
    } finally { observing = false }
  })
  process.env.CAMPAIGNS_FEATURE_ENABLED = '1'

  await check('[F2] без приложима кампания: без транзакция; job-ът не сканира', async () => {
    observing = true
    const credit = await createCampaignCreditStore(large.file)
    reset()
    const per: number[] = []
    for (let i = 0; i < 300; i += 1) per.push(await ms(() => recordSvaraMatchForCampaign({ campaignCreditStore: credit, matchId: `old-${i}` })))
    assert(!execs.includes('BEGIN'), `транзакции: ${execs.join()}`)
    assert(!statements.some((s) => s.includes('svara_match_snapshots')), 'мачът изобщо не се чете')
    const before = statements.length
    const job = jobFor(large.file, credit)
    const tick = await ms(() => job.tickNow())
    assert(job.getHealth().lastSkipReason === 'no_credit_candidate_campaign' && statements.length === before, 'job без сканиране')
    observing = false
    console.log(`        на мач (медиана): ${(median(per) * 1000).toFixed(0)} µs; tick: ${tick.toFixed(2)} ms; транзакции: 0`)
    assert(median(per) < 2 && tick < 50, 'бюджет')
    credit.close()
  })

  const cost: Record<string, { match: number; tick: number; readiness: number; examined: number }> = {}
  for (const [name, env] of [['малка (200)', small], ['голяма (8000)', large]] as const) {
    await check(`[F3/F4] ${name} история: действаща кампания, повторна обработка и архив`, async () => {
      observing = true
      const campaign = await activate(env)
      const credit = await createCampaignCreditStore(env.file), archive = await createCampaignArchiveStore(env.file, credit)
      observing = false
      for (let i = 0; i < 100; i += 1) env.match(`live-${i}`, NOW - DAY + i * 1000)
      for (let i = 0; i < 100; i += 1) env.match(`missed-${i}`, NOW - DAY / 2 + i * 1000)
      observing = true; reset()
      const per: number[] = []
      for (let i = 0; i < 100; i += 1) per.push(await ms(() => recordSvaraMatchForCampaign({ campaignCreditStore: credit, matchId: `live-${i}` })))
      assert(execs.filter((e) => e === 'BEGIN').length === 100, `точно една транзакция на мач: ${execs.filter((e) => e === 'BEGIN').length}`)
      reset()
      for (let i = 0; i < 100; i += 1) recordSvaraMatchForCampaign({ campaignCreditStore: credit, matchId: `live-${i}` })
      assert(!execs.includes('BEGIN'), 'повторно извикване — без транзакция')
      const job = jobFor(env.file, credit)
      const tick = await ms(() => job.tickNow())
      const h = job.getHealth()
      assert(h.lastError === null, String(h.lastError))
      assert(h.lastSvaraResult!.credited === 100, `начислени ${h.lastSvaraResult!.credited}`)
      assert(h.lastTickExaminedBySource!.svara === 400, `прегледани са само 200 мача × 2 участници: ${h.lastTickExaminedBySource!.svara}`)
      campaign.finish()
      const readiness = median(await Promise.all(Array.from({ length: 5 }, () => ms(() => { const r = archive.getArchivalReadiness(campaign.id); assert(r.ok && r.ready, JSON.stringify(r)) }))))
      const archived = archive.archiveCampaign(campaign.id, actor, null)
      assert(archived.ok && archived.detail.summary.unitsFromSvara === 200, 'архив 200 единици')
      observing = false
      cost[name] = { match: median(per), tick, readiness, examined: h.lastTickExaminedBySource!.svara }
      console.log(`        на мач: ${(median(per) * 1000).toFixed(0)} µs; tick (100 пропуснати): ${tick.toFixed(0)} ms, най-дълга порция ${h.lastTickMaxSliceMs} ms; готовност за архив: ${readiness.toFixed(2)} ms`)
      assert(h.lastTickMaxSliceMs! < 250, 'порция')
      assert(jsonReads.length === 0, `snapshot_json: ${jsonReads.length}`)
      credit.close(); archive.close(); campaign.close()
    })
  }

  await check('[F4] цената НЕ расте с историята (200 → 8000 мача, 40×)', () => {
    const [a, b] = [cost['малка (200)']!, cost['голяма (8000)']!]
    const ratio = (x: number, y: number, floor: number) => Math.max(y, floor) / Math.max(x, floor)
    const r = { мач: ratio(a.match, b.match, 0.2), tick: ratio(a.tick, b.tick, 20), архив: ratio(a.readiness, b.readiness, 2) }
    console.log(`        съотношение голяма/малка: ${Object.entries(r).map(([k, v]) => `${k} ${v.toFixed(2)}×`).join(', ')}`)
    assert(Object.values(r).every((v) => v < 5), JSON.stringify(r))
  })

  await check('[F5] snapshot_json не се чете от нито една кампанийна заявка; сканирането и архивът отварят само индекса', async () => {
    reset(); observing = true
    const credit = await createCampaignCreditStore(large.file), archive = await createCampaignArchiveStore(large.file, credit)
    credit.readSvaraSettledMatch('live-1')
    const campaign = large.raw.prepare('SELECT campaign_id FROM campaigns').get() as { campaign_id: string }
    large.raw.prepare('UPDATE campaigns SET archived_at = NULL WHERE campaign_id = ?').run(campaign.campaign_id)
    archive.getArchivalReadiness(campaign.campaign_id)
    await reconcileMissingSvaraCampaignCredits(large.file, credit, { useDurableCursor: true })
    await reconcileMissingSvaraCampaignCredits(large.file, credit, {})
    observing = false
    const svara = [...new Set(statements.filter((s) => s.includes('svara_match_snapshots') && !/^\s*EXPLAIN/.test(s)))]
    assert(svara.length >= 4, `наблюдавани заявки: ${svara.length}`)
    assert(jsonReads.length === 0, `четене на snapshot_json: ${jsonReads.length}`)
    const table = (large.raw.prepare(`SELECT rootpage AS r FROM sqlite_master WHERE name = 'svara_match_snapshots'`).get() as { r: number }).r
    let scans = 0, single = 0
    for (const sql of svara) {
      const params = (sql.match(/\?/g) ?? []).length
      const ops = large.raw.prepare(`EXPLAIN ${sql}`).all(...Array.from({ length: params }, () => 'x')) as Array<{ opcode: string; p2: number }>
      const opensTable = ops.some((o) => o.opcode === 'OpenRead' && o.p2 === table)
      if (/f\.match_id = \?/.test(sql)) { single += 1; continue } // един мач по първичен ключ
      assert(!opensTable, `заявка отваря таблицата: ${sql.slice(0, 120)}`)
      scans += 1
    }
    assert(scans >= 3 && single === 1, `сканиращи ${scans}, единични ${single}`)
    // Контрола: authorizer-ът наистина хваща четенето.
    observing = true; watch(large.raw); originalPrepare.call(large.raw, 'SELECT snapshot_json FROM svara_match_snapshots LIMIT 1'); observing = false
    assert(jsonReads.length === 1, 'контрола на наблюдението')
    console.log(`        сканиращи заявки: ${scans} (само индекс); единична по мач: ${single}; четения на snapshot_json: 0`)
    credit.close(); archive.close()
  })
} finally {
  small.raw.close(); large.raw.close()
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка */ }
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * checkCampaignReconciliationVerifiedPass.ts — Етап 2 (периодични таймери):
 * верифицирани проходи в reconciliation job-а + разписание на таймерите.
 *
 * Изолирана temp SQLite база, реални миграции, реални campaignsStore /
 * campaignCreditStore / campaignArchiveStore. Най-важните сценарии:
 *
 *  [V1] Нормалното начисляване остава незабавно (live път); job-ът не дублира
 *  [V2] Излишно обработване: без проходи едни и същи редове се обработват на
 *       всеки tick; с проходи — само първия път
 *  [V3] Възстановяване: пропуснат ред след завършен проход се начислява на
 *       следващия tick (опашката), без нов проход
 *  [V4] Без двойно начисляване, включително след „рестарт“ (празна памет)
 *  [V5] Промяна на правилата -> нов проход -> вече пропуснатите стават начислими
 *  [V6] Грешка при начисляване -> повторен опит на следващия tick
 *  [V7] Приключване на кампания: закъснялото начисляване идва веднага,
 *       архивирането минава
 *  [V8] Разписание: слотове, подравняване на job-а, без :41–:46, интервали
 *
 * Пускане: cd server && npx tsx scripts/checkCampaignReconciliationVerifiedPass.ts
 */

import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createCampaignsStore, type CampaignsStore } from '../src/campaigns/campaignsStore.js'
import { createCampaignCreditStore, type CampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import { createCampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import { createCampaignCreditReconciliationJob } from '../src/campaigns/campaignGameHooks.js'
import { reconcileMissingPurchaseCampaignCredits } from '../src/campaigns/campaignPurchaseHooks.js'
import { msUntilNextSlot, startAlignedInterval, type AlignedIntervalTimers } from '../src/utils/alignedInterval.js'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const migrationsDir = resolve(serverRoot, 'database/migrations')
const tempDirs: string[] = []
const MIN = 60_000

console.log('\ncheckCampaignReconciliationVerifiedPass\n')

type Env = {
  dbPath: string
  rawDb: DatabaseSync
  campaignsStore: CampaignsStore
  creditStore: CampaignCreditStore
  admin: { type: 'admin'; profileId: string }
}

async function createEnv(): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), 'belot-campaign-verified-pass-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'test.db')
  const migrationDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  migrationDb.exec('PRAGMA foreign_keys = ON;')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    migrationDb.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  migrationDb.close()
  const rawDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  rawDb.exec('PRAGMA foreign_keys = ON;')
  const env: Env = {
    dbPath,
    rawDb,
    campaignsStore: await createCampaignsStore(dbPath),
    creditStore: await createCampaignCreditStore(dbPath),
    admin: { type: 'admin', profileId: randomUUID() },
  }
  insertProfile(env, env.admin.profileId)
  return env
}

function insertProfile(env: Env, profileId: string): string {
  env.rawDb.prepare(`
    INSERT INTO profiles (
      profile_id, account_id, profile_kind, username, normalized_username,
      display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status, is_temporary
    ) VALUES (?, NULL, 'human', NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, 'active', 0)
  `).run(profileId, `P ${profileId.slice(0, 8)}`, `p ${profileId.slice(0, 8)}`)
  return profileId
}

const BELOT_STAKE = 100
const BELOT_UNITS = 7
const toDbDate = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')

/** Активна кампания: стартира преди `startsHoursAgo`, приключва след `endsHoursAhead` часа. */
function createActiveCampaign(env: Env, startsHoursAgo = 1, endsHoursAhead = 1000): { campaignId: string; endsAt: string } {
  const startsAt = new Date(Date.now() - startsHoursAgo * 3_600_000).toISOString()
  const endsAt = new Date(Date.now() + endsHoursAhead * 3_600_000).toISOString()
  const draft = env.campaignsStore.createDraftCampaign(
    { name: `Verified ${randomUUID()}`, startsAt, endsAt, unitNameSingular: 'ботуш', unitNamePlural: 'ботуши', giftSenderProfileId: null },
    env.admin,
  )
  if (!draft.ok) throw new Error(`createDraftCampaign failed: ${JSON.stringify(draft)}`)
  const campaignId = draft.campaign.campaignId
  env.rawDb.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES (?, 'belot', ?, ?);`)
    .run(campaignId, BELOT_STAKE, BELOT_UNITS)
  const scheduled = env.campaignsStore.scheduleCampaign(campaignId, env.admin)
  if (!scheduled.ok) throw new Error(`scheduleCampaign failed: ${JSON.stringify(scheduled)}`)
  const activated = env.campaignsStore.activateCampaign(campaignId, new Date(), env.admin)
  if (!activated.ok) throw new Error(`activateCampaign failed: ${JSON.stringify(activated)}`)
  return { campaignId, endsAt }
}

/** Ред в belot_match_completion_ledger БЕЗ campaign_unit_ledger ред (= пропуснато/непроверено). */
function seedBelotRow(env: Env, profileId: string, endedAtMs: number, didWin: boolean): string {
  const roomId = `room-${randomUUID()}`
  const matchScope = `${roomId}:v1`
  env.rawDb.prepare(`
    INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial)
    VALUES (?, ?, ?, 'A', ?, ?, ?, 0);
  `).run(matchScope, profileId, roomId, didWin ? 1 : 0, BELOT_STAKE, toDbDate(endedAtMs))
  return matchScope
}

function ledgerCount(env: Env): number {
  return (env.rawDb.prepare(`SELECT COUNT(*) AS n FROM campaign_unit_ledger WHERE source_type = 'belot_win';`).get() as { n: number }).n
}
function ledgerUnits(env: Env, scope: string): number[] {
  return (env.rawDb.prepare(`SELECT units_amount FROM campaign_unit_ledger WHERE source_type = 'belot_win' AND source_id = ?;`).all(scope) as Array<{ units_amount: number }>)
    .map((row) => row.units_amount)
}
function totalUnits(env: Env): number {
  return (env.rawDb.prepare(`SELECT COALESCE(SUM(units_total), 0) AS n FROM campaign_profile_totals;`).get() as { n: number }).n
}

function countingStore(store: CampaignCreditStore, onCall?: (sourceId: string, callIndex: number) => void) {
  const counter = { calls: 0 }
  const wrapped = {
    ...store,
    creditCampaignUnits: (input: Parameters<CampaignCreditStore['creditCampaignUnits']>[0]) => {
      counter.calls += 1
      onCall?.(input.sourceId, counter.calls)
      return store.creditCampaignUnits(input)
    },
  } as CampaignCreditStore
  return { store: wrapped, counter }
}

type JobExtra = { verified?: boolean; clock?: { ms: number }; reverifyAfterMs?: number }
function makeJob(env: Env, store: CampaignCreditStore, extra: JobExtra = {}) {
  return createCampaignCreditReconciliationJob({
    databaseFilePath: env.dbPath,
    campaignCreditStore: store,
    reconcilePurchases: (databaseFilePath, creditStore, bounds) => reconcileMissingPurchaseCampaignCredits(databaseFilePath, creditStore, bounds),
    hasCreditCandidateCampaign: () => env.creditStore.hasCreditCandidateCampaign(),
    ...(extra.verified === false ? {} : { getCreditConfigFingerprint: () => env.creditStore.getCreditConfigFingerprint() }),
    ...(extra.clock === undefined ? {} : { now: () => new Date(extra.clock!.ms) }),
    ...(extra.reverifyAfterMs === undefined ? {} : { reverifyAfterMs: extra.reverifyAfterMs }),
  })
}

async function quietTick(job: ReturnType<typeof makeJob>): Promise<string[]> {
  const logs: string[] = []
  const originalLog = console.log
  console.log = (...args: unknown[]) => { logs.push(String(args[0])) }
  try {
    await job.tickNow()
  } finally {
    console.log = originalLog
  }
  return logs
}

// ═══════════════════════════════════════════════════════════════════════
console.log('=== Начисляване и излишно обработване ===')

await check('[V1] Нормално начисляване е незабавно (live път); job-ът не дублира', async () => {
  const env = await createEnv()
  createActiveCampaign(env)
  const player = insertProfile(env, randomUUID())
  const scope = seedBelotRow(env, player, Date.now() - 2 * MIN, true)
  const live = env.creditStore.creditCampaignUnits({
    profileId: player, sourceType: 'belot_win', sourceId: scope, eventAt: new Date(Date.now() - 2 * MIN),
    stakeAmount: BELOT_STAKE, didWin: true, tableKind: null,
  })
  assert.equal(live.ok, true)
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS], 'начислено веднага, без job')
  const counting = countingStore(env.creditStore)
  const job = makeJob(env, counting.store)
  for (let i = 0; i < 3; i += 1) await quietTick(job)
  job.close()
  assert.equal(counting.counter.calls, 0, 'вече начисленият ред не се обработва от job-а')
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS])
  assert.equal(totalUnits(env), BELOT_UNITS)
})

async function seedNeverCreditable(env: Env): Promise<number> {
  // 20 губещи (winner_only -> not_winner, без запис) + 5 победи ПРЕДИ старта на кампанията
  // (преминават SQL филтъра по дни, но creditCampaignUnits връща no_eligible_campaign).
  const base = Date.now() - 30 * MIN
  for (let i = 0; i < 20; i += 1) seedBelotRow(env, insertProfile(env, randomUUID()), base + i * 1000, false)
  for (let i = 0; i < 5; i += 1) seedBelotRow(env, insertProfile(env, randomUUID()), Date.now() - 3 * 3_600_000 + i * 1000, true)
  return 25
}

await check('[V2] Без проходи едни и същи редове се обработват на всеки tick; с проходи — само първия път', async () => {
  const legacyEnv = await createEnv()
  createActiveCampaign(legacyEnv)
  const total = await seedNeverCreditable(legacyEnv)
  const legacy = countingStore(legacyEnv.creditStore)
  const legacyJob = makeJob(legacyEnv, legacy.store, { verified: false })
  const legacyCalls: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const before = legacy.counter.calls
    await quietTick(legacyJob)
    legacyCalls.push(legacy.counter.calls - before)
  }
  legacyJob.close()
  assert.deepEqual(legacyCalls, [total, total, total], 'досегашното: същите редове всеки tick')
  assert.equal(ledgerCount(legacyEnv), 0, 'нито едно начисление (credited=0)')

  const env = await createEnv()
  createActiveCampaign(env)
  await seedNeverCreditable(env)
  const verified = countingStore(env.creditStore)
  const job = makeJob(env, verified.store)
  const calls: number[] = []
  const logs: string[][] = []
  for (let i = 0; i < 3; i += 1) {
    const before = verified.counter.calls
    logs.push(await quietTick(job))
    calls.push(verified.counter.calls - before)
  }
  job.close()
  assert.deepEqual(calls, [total, 0, 0], 'проход: ред се обработва веднъж, следващите tick-ове — нула')
  assert.ok(logs[0]!.some((line) => line.includes('verification pass started source=belot_win reason=initial')))
  assert.ok(logs[0]!.some((line) => line.includes('verification pass completed source=belot_win')))
  assert.equal(logs[1]!.length + logs[2]!.length, 0, 'без лог шум при празни tick-ове')
  assert.equal(ledgerCount(env), 0)
})

await check('[V3] Възстановяване: пропуснат ред след завършен проход се начислява на следващия tick (без нов проход)', async () => {
  const env = await createEnv()
  createActiveCampaign(env)
  await seedNeverCreditable(env)
  const counting = countingStore(env.creditStore)
  const job = makeJob(env, counting.store)
  await quietTick(job)
  await quietTick(job)
  const settledCalls = counting.counter.calls

  const winner = insertProfile(env, randomUUID())
  const missed = seedBelotRow(env, winner, Date.now() - 60_000, true)
  assert.deepEqual(ledgerUnits(env, missed), [], 'live hook „е пропуснал“ реда')
  const logs = await quietTick(job)
  assert.deepEqual(ledgerUnits(env, missed), [BELOT_UNITS], 'начислен на следващия tick')
  assert.equal(counting.counter.calls - settledCalls, 1, 'обработен е само новият ред')
  assert.ok(!logs.some((line) => line.includes('verification pass started')), 'без нов проход')
  assert.ok(logs.some((line) => line.includes('belot scanned=1 credited=1')))
  await quietTick(job)
  assert.equal(counting.counter.calls - settledCalls, 1, 'повече не се обработва')
  job.close()
})

await check('[V4] Без двойно начисляване, включително след „рестарт“ (нов job = празна памет)', async () => {
  const env = await createEnv()
  createActiveCampaign(env)
  await seedNeverCreditable(env)
  const winner = insertProfile(env, randomUUID())
  const scope = seedBelotRow(env, winner, Date.now() - 60_000, true)
  const first = makeJob(env, env.creditStore)
  await quietTick(first)
  first.close()
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS])
  const totalBefore = totalUnits(env)

  const counting = countingStore(env.creditStore)
  const restarted = makeJob(env, counting.store)
  const logs = await quietTick(restarted)
  assert.ok(logs.some((line) => line.includes('reason=initial')), 'рестартът започва нов проход')
  assert.ok(counting.counter.calls >= 25, 'старите непроверими редове се обработват пак — безопасно')
  // „Състезание“: същият ред се начислява и от live пътя по време на следващия tick.
  env.creditStore.creditCampaignUnits({
    profileId: winner, sourceType: 'belot_win', sourceId: scope, eventAt: new Date(Date.now() - 60_000),
    stakeAmount: BELOT_STAKE, didWin: true, tableKind: null,
  })
  await quietTick(restarted)
  restarted.close()
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS], 'един ledger ред')
  assert.equal(totalUnits(env), totalBefore, 'сумата не се променя')
})

await check('[V5] Промяна на правилата -> нов проход -> пропуснатите по правило стават начислими', async () => {
  const env = await createEnv()
  const { campaignId } = createActiveCampaign(env)
  const losers: string[] = []
  const base = Date.now() - 30 * MIN
  for (let i = 0; i < 4; i += 1) losers.push(seedBelotRow(env, insertProfile(env, randomUUID()), base + i * 1000, false))
  const job = makeJob(env, env.creditStore)
  await quietTick(job)
  await quietTick(job)
  assert.equal(ledgerCount(env), 0, 'губещите не получават при „само при победа“')

  env.rawDb.prepare(`UPDATE campaign_earn_rules SET credit_mode = 'all_participants' WHERE campaign_id = ?;`).run(campaignId)
  const logs = await quietTick(job)
  job.close()
  assert.ok(logs.some((line) => line.includes('reason=config_changed')), 'отпечатъкът е различен -> нов проход')
  for (const scope of losers) assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS], 'вече начислим')
})

await check('[V6] Грешка при начисляване -> повторен опит на следващия tick', async () => {
  const env = await createEnv()
  createActiveCampaign(env)
  const winner = insertProfile(env, randomUUID())
  const scope = seedBelotRow(env, winner, Date.now() - 60_000, true)
  let thrown = false
  const flaky = countingStore(env.creditStore, (sourceId) => {
    if (sourceId === scope && !thrown) {
      thrown = true
      throw new Error('simulated SQLITE_BUSY')
    }
  })
  const job = makeJob(env, flaky.store)
  const originalError = console.error
  console.error = () => {}
  try {
    await quietTick(job)
  } finally {
    console.error = originalError
  }
  assert.equal(job.getHealth().lastBelotResult?.failed, 1)
  assert.deepEqual(ledgerUnits(env, scope), [], 'първият опит е неуспешен')
  const logs = await quietTick(job)
  job.close()
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS], 'повторният опит начислява')
  assert.ok(logs.some((line) => line.includes('verification pass started')), 'грешката е започнала нов проход')
})

await check('[V7] Приключване на кампания: закъснялото начисляване идва веднага, архивирането минава', async () => {
  const env = await createEnv()
  const { campaignId, endsAt } = createActiveCampaign(env, 3, 2)
  const archiveStore = await createCampaignArchiveStore(env.dbPath, env.creditStore)
  const job = makeJob(env, env.creditStore)
  await quietTick(job)
  await quietTick(job)

  const winner = insertProfile(env, randomUUID())
  const scope = seedBelotRow(env, winner, Date.now() - 30 * MIN, true)
  const finished = env.campaignsStore.finishCampaign(campaignId, new Date(new Date(endsAt).getTime() + 3_600_000), env.admin)
  assert.equal(finished.ok, true)
  const blocked = archiveStore.archiveCampaign(campaignId, { type: 'system' }, null)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.ok === false ? blocked.reason : '', 'reconciliation_incomplete', 'има дължимо начисление')

  const logs = await quietTick(job)
  job.close()
  assert.ok(logs.some((line) => line.includes('reason=config_changed')), 'статусът на кампанията променя отпечатъка')
  assert.deepEqual(ledgerUnits(env, scope), [BELOT_UNITS], 'начислено в първия tick след приключването')
  const archived = archiveStore.archiveCampaign(campaignId, { type: 'system' }, null)
  assert.equal(archived.ok, true, JSON.stringify(archived))
  archiveStore.close()
})

await check('[V7b] Периодична защитна мрежа: завършен проход се повтаря след reverifyAfterMs', async () => {
  const env = await createEnv()
  createActiveCampaign(env)
  await seedNeverCreditable(env)
  const clock = { ms: Date.now() }
  const counting = countingStore(env.creditStore)
  const job = makeJob(env, counting.store, { clock, reverifyAfterMs: 6 * 60 * MIN })
  await quietTick(job)
  const afterFirst = counting.counter.calls
  clock.ms += 5 * 60 * MIN
  await quietTick(job)
  assert.equal(counting.counter.calls, afterFirst, 'преди 6 ч — без нов проход')
  clock.ms += 61 * MIN
  const logs = await quietTick(job)
  job.close()
  assert.ok(logs.some((line) => line.includes('reason=periodic')), 'след 6 ч — нов проход')
  assert.ok(counting.counter.calls > afterFirst)
})

// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== Разписание на таймерите ===')

await check('[V8a] msUntilNextSlot: слотове, (0, интервал], без нулево закъснение', () => {
  const base = Date.UTC(2026, 11, 13, 10, 0, 0) // 10:00:00 UTC
  assert.equal(msUntilNextSlot(base, 15 * MIN, 3 * MIN), 3 * MIN)
  assert.equal(msUntilNextSlot(base + 3 * MIN, 15 * MIN, 3 * MIN), 15 * MIN, 'точно в слота -> следващият')
  assert.equal(msUntilNextSlot(base + 4 * MIN, 15 * MIN, 3 * MIN), 14 * MIN)
  assert.equal(msUntilNextSlot(base + 59 * MIN, 60 * MIN, 12 * MIN), 13 * MIN)
  assert.equal(msUntilNextSlot(base + 12 * MIN + 1, 60 * MIN, 12 * MIN), 60 * MIN - 1)
})

await check('[V8b] startAlignedInterval: първо изпълнение в слота, после интервал; stop() отменя всичко', () => {
  let now = Date.UTC(2026, 11, 13, 10, 5, 0)
  const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const timers: AlignedIntervalTimers = {
    now: () => now,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t as unknown as ReturnType<typeof setTimeout> },
    clearTimeout: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t as unknown as ReturnType<typeof setInterval> },
    clearInterval: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
  }
  let runs = 0
  const handle = startAlignedInterval(() => { runs += 1 }, 15 * MIN, 3 * MIN, timers)
  assert.equal(timeouts.length, 1)
  assert.equal(timeouts[0]!.ms, 13 * MIN, '10:05 -> следващият слот е 10:18')
  assert.equal(intervals.length, 0)
  now += 13 * MIN
  timeouts[0]!.fn()
  assert.equal(runs, 1, 'изпълнение в слота')
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0]!.ms, 15 * MIN)
  handle.stop()
  assert.equal(intervals[0]!.cleared, true)

  const early = startAlignedInterval(() => {}, 15 * MIN, 3 * MIN, timers)
  early.stop()
  assert.equal(timeouts[1]!.cleared, true, 'stop() преди слота отменя чакането')

  const fast = startAlignedInterval(() => {}, 1_500, 0, timers)
  assert.equal(intervals[1]!.ms, 1_500, 'под 60 s -> обикновен setInterval (тестове/бърз режим)')
  assert.equal(timeouts.length, 2)
  fast.stop()
})

await check('[V8c] Job с intervalOffsetMs: интервалът тръгва в слота; stop() го отменя', async () => {
  const env = await createEnv()
  const timeouts: Array<{ fn: () => unknown; ms: number; cleared: boolean }> = []
  const intervals: Array<{ fn: () => unknown; ms: number; cleared: boolean }> = []
  const now = new Date(Date.UTC(2026, 11, 13, 10, 5, 0))
  const job = createCampaignCreditReconciliationJob({
    databaseFilePath: env.dbPath,
    campaignCreditStore: env.creditStore,
    now: () => now,
    intervalMs: 15 * MIN,
    intervalOffsetMs: 3 * MIN,
    initialDelayMs: 30_000,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t as unknown as ReturnType<typeof setTimeout> },
    clearTimeout: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t as unknown as ReturnType<typeof setInterval> },
    clearInterval: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
  })
  job.start()
  assert.deepEqual(timeouts.map((t) => t.ms).sort((a, b) => a - b), [30_000, 13 * MIN], 'първи tick след 30 s + изчакване до слота :18')
  assert.equal(intervals.length, 0, 'интервалът още не е създаден')
  assert.equal(job.getHealth().state, 'running')
  const align = timeouts.find((t) => t.ms === 13 * MIN)!
  await align.fn()
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0]!.ms, 15 * MIN)
  job.stop()
  assert.equal(intervals[0]!.cleared, true)

  const second = createCampaignCreditReconciliationJob({
    databaseFilePath: env.dbPath, campaignCreditStore: env.creditStore, now: () => now,
    intervalMs: 15 * MIN, intervalOffsetMs: 3 * MIN,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timeouts.push(t); return t as unknown as ReturnType<typeof setTimeout> },
    clearTimeout: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; intervals.push(t); return t as unknown as ReturnType<typeof setInterval> },
    clearInterval: (id) => { (id as unknown as { cleared: boolean }).cleared = true },
  })
  second.start()
  const pending = timeouts.filter((t) => !t.cleared && t.ms === 13 * MIN).at(-1)!
  second.stop()
  assert.equal(pending.cleared, true, 'stop() преди слота отменя чакането')
})

await check('[V8d] index.ts: интервали, слотове (никой в :41–:46, различни), pre-existing runner непроменен', async () => {
  const index = await readFile(resolve(serverRoot, 'src/index.ts'), 'utf8')
  const minutes = (name: string): number => {
    const match = new RegExp(`const ${name} = (\\d+) \\* 60 \\* 1000`).exec(index)
    assert.ok(match, `липсва константа ${name}`)
    return Number(match![1])
  }
  const jobs = [
    { name: 'reconciliation', every: minutes('CAMPAIGN_CREDIT_RECONCILIATION_INTERVAL_MS'), offset: minutes('CAMPAIGN_CREDIT_RECONCILIATION_SLOT_OFFSET_MS') },
    { name: 'archival', every: minutes('CAMPAIGN_ARCHIVAL_JOB_INTERVAL_MS'), offset: minutes('CAMPAIGN_ARCHIVAL_JOB_SLOT_OFFSET_MS') },
    { name: 'chat', every: minutes('CHAT_ATTACHMENT_CLEANUP_INTERVAL_MS'), offset: minutes('CHAT_ATTACHMENT_CLEANUP_SLOT_OFFSET_MS') },
    { name: 'support', every: minutes('CHAT_ATTACHMENT_CLEANUP_INTERVAL_MS'), offset: minutes('SUPPORT_ATTACHMENT_CLEANUP_SLOT_OFFSET_MS') },
    { name: 'topic', every: minutes('CHAT_ATTACHMENT_CLEANUP_INTERVAL_MS'), offset: minutes('TOPIC_ATTACHMENT_CLEANUP_SLOT_OFFSET_MS') },
  ]
  assert.deepEqual(jobs.map((j) => j.every), [15, 15, 60, 60, 60])
  const used = new Set<number>()
  for (const job of jobs) {
    for (let minute = job.offset; minute < 60 + job.offset; minute += job.every) {
      const m = minute % 60
      assert.ok(m < 41 || m > 46, `${job.name}: слот в :${m} пада в прозореца на backup-а (:41–:46)`)
      assert.ok(!used.has(m), `${job.name}: слотът :${m} се дели с друг job`)
      used.add(m)
    }
  }
  // Непроменени: support/topic наследяват интервала на chat (checkSupportOwnMessageDelete го пренаписва), runner-ът е 60 s.
  assert.ok(index.includes('const SUPPORT_ATTACHMENT_CLEANUP_INTERVAL_MS = CHAT_ATTACHMENT_CLEANUP_INTERVAL_MS'))
  assert.ok(index.includes('const TOPIC_ATTACHMENT_CLEANUP_INTERVAL_MS = CHAT_ATTACHMENT_CLEANUP_INTERVAL_MS'))
  assert.ok(/ADMIN_PROFILE_DELETION_RUNNER_INTERVAL_MS',\s*process\.env\.ADMIN_PROFILE_DELETION_RUNNER_INTERVAL_MS,\s*60 \* 1000,/.test(index))
  assert.ok(index.includes(`timedSetInterval('adminProfileDeletionRunner'`))
  assert.ok(index.includes('getCreditConfigFingerprint: () => campaignCreditStore.getCreditConfigFingerprint()'))
})

for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
if (failed > 0) process.exit(1)

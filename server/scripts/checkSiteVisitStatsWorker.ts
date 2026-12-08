/**
 * GET /api/admin/stats — статистиката за посещенията във worker_thread
 * (createSiteVisitStatsWorkerClient + siteVisitStatsWorkerThread) и индексът
 * idx_site_visitors_first_seen_at (20261208_001).
 *
 * Временна база през истинския migration runner (ensureServerDatabaseReady).
 * Проверява: идентичност worker ↔ siteVisitStore (вкл. точните граници),
 * обединяване на еквивалентни заявки, отделяне по ниво на достъп, ограничена
 * опашка, timeout (терминиране посред заявка → без висяща read транзакция /
 * блокиран checkpoint), срив и грешка на worker-а без синхронен fallback,
 * cooldown, idle спиране, shutdown, записи по време на четене, EXPLAIN.
 */
import { mkdir, mkdtemp, readdir, rm, cp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSiteVisitStore } from '../src/db/siteVisitStore.js'
import {
  createSiteVisitStatsWorkerClient,
  SiteVisitStatsUnavailableError,
  type SiteVisitStatsWorkerClient,
} from '../src/db/createSiteVisitStatsWorkerClient.js'
import { computeSiteVisitStatsBounds, SITE_VISIT_STATS_SQL } from '../src/db/siteVisitStatsQueries.js'
import { toSqliteUtc } from '../src/db/sofiaDayBounds.js'

let passed = 0
let failed = 0
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
async function expectReason(promise: Promise<unknown>, reason: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    assert(error instanceof SiteVisitStatsUnavailableError, `expected SiteVisitStatsUnavailableError, got ${String(error)}`)
    assert(error.reason === reason, `expected reason=${reason}, got ${error.reason}`)
    return
  }
  throw new Error(`expected rejection reason=${reason}, got success`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const serverDir = resolve(import.meta.dirname, '..')
const sourceMigrations = join(serverDir, 'database', 'migrations')
const root = await mkdtemp(join(tmpdir(), 'site-visit-stats-worker-'))
await mkdir(join(root, 'database', 'migrations'), { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
for (const name of (await readdir(sourceMigrations)).filter((n) => n.endsWith('.sql'))) {
  await cp(join(sourceMigrations, name), join(root, 'database', 'migrations', name))
}
const migration = await ensureServerDatabaseReady({ serverRootOverride: root })
const dbPath = migration.databaseFilePath
const clients: SiteVisitStatsWorkerClient[] = []
const track = (client: SiteVisitStatsWorkerClient) => (clients.push(client), client)

// ─── Seed: граници + обем ─────────────────────────────────────────────────────
const NOW = new Date('2026-12-08T10:15:30.400Z')
const B = computeSiteVisitStatsBounds(NOW)
const shift = (s: string, sec: number) => toSqliteUtc(new Date(new Date(s.replace(' ', 'T') + 'Z').getTime() + sec * 1000))
const raw = new DatabaseSync(dbPath)
raw.exec('PRAGMA journal_mode = WAL;')
const insV = raw.prepare(`INSERT INTO site_visitors (anonymous_visitor_id, first_seen_at, last_seen_at) VALUES (?, ?, ?)`)
const insE = raw.prepare(`INSERT INTO site_visit_events (page_view_id, anonymous_visitor_id, path, navigation_type, occurred_at, view_layout, is_entry) VALUES (?, ?, '/', ?, ?, ?, ?)`)
const EDGES = [
  B.todayStart, shift(B.todayStart, -1), B.tomorrowStart, shift(B.tomorrowStart, -1),
  B.yesterdayStart, shift(B.yesterdayStart, -1), B.last7Start, shift(B.last7Start, -1),
  B.last30Start, shift(B.last30Start, -1),
]
const visitorIds: string[] = []
let seedRandom = 7
const rnd = () => ((seedRandom = (seedRandom * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
raw.exec('BEGIN')
// Гранични посетители: first_seen_at и единствено събитие точно на границата.
for (const [i, at] of EDGES.entries()) {
  for (const layout of ['mobile', 'desktop', null] as const) {
    const id = randomUUID()
    insV.run(id, at, at)
    insE.run(randomUUID(), id, 'navigate', at, layout, layout === null ? 0 : 1)
    visitorIds.push(id)
  }
  // Не-UUID / главни букви (legacy) — броят се като всички останали.
  const legacy = `LEGACY-${i}`
  insV.run(legacy, at, at)
  insE.run(randomUUID(), legacy, 'reload', at, 'mobile', 1)
}
// Обем: 6000 посетители, ~200 хил. събития в 35 дни.
const POOL = 6000
for (let i = 0; i < POOL; i++) {
  const id = randomUUID()
  insV.run(id, toSqliteUtc(new Date(NOW.getTime() - rnd() * 60 * 86_400_000)), toSqliteUtc(NOW))
  visitorIds.push(id)
}
const startMs = NOW.getTime() - 35 * 86_400_000
for (let k = 0; k < 200_000; k++) {
  const at = toSqliteUtc(new Date(startMs + (k / 200_000) * 35 * 86_400_000))
  const entry = rnd() < 0.2 ? 1 : 0
  insE.run(randomUUID(), visitorIds[Math.floor(rnd() * visitorIds.length)]!, entry ? 'navigate' : 'spa', at, entry ? (rnd() < 0.6 ? 'mobile' : 'desktop') : null, entry)
}
raw.exec('COMMIT')
raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')

const store = await createSiteVisitStore(dbPath)
const expected = { visitors: store.getVisitorSummary(NOW), viewLayout: store.getViewLayoutSummary(NOW) }

console.log('\n[1] Идентичност worker ↔ siteVisitStore')
const main = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, idleShutdownMs: 0 }))
await check('[1.1] worker резултатът е идентичен с getVisitorSummary/getViewLayoutSummary (същият now)', async () => {
  const got = await main.compute({ now: NOW, accessScope: 'admin' })
  assert(JSON.stringify(got) === JSON.stringify(expected), `worker=${JSON.stringify(got)}\nstore=${JSON.stringify(expected)}`)
})
await check('[1.2] граничните стойности са включени точно по половин-отворените интервали', () => {
  // Сравнение с независимо преброяване в JS върху суровите редове.
  const rows = raw.prepare('SELECT anonymous_visitor_id AS v, occurred_at AS t FROM site_visit_events').all() as { v: string; t: string }[]
  const distinct = (pred: (t: string) => boolean) => new Set(rows.filter((r) => pred(r.t)).map((r) => r.v)).size
  const v = expected.visitors
  assert(v.today === distinct((t) => t >= B.todayStart && t < B.tomorrowStart), 'today')
  assert(v.yesterday === distinct((t) => t >= B.yesterdayStart && t < B.todayStart), 'yesterday')
  assert(v.last7days === distinct((t) => t >= B.last7Start), 'last7')
  assert(v.last30days === distinct((t) => t >= B.last30Start), 'last30')
  const firsts = raw.prepare('SELECT first_seen_at AS f FROM site_visitors').all() as { f: string }[]
  assert(v.newToday === firsts.filter((r) => r.f >= B.todayStart && r.f < B.tomorrowStart).length, 'newToday')
  assert(v.newYesterday === firsts.filter((r) => r.f >= B.yesterdayStart && r.f < B.todayStart).length, 'newYesterday')
})
await check('[1.3] различен now (друг ден) → резултатът пак съвпада със store', async () => {
  const other = new Date(NOW.getTime() - 3 * 86_400_000 + 4321)
  const got = await main.compute({ now: other, accessScope: 'admin' })
  const ref = { visitors: store.getVisitorSummary(other), viewLayout: store.getViewLayoutSummary(other) }
  assert(JSON.stringify(got) === JSON.stringify(ref), 'mismatch for other now')
})

console.log('\n[2] Обединяване и изолация по ниво на достъп')
await check('[2.1] 3 едновременни еквивалентни заявки → 1 изчисление, еднакъв резултат', async () => {
  const before = main.getDiagnostics()
  const results = await Promise.all([1, 2, 3].map(() => main.compute({ now: NOW, accessScope: 'admin' })))
  const after = main.getDiagnostics()
  assert(after.completed - before.completed === 1, `completed delta=${after.completed - before.completed}`)
  assert(after.deduplicated - before.deduplicated === 2, `deduplicated delta=${after.deduplicated - before.deduplicated}`)
  assert(results.every((r) => JSON.stringify(r) === JSON.stringify(expected)), 'results differ')
})
await check('[2.2] admin и subadmin едновременно → отделни изчисления (без споделяне)', async () => {
  const before = main.getDiagnostics()
  const [a, s] = await Promise.all([
    main.compute({ now: NOW, accessScope: 'admin' }),
    main.compute({ now: NOW, accessScope: 'subadmin' }),
  ])
  const after = main.getDiagnostics()
  assert(after.completed - before.completed === 2, `completed delta=${after.completed - before.completed}`)
  assert(after.deduplicated === before.deduplicated, 'must not deduplicate across access scopes')
  assert(a !== s, 'same object shared across scopes')
  assert(JSON.stringify(a) === JSON.stringify(s), 'data should still be equal')
})
await check('[2.3] различни секунди → не се обединяват (няма кеш)', async () => {
  const before = main.getDiagnostics()
  await Promise.all([main.compute({ now: NOW, accessScope: 'admin' }), main.compute({ now: new Date(NOW.getTime() + 1000), accessScope: 'admin' })])
  const after = main.getDiagnostics()
  assert(after.completed - before.completed === 2, `completed delta=${after.completed - before.completed}`)
  await main.compute({ now: NOW, accessScope: 'admin' })
  assert(main.getDiagnostics().completed - after.completed === 1, 'later identical request must recompute (no persistent cache)')
})

console.log('\n[3] Ограничена опашка')
await check('[3.1] maxPendingJobs=2 → 3-та и 4-та различна заявка се отказват веднага (busy)', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, maxPendingJobs: 2, idleShutdownMs: 0 }))
  const ps = [0, 1, 2, 3].map((i) => c.compute({ now: new Date(NOW.getTime() + i * 1000), accessScope: 'admin' }))
  const settled = await Promise.allSettled(ps)
  const busy = settled.filter((r) => r.status === 'rejected' && (r.reason as SiteVisitStatsUnavailableError).reason === 'busy').length
  const ok = settled.filter((r) => r.status === 'fulfilled').length
  assert(busy === 2 && ok === 2, `busy=${busy} ok=${ok}`)
  assert(c.getDiagnostics().spawned === 1, `spawned=${c.getDiagnostics().spawned} (един worker)`)
})

console.log('\n[4] Timeout посред заявка')
await check('[4.1] timeout → отказ, worker-ът се терминира, read транзакцията не остава висяща', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, jobTimeoutMs: 15_000, idleShutdownMs: 0, log: () => undefined }))
  await c.compute({ now: NOW, accessScope: 'admin' }) // загрят worker
  const ms = c.getDiagnostics().lastDurationMs ?? 0
  assert(ms > 20, `заявката е твърде бърза за теста (${ms.toFixed(1)} ms)`)
  // Задачата се изпраща след 'ready' → timeout-ът (¼ от измереното време)
  // настъпва посред самите SQL заявки, в отворената read транзакция.
  const t = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, jobTimeoutMs: Math.max(5, ms / 4), idleShutdownMs: 0, log: () => undefined }))
  await expectReason(t.compute({ now: NOW, accessScope: 'admin' }), 'timeout')
  await expectReason(t.compute({ now: new Date(NOW.getTime() + 1000), accessScope: 'admin' }), 'timeout')
  const d = t.getDiagnostics()
  assert(d.timeouts === 2 && d.spawned === 2, `timeouts=${d.timeouts} spawned=${d.spawned}`)
  await sleep(300)
  // Писач: checkpoint(TRUNCATE) трябва да мине без busy → няма висящ читател.
  const writer = new DatabaseSync(dbPath)
  try {
    writer.exec('PRAGMA busy_timeout = 2000;')
    writer.prepare(`INSERT INTO site_visit_events (page_view_id, anonymous_visitor_id, path, navigation_type, occurred_at) VALUES (?, ?, '/', 'spa', ?)`).run(randomUUID(), visitorIds[0]!, toSqliteUtc(NOW))
    const cp = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number }
    assert(cp.busy === 0 && cp.log === 0, `checkpoint busy=${cp.busy} log=${cp.log}`)
  } finally {
    writer.close()
  }
})
await check('[4.2] чакане в опашката над queueWaitTimeoutMs → timeout само за чакащата', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, queueWaitTimeoutMs: 15, idleShutdownMs: 0 }))
  // Стартирането на worker-а е по-дълго от 15 ms → загряващата заявка изтича
  // в опашката, но worker-ът довършва старта и остава готов.
  await expectReason(c.compute({ now: NOW, accessScope: 'admin' }), 'timeout')
  await sleep(1000)
  assert(c.getDiagnostics().workerAlive, 'worker not alive after warm-up')
  const first = c.compute({ now: NOW, accessScope: 'admin' })
  const second = c.compute({ now: new Date(NOW.getTime() + 1000), accessScope: 'admin' })
  const [firstResult, secondResult] = await Promise.allSettled([first, second])
  assert(firstResult.status === 'fulfilled', 'running job must complete')
  assert(secondResult.status === 'rejected' && (secondResult.reason as SiteVisitStatsUnavailableError).reason === 'timeout', 'queued job must time out')
})

console.log('\n[5] Отказ на worker-а (без синхронен fallback)')
const crashDir = await mkdtemp(join(tmpdir(), 'site-visit-stats-crash-'))
const crashWorker = join(crashDir, 'crash.mjs')
await writeFile(crashWorker, `import { parentPort } from 'node:worker_threads'\nparentPort.on('message', () => process.exit(3))\nparentPort.postMessage({ type: 'ready' })\n`)
await check('[5.1] неочакван exit посред задача → worker_failed за всички чакащи', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, workerEntryUrl: pathToFileURL(crashWorker), idleShutdownMs: 0, log: () => undefined }))
  const a = c.compute({ now: NOW, accessScope: 'admin' })
  const b = c.compute({ now: new Date(NOW.getTime() + 1000), accessScope: 'admin' })
  await expectReason(a, 'worker_failed')
  await expectReason(b, 'worker_failed')
  assert(!c.getDiagnostics().workerAlive, 'worker should be gone')
})
await check('[5.2] липсващ входен файл → worker_failed; след 3 поредни отказа → cooldown без нов worker', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, workerEntryUrl: pathToFileURL(join(crashDir, 'missing.mjs')), failureThreshold: 3, failureCooldownMs: 60_000, idleShutdownMs: 0, log: () => undefined }))
  for (let i = 0; i < 3; i++) await expectReason(c.compute({ now: new Date(NOW.getTime() + i * 1000), accessScope: 'admin' }), 'worker_failed')
  const spawned = c.getDiagnostics().spawned
  await expectReason(c.compute({ now: NOW, accessScope: 'admin' }), 'cooldown')
  assert(c.getDiagnostics().spawned === spawned, 'no new worker during cooldown')
})
await check('[5.3] база без таблиците → worker-ът не стартира (prepare) → worker_failed', async () => {
  const emptyDb = join(crashDir, 'empty.sqlite')
  const e = new DatabaseSync(emptyDb); e.exec('PRAGMA journal_mode = WAL; CREATE TABLE x (a);'); e.close()
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: emptyDb, idleShutdownMs: 0, log: () => undefined }))
  await expectReason(c.compute({ now: NOW, accessScope: 'admin' }), 'worker_failed')
})
await check('[5.4] SQL грешка по време на задача → query_failed само за нея, worker-ът остава жив', async () => {
  const smallDb = join(crashDir, 'small.sqlite')
  const s = new DatabaseSync(smallDb)
  s.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE site_visitors (anonymous_visitor_id TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL);
    CREATE TABLE site_visit_events (anonymous_visitor_id TEXT, occurred_at TEXT, view_layout TEXT, is_entry INTEGER);`)
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: smallDb, idleShutdownMs: 0, log: () => undefined }))
  await c.compute({ now: NOW, accessScope: 'admin' })
  s.exec('DROP TABLE site_visitors;')
  await expectReason(c.compute({ now: new Date(NOW.getTime() + 1000), accessScope: 'admin' }), 'query_failed')
  await expectReason(c.compute({ now: new Date(NOW.getTime() + 2000), accessScope: 'admin' }), 'query_failed')
  s.close()
  const d = c.getDiagnostics()
  assert(d.workerAlive && d.spawned === 1, `alive=${d.workerAlive} spawned=${d.spawned}`)
})

console.log('\n[6] Idle спиране и shutdown')
await check('[6.1] без задачи idleShutdownMs → worker-ът излиза; следваща заявка стартира нов', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, idleShutdownMs: 100 }))
  await c.compute({ now: NOW, accessScope: 'admin' })
  assert(c.getDiagnostics().workerAlive, 'alive after job')
  await sleep(400)
  assert(!c.getDiagnostics().workerAlive, 'still alive after idle')
  const got = await c.compute({ now: NOW, accessScope: 'admin' })
  assert(JSON.stringify(got) === JSON.stringify(expected) && c.getDiagnostics().spawned === 2, 'respawn')
})
await check('[6.2] shutdown → чакащите получават shutting_down, нови заявки се отказват', async () => {
  const c = track(createSiteVisitStatsWorkerClient({ databaseFilePath: dbPath, idleShutdownMs: 0 }))
  const pending = expectReason(c.compute({ now: NOW, accessScope: 'admin' }), 'shutting_down')
  await c.shutdown()
  await pending
  await expectReason(c.compute({ now: NOW, accessScope: 'admin' }), 'shutting_down')
  const d = c.getDiagnostics()
  assert(d.stopped && !d.workerAlive && !d.runningJob && d.queuedJobs === 0, JSON.stringify(d))
})

console.log('\n[7] Записи по време на четене')
await check('[7.1] recordPageView по време на изчисление — всички минават; резултатът е консистентен', async () => {
  let writes = 0
  let maxWriteMs = 0
  let stop = false
  const writer = (async () => {
    while (!stop) {
      const t = performance.now()
      const r = store.recordPageView({ pageViewId: randomUUID(), anonymousVisitorId: visitorIds[writes % visitorIds.length]!, profileId: null, path: '/', navigationType: 'spa', referrer: null, source: null, attributionReferrer: null, attributionSource: null, utm: { utmSource: null, utmMedium: null, utmCampaign: null, utmTerm: null, utmContent: null }, ipAddress: null, userAgent: null, viewLayout: null, isEntry: false, lastDeviceType: 'mobile', lastOsType: 'android' })
      maxWriteMs = Math.max(maxWriteMs, performance.now() - t)
      assert(r.ok && r.recorded, 'write not recorded')
      writes += 1
      await sleep(2)
    }
  })()
  const got = await main.compute({ now: new Date(), accessScope: 'admin' })
  stop = true
  await writer
  const v = got.visitors
  assert(v.last30days >= v.last7days && v.last7days >= v.today, `inconsistent ${JSON.stringify(v)}`)
  assert(writes > 0, 'no writes happened during compute')
  console.log(`      writes=${writes} max recordPageView=${maxWriteMs.toFixed(1)} ms`)
})

console.log('\n[8] Индекс 20261208_001')
await check('[8.1] индексът е създаден от runner-а и се ползва (покриващ range seek)', () => {
  const idx = raw.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_site_visitors_first_seen_at'`).get() as { sql: string } | undefined
  assert(idx?.sql.includes('first_seen_at'), 'index missing')
  const plan = (raw.prepare('EXPLAIN QUERY PLAN ' + SITE_VISIT_STATS_SQL.countNewInRange).all(B.todayStart, B.tomorrowStart) as { detail: string }[]).map((r) => r.detail).join(' | ')
  assert(plan.includes('idx_site_visitors_first_seen_at') && !plan.includes('SCAN site_visitors'), plan)
})
await check('[8.2] съществуващите индекси на site_visitors/site_visit_events са непроменени', () => {
  const names = (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('site_visitors', 'site_visit_events') AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name`).all() as { name: string }[]).map((r) => r.name)
  for (const n of ['idx_site_visitors_last_seen_at', 'idx_site_visitors_last_profile_id', 'idx_site_visit_events_occurred_at', 'idx_site_visit_events_visitor_time', 'idx_site_visit_events_profile_time', 'idx_site_visit_events_layout_entry_time', 'idx_site_visit_events_ip_profile']) {
    assert(names.includes(n), `missing ${n}`)
  }
})

// ─── [10] Жизнен цикъл: никога две живи нишки ─────────────────────────────────
// Фалшив worker (режимът е в databaseFilePath): тежък рекурсивен CTE в нативния
// SQLite — terminate() НЕ го прекъсва, точно като истинска дълга заявка.
console.log('\n[10] Жизнен цикъл — нов worker само след реалния exit на предишния')
const fakeWorker = join(crashDir, 'fake.mjs')
await writeFile(fakeWorker, `
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
const [, mode, msText] = String(workerData.databaseFilePath).split(':')
const ms = Number(msText ?? 0)
const mem = new DatabaseSync(':memory:')
const block = (d) => mem.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ' + Math.round(d * 6700) + ') SELECT count(*) AS n FROM c').get()
const counts = { mobile: 0, desktop: 0 }
const stats = (n) => ({ visitors: { today: n, yesterday: 0, last7days: 0, last30days: 0, newToday: 0, newYesterday: 0 }, viewLayout: { today: counts, yesterday: counts, last7days: counts, last30days: counts } })
if (mode === 'noready') { block(ms) } else { parentPort.postMessage({ type: 'ready' }) }
let staleTimer = null
parentPort.on('message', (m) => {
  if (m.type === 'close') {
    if (mode === 'ignoreclose') { staleTimer = setInterval(() => parentPort.postMessage({ type: 'result', jobId: 1, stats: stats(999), durationMs: 0, cpuMicros: 0 }), 10); return }
    parentPort.close(); return
  }
  if (m.type !== 'compute') return
  if (mode === 'throw') throw new Error('boom')
  if (mode === 'slow') block(ms)
  if (mode === 'stale') {
    parentPort.postMessage({ type: 'result', jobId: m.jobId - 1, stats: stats(111), durationMs: 0, cpuMicros: 0 })
    parentPort.postMessage({ type: 'result', jobId: m.jobId + 100, stats: stats(222), durationMs: 0, cpuMicros: 0 })
  }
  parentPort.postMessage({ type: 'result', jobId: m.jobId, stats: stats(m.jobId), durationMs: 0, cpuMicros: 0 })
})
`)
const fakeUrl = pathToFileURL(fakeWorker)
const fake = (mode: string, extra: Partial<Parameters<typeof createSiteVisitStatsWorkerClient>[0]> = {}) =>
  track(createSiteVisitStatsWorkerClient({ databaseFilePath: `fake:${mode}`, workerEntryUrl: fakeUrl, idleShutdownMs: 0, failureThreshold: 100, log: () => undefined, ...extra }))
const later = (i: number) => new Date(NOW.getTime() + i * 1000)

await check('[10.1] execution timeout посред нативна заявка → нов worker едва след exit; чакащата заявка се обслужва', async () => {
  const c = fake('slow:1500', { jobTimeoutMs: 100 })
  const first = expectReason(c.compute({ now: later(0), accessScope: 'admin' }), 'timeout')
  await first
  const second = c.compute({ now: later(1), accessScope: 'admin' }) // идва по време на терминирането
  await sleep(200)
  let d = c.getDiagnostics()
  assert(d.retiringWorker && d.spawned === 1 && d.liveThreads === 1, `during retire: ${JSON.stringify({ r: d.retiringWorker, s: d.spawned, l: d.liveThreads })}`)
  // Вторият worker също е 'slow' → и тя изтича, но едва след като е стартирала на нова нишка.
  await expectReason(second, 'timeout')
  d = c.getDiagnostics()
  assert(d.spawned === 2 && d.maxLiveThreads === 1, `spawned=${d.spawned} maxLive=${d.maxLiveThreads}`)
})
await check('[10.2] заявка по време на терминиране спазва queueWaitTimeoutMs (изходът е по-бавен)', async () => {
  const c = fake('slow:1500', { jobTimeoutMs: 100, queueWaitTimeoutMs: 300 })
  await expectReason(c.compute({ now: later(0), accessScope: 'admin' }), 'timeout')
  const t = performance.now()
  await expectReason(c.compute({ now: later(1), accessScope: 'admin' }), 'timeout')
  const waited = performance.now() - t
  const d = c.getDiagnostics()
  assert(waited < 1000 && d.spawned === 1, `waited=${waited.toFixed(0)} spawned=${d.spawned}`)
})
await check('[10.3] idle shutdown, worker-ът игнорира close → заявката чака force terminate; съобщенията на стария се игнорират', async () => {
  const c = fake('ignoreclose', { idleShutdownMs: 50, closeGraceMs: 400 })
  await c.compute({ now: later(0), accessScope: 'admin' })
  await sleep(120) // idle → retire(graceful); worker-ът праща „result“ на всеки 10 ms
  assert(c.getDiagnostics().retiringWorker, 'expected retiring worker')
  const got = await c.compute({ now: later(1), accessScope: 'admin' })
  const d = c.getDiagnostics()
  assert(got.visitors.today !== 999, 'stale result from retired worker was accepted')
  assert(d.spawned === 2 && d.maxLiveThreads === 1 && d.ignoredStaleMessages > 0, JSON.stringify({ s: d.spawned, m: d.maxLiveThreads, i: d.ignoredStaleMessages }))
})
await check('[10.4] startup timeout (нишката блокира в нативен код без ready) → нов worker едва след exit', async () => {
  const c = fake('noready:1500', { readyTimeoutMs: 400 })
  await expectReason(c.compute({ now: later(0), accessScope: 'admin' }), 'worker_failed')
  const next = expectReason(c.compute({ now: later(1), accessScope: 'admin' }), 'worker_failed')
  await sleep(100)
  const mid = c.getDiagnostics()
  assert(mid.retiringWorker && mid.spawned === 1, `mid: retiring=${mid.retiringWorker} spawned=${mid.spawned}`)
  await next
  assert(c.getDiagnostics().maxLiveThreads === 1, `maxLive=${c.getDiagnostics().maxLiveThreads}`)
})
await check('[10.5] error (throw в worker-а) и последователни откази → никога две нишки', async () => {
  const c = fake('throw')
  for (let i = 0; i < 4; i++) await expectReason(c.compute({ now: later(i), accessScope: 'admin' }), 'worker_failed')
  const d = c.getDiagnostics()
  assert(d.spawned === 4 && d.maxLiveThreads === 1, `spawned=${d.spawned} maxLive=${d.maxLiveThreads}`)
  const e = fake('throw', { failureThreshold: 2, failureCooldownMs: 60_000 })
  await expectReason(e.compute({ now: later(0), accessScope: 'admin' }), 'worker_failed')
  await expectReason(e.compute({ now: later(1), accessScope: 'admin' }), 'worker_failed')
  await expectReason(e.compute({ now: later(2), accessScope: 'admin' }), 'cooldown')
  assert(e.getDiagnostics().spawned === 2, 'cooldown must not spawn')
})
await check('[10.6] shutdown по време на терминиране → чака exit, не стартира нов, чакащите получават shutting_down', async () => {
  const c = fake('slow:1500', { jobTimeoutMs: 100 })
  await expectReason(c.compute({ now: later(0), accessScope: 'admin' }), 'timeout')
  const queued = expectReason(c.compute({ now: later(1), accessScope: 'admin' }), 'shutting_down')
  const t = performance.now()
  await c.shutdown()
  await queued
  const d = c.getDiagnostics()
  assert(d.spawned === 1 && d.liveThreads === 0 && !d.retiringWorker, JSON.stringify({ s: d.spawned, l: d.liveThreads, r: d.retiringWorker }))
  assert(performance.now() - t > 300, 'shutdown resolved before the native query finished')
  await expectReason(c.compute({ now: later(2), accessScope: 'admin' }), 'shutting_down')
})
await check('[10.7] остарели съобщения с чужд jobId се игнорират; резултатът е на текущата задача', async () => {
  const c = fake('stale')
  const r1 = await c.compute({ now: later(0), accessScope: 'admin' })
  const r2 = await c.compute({ now: later(1), accessScope: 'admin' })
  const d = c.getDiagnostics()
  assert(r1.visitors.today === 1 && r2.visitors.today === 2, `r1=${r1.visitors.today} r2=${r2.visitors.today}`)
  assert(d.ignoredStaleMessages >= 3, `ignored=${d.ignoredStaleMessages}`)
})
await check('[10.8] лимитът обхваща и обединените заявки (maxPendingRequests)', async () => {
  const c = fake('slow:300', { maxPendingJobs: 2, maxPendingRequests: 3 })
  const settled = await Promise.allSettled(Array.from({ length: 6 }, () => c.compute({ now: later(0), accessScope: 'admin' })))
  const ok = settled.filter((r) => r.status === 'fulfilled').length
  const busy = settled.filter((r) => r.status === 'rejected' && (r.reason as SiteVisitStatsUnavailableError).reason === 'busy').length
  const d = c.getDiagnostics()
  assert(ok === 3 && busy === 3 && d.completed === 1 && d.deduplicated === 2, JSON.stringify({ ok, busy, completed: d.completed, dedup: d.deduplicated }))
})

// ─── Освобождаване ────────────────────────────────────────────────────────────
for (const c of clients) await c.shutdown()
await check('[9.1] след shutdown всички стартирани нишки са излезли (exit), без задачи и таймери', () => {
  const live = clients.map((c) => c.getDiagnostics()).filter((d) => d.workerAlive || d.retiringWorker || d.liveThreads !== 0 || d.runningJob || d.queuedJobs !== 0 || d.pendingRequests !== 0)
  assert(live.length === 0, `threads not released: ${JSON.stringify(live)}`)
  console.log(`      нишки: стартирани=${clients.reduce((a, c) => a + c.getDiagnostics().spawned, 0)}, всички излезли`)
})
await check('[9.2] във всички сценарии никога не е имало повече от една жива нишка на клиент', () => {
  const over = clients.map((c) => c.getDiagnostics().maxLiveThreads).filter((m) => m > 1)
  assert(over.length === 0, `maxLiveThreads > 1: ${JSON.stringify(over)}`)
})
store.close()
raw.close()
await rm(crashDir, { recursive: true, force: true })
try { await rm(root, { recursive: true, force: true }) } catch { /* Windows: файлът може още да е отворен */ }

console.log(`\nPassed: ${passed}  Failed: ${failed}`)
if (failed > 0) process.exitCode = 1

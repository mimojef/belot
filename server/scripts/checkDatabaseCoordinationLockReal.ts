/**
 * Етап 9Д.7 — координационно заключване (отделна lock база до основната).
 *
 * Част A (модулът, реални процеси): BUSY между процеси, принудително
 * прекратяване, различни DB файлове, каноничен ключ, чакане/изтичане,
 * грешка при придобиване, повторно придобиване в същия процес.
 *
 * Част B (реален сървър в изолирано копие на src/dist/migrations):
 *  сървър срещу писач, писач срещу сървър, едновременен старт, принудително
 *  прекратяване и рестарт на сървъра, грешка при придобиване преди достъп до
 *  базата, read-only и backup съвместимост.
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, mkdirSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  acquireDatabaseCoordinationLock,
  DatabaseCoordinationLockError,
  getDatabaseCoordinationLockPath,
} from '../src/db/databaseCoordinationLock.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nDatabase coordination lock — real processes (Етап 9Д.7)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workRoot = await mkdtemp(join(tmpdir(), 'pika-coord-lock-'))
const holderScript = join(serverRoot, 'scripts/fixtures/coordinationLockHolder.ts')

type Holder = { child: ChildProcess; out: () => string; exited: Promise<number | null> }
function startHolder(dbFile: string, releaseAfterMs = 0): Promise<Holder> {
  const args = ['--import', 'tsx', holderScript, dbFile]
  if (releaseAfterMs > 0) args.push(`--release-after=${releaseAfterMs}`)
  const child = spawn(process.execPath, args, { cwd: serverRoot, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)))
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  return new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`holder не стартира: ${out}`)), 30_000)
    const poll = setInterval(() => {
      if (out.includes('HELD')) { clearTimeout(timer); clearInterval(poll); done({ child, out: () => out, exited }) }
    }, 20)
    child.once('exit', () => { if (!out.includes('HELD')) { clearTimeout(timer); clearInterval(poll); reject(new Error(`holder излезе: ${out}`)) } })
  })
}
async function killHard(holder: { child: ChildProcess; exited: Promise<number | null> }) {
  holder.child.kill('SIGKILL')
  await holder.exited
}
async function expectBusy(dbFile: string, waitMs = 0): Promise<DatabaseCoordinationLockError> {
  try {
    const handle = await acquireDatabaseCoordinationLock(dbFile, { waitMs })
    handle.release()
  } catch (error) {
    assert(error instanceof DatabaseCoordinationLockError, `очаквана DatabaseCoordinationLockError, получена ${String(error)}`)
    assert.equal(error.code, 'coordination_lock_busy', error.message)
    return error
  }
  throw new Error('очаквано BUSY, но заключването е придобито')
}
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

// ───────────────────────── Част A — модулът ─────────────────────────
console.log('Част A — модул, реални процеси')
const aDir = join(workRoot, 'a')
mkdirSync(join(aDir, 'data'), { recursive: true })
const mainA = join(aDir, 'data', 'belot-v2.sqlite')
{ const d = new DatabaseSync(mainA); d.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1);'); d.close() }

await check('A1 ключът е до базата и уникален за DB файла', () => {
  const p = getDatabaseCoordinationLockPath(mainA)
  assert(p.endsWith('belot-v2.sqlite.coordination.lock'), p)
  assert.equal(dirname(p), dirname(mainA.replace(/\\/g, '/')).replace(/\//g, process.platform === 'win32' ? '\\' : '/'))
  assert.notEqual(getDatabaseCoordinationLockPath(join(aDir, 'data', 'other.sqlite')), p)
})

const holderA = await startHolder(mainA)
await check('A2 втори процес получава BUSY (coordination_lock_busy) веднага', async () => {
  const started = Date.now()
  await expectBusy(mainA)
  assert(Date.now() - started < 1500, 'BUSY трябва да е веднага при waitMs=0')
})
await check('A3 каноничен ключ: относителен път, "..", символна връзка/junction → същото заключване', async () => {
  await expectBusy(relative(process.cwd(), mainA))
  await expectBusy(join(aDir, 'data', '..', 'data', 'belot-v2.sqlite'))
  const link = join(workRoot, 'link-to-data')
  symlinkSync(join(aDir, 'data'), link, process.platform === 'win32' ? 'junction' : 'dir')
  await expectBusy(join(link, 'belot-v2.sqlite'))
  if (process.platform === 'win32') await expectBusy(mainA.toUpperCase().replace(/^([A-Z]):/, (m) => m.toLowerCase()))
})
await check('A4 различни DB файлове (в същата и в друга директория) не си пречат', async () => {
  const sameDir = await acquireDatabaseCoordinationLock(join(aDir, 'data', 'other.sqlite'), { waitMs: 0 })
  const otherDirFile = join(workRoot, 'b', 'belot-v2.sqlite')
  const otherDir = await acquireDatabaseCoordinationLock(otherDirFile, { waitMs: 0, createDirectory: true })
  assert.notEqual(sameDir.lockFilePath, otherDir.lockFilePath)
  sameDir.release(); otherDir.release()
})
await check('A5 заключването не засяга основната база (четене, запис от друг процес, без -wal/-shm на lock файла)', () => {
  const before = sha(mainA)
  const reader = new DatabaseSync(mainA, { readOnly: true })
  assert.equal((reader.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number }).c, 1)
  reader.close()
  const writer = new DatabaseSync(mainA)
  writer.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE; INSERT INTO t VALUES (2); COMMIT;')
  writer.close()
  assert.notEqual(sha(mainA), before, 'основната база е записваема, докато координационното заключване се държи')
  const siblings = readdirSync(join(aDir, 'data')).filter((n) => n.startsWith('belot-v2.sqlite.coordination.lock'))
  assert(!siblings.some((n) => n.endsWith('-wal') || n.endsWith('-shm')), `lock базата не е в WAL: ${siblings.join(',')}`)
})
await check('A6 принудително прекратяване (SIGKILL) → заключването се освобождава от ОС веднага', async () => {
  await killHard(holderA)
  const handle = await acquireDatabaseCoordinationLock(mainA, { waitMs: 0 })
  handle.release()
})
await check('A7 повторно придобиване в същия процес → BUSY; след release — успех', async () => {
  const first = await acquireDatabaseCoordinationLock(mainA, { waitMs: 0 })
  await expectBusy(mainA)
  first.release()
  const again = await acquireDatabaseCoordinationLock(mainA, { waitMs: 0 })
  again.release()
})
await check('A8 асинхронно чакане: придобива се след release на другия процес, без да се блокира event loop', async () => {
  const holder = await startHolder(mainA, 1200)
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 20)
  const started = Date.now()
  const handle = await acquireDatabaseCoordinationLock(mainA, { waitMs: 10_000 })
  clearInterval(timer)
  const elapsed = Date.now() - started
  handle.release()
  await holder.exited
  assert(elapsed >= 600 && elapsed < 8000, `elapsed=${elapsed}`)
  assert(ticks >= 10, `event loop-ът е блокиран (ticks=${ticks})`)
})
await check('A9 изтичане на чакането → coordination_lock_busy след ≈waitMs', async () => {
  const holder = await startHolder(mainA)
  const started = Date.now()
  await expectBusy(mainA, 500)
  const elapsed = Date.now() - started
  assert(elapsed >= 450 && elapsed < 4000, `elapsed=${elapsed}`)
  await killHard(holder)
})
await check('A10 грешка при придобиване (не BUSY): lock пътят е директория → coordination_lock_error', async () => {
  const dir = join(workRoot, 'err')
  mkdirSync(dir, { recursive: true })
  const dbFile = join(dir, 'belot-v2.sqlite')
  mkdirSync(getDatabaseCoordinationLockPath(dbFile))
  await assert.rejects(acquireDatabaseCoordinationLock(dbFile, { waitMs: 5000 }), (error: unknown) =>
    error instanceof DatabaseCoordinationLockError && error.code === 'coordination_lock_error')
})
await check('A11 липсваща директория: скриптовете не я създават; сървърът (createDirectory) — да', async () => {
  const missing = join(workRoot, 'missing-dir', 'belot-v2.sqlite')
  await assert.rejects(acquireDatabaseCoordinationLock(missing, { waitMs: 0 }), (error: unknown) =>
    error instanceof DatabaseCoordinationLockError && error.code === 'coordination_lock_error')
  assert(!existsSync(dirname(missing)))
  const handle = await acquireDatabaseCoordinationLock(missing, { waitMs: 0, createDirectory: true })
  assert(existsSync(dirname(missing)))
  handle.release()
})

// ───────────────────────── Част B — реален сървър ─────────────────────────
console.log('\nЧаст B — реален сървър и реални административни скриптове')
const root = join(workRoot, 'srv')
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'scripts'), { recursive: true })
for (const script of [
  'tournamentBetaStatus', 'tournamentBetaEnable', 'tournamentBetaDisable', 'tournamentBetaPassword', 'make-admin',
  'backfillProfileVisitLinks', 'backfillPaymentMethodSnapshot', 'renameCatalogBotDisplayNames', 'reconcileLudoMatchWins',
  'lafcheRetentionCleanup', 'reconcileProfileDeletionLedger', 'backupDatabase', 'verifyProfileVisitLinks',
]) await cp(join(serverRoot, 'scripts', `${script}.ts`), join(serverDir, 'scripts', `${script}.ts`))
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
await symlink(join(serverRoot, '../node_modules'), join(root, 'node_modules'), linkType)
const dataDir = join(serverDir, 'database/data')
const dbFile = join(dataDir, 'belot-v2.sqlite')
const lockFile = getDatabaseCoordinationLockPath(join(serverDir, 'database/data/belot-v2.sqlite'), true)

const freePort = () => new Promise<number>((done, reject) => {
  const server = createServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})
type Srv = { child: ChildProcess; port: number; out: () => string; exited: Promise<number | null>; code: () => number | null | 'running' }
async function spawnServer(extraEnv: Record<string, string> = {}): Promise<Srv> {
  const port = await freePort()
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'coord-9d7-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...extraEnv },
  })
  let out = ''
  let code: number | null | 'running' = 'running'
  const exited = new Promise<number | null>((done) => child.once('exit', (c) => { code = c; done(c) }))
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  return { child, port, out: () => out, exited, code: () => code }
}
async function waitReady(srv: Srv, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (srv.code() !== 'running') throw new Error(`сървърът излезе (${srv.code()}): ${srv.out().slice(-2000)}`)
    try {
      const h = await fetch(`http://127.0.0.1:${srv.port}/health`).then((r) => r.json()) as { ok?: boolean; gameWorkerPool?: { state?: string }; gameWorkerLifecycle?: { state?: string } }
      if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return
    } catch { /* стартира */ }
    await sleep(150)
  }
  throw new Error(`startup timeout: ${srv.out().slice(-2000)}`)
}
async function startReady(extraEnv: Record<string, string> = {}): Promise<Srv> {
  const srv = await spawnServer(extraEnv)
  await waitReady(srv)
  return srv
}
async function kill(srv: Srv) {
  if (srv.code() === 'running') srv.child.kill('SIGKILL')
  await srv.exited
}

type RunResult = { code: number | null; out: string }
function runScript(script: string, args: string[] = [], env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join('scripts', script), ...args], {
      cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, STRIPE_SECRET_KEY: 'sk_test_coordination_check', ...env },
    })
    let out = ''
    child.stdout!.on('data', (c) => { out += c.toString() })
    child.stderr!.on('data', (c) => { out += c.toString() })
    child.once('exit', (code) => done({ code, out }))
  })
}
const REFUSED = (result: RunResult, label: string) => {
  assert.equal(result.code, 3, `${label}: очакван изход 3, получен ${result.code}\n${result.out.slice(-800)}`)
  assert(result.out.includes('ОТКАЗ') && result.out.includes('coordination_lock_busy'), `${label}: липсва отказ\n${result.out.slice(-800)}`)
}
const writers: Array<{ label: string; script: string; args: string[] }> = [
  { label: 'tournament:beta-enable', script: 'tournamentBetaEnable.ts', args: [] },
  { label: 'tournament:beta-disable', script: 'tournamentBetaDisable.ts', args: [] },
  { label: 'tournament:beta-password (отказ преди въпроса за парола)', script: 'tournamentBetaPassword.ts', args: [] },
  { label: 'make-admin --confirm', script: 'make-admin.ts', args: ['--email=nobody@example.test', '--confirm'] },
  { label: 'backfill:profile-visit-links --execute', script: 'backfillProfileVisitLinks.ts', args: ['--execute'] },
  { label: 'backfillPaymentMethodSnapshot --apply', script: 'backfillPaymentMethodSnapshot.ts', args: [`--server-root=${serverDir}`, '--apply'] },
  { label: 'renameCatalogBotDisplayNames --apply', script: 'renameCatalogBotDisplayNames.ts', args: [`--server-root=${serverDir}`, '--apply'] },
  { label: 'reconcileLudoMatchWins --apply', script: 'reconcileLudoMatchWins.ts', args: [`--db=${dbFile}`, '--apply'] },
  { label: 'lafcheRetentionCleanup --mode=apply', script: 'lafcheRetentionCleanup.ts', args: ['--mode=apply', '--confirm-destructive-backlog-cleanup'] },
  { label: 'lafcheRetentionCleanup dry-run (RW store-ове → със същия guard)', script: 'lafcheRetentionCleanup.ts', args: [] },
]

let server = await startReady()
await check('B1 сървърът придобива заключването при старт (лог + lock файл до базата)', () => {
  assert(server.out().includes('[db-coordination] заключването е придобито'), server.out().slice(-500))
  assert(existsSync(lockFile), lockFile)
})
await check('B2 сървър срещу писач: всичките 10 писачески режима отказват с изход 3', async () => {
  for (const writer of writers) REFUSED(await runScript(writer.script, writer.args), writer.label)
})
await check('B3 reconcile --apply: живата база → live_db_refused; копие със заето заключване → coordination_lock_busy', async () => {
  const live = await runScript('reconcileProfileDeletionLedger.ts', [`--db=${dbFile}`, '--ledger=none.jsonl', '--apply'])
  assert.equal(live.code, 2, live.out); assert(live.out.includes('live_db_refused'), live.out)
  const copy = join(workRoot, 'restore-copy', 'belot-v2.sqlite')
  await mkdir(dirname(copy), { recursive: true })
  const source = new DatabaseSync(dbFile, { readOnly: true })
  source.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`)
  source.close()
  const holder = await startHolder(copy)
  const busy = await runScript('reconcileProfileDeletionLedger.ts', [`--db=${copy}`, '--ledger=none.jsonl', '--apply'])
  assert.equal(busy.code, 2, busy.out); assert(busy.out.includes('coordination_lock_busy'), busy.out)
  await killHard(holder)
  const passedGuard = await runScript('reconcileProfileDeletionLedger.ts', [`--db=${copy}`, '--ledger=none.jsonl', '--apply'])
  assert.equal(passedGuard.code, 2, passedGuard.out); assert(passedGuard.out.includes('confirmation_required'), `след guard-а очаквах confirmation_required: ${passedGuard.out}`)
  // verify-only/report-only на живата база не се заключват (само четене)
  const readOnlyLive = await runScript('reconcileProfileDeletionLedger.ts', [`--db=${dbFile}`, '--ledger=none.jsonl', '--verify-only'])
  assert(!readOnlyLive.out.includes('coordination_lock') && !readOnlyLive.out.includes('live_db_refused'), readOnlyLive.out)
})
await check('B4 read-only и backup съвместимост при работещ сървър', async () => {
  const status = await runScript('tournamentBetaStatus.ts')
  assert.equal(status.code, 0, status.out); assert(status.out.includes('Tournament beta gate'), status.out)
  for (const [script, args] of [
    ['make-admin.ts', ['--email=nobody@example.test']],
    ['backfillProfileVisitLinks.ts', []],
    ['verifyProfileVisitLinks.ts', []],
    ['renameCatalogBotDisplayNames.ts', [`--server-root=${serverDir}`]],
    ['backfillPaymentMethodSnapshot.ts', [`--server-root=${serverDir}`]],
    ['reconcileLudoMatchWins.ts', [`--db=${dbFile}`]],
  ] as Array<[string, string[]]>) {
    const result = await runScript(script, args)
    assert(!result.out.includes('ОТКАЗ') && !result.out.includes('coordination_lock'), `${script} не трябва да е заключван: ${result.out.slice(-500)}`)
    assert(!/SQLITE_|ERR_SQLITE|database is locked|readonly database/i.test(result.out), `${script}: ${result.out.slice(-500)}`)
  }
  const reader = new DatabaseSync(dbFile, { readOnly: true })
  assert((reader.prepare('SELECT COUNT(*) AS c FROM server_migrations').get() as { c: number }).c > 0)
  const backupFile = join(workRoot, 'vacuum-into.sqlite')
  reader.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`)
  reader.close()
  const copy = new DatabaseSync(backupFile, { readOnly: true })
  assert.equal((copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok')
  copy.close()
  const backup = await runScript('backupDatabase.ts')
  assert.equal(backup.code, 0, backup.out); assert(backup.out.includes('Завършен') || backup.out.includes('SKIP'), backup.out)
})
await kill(server)
await check('B5 принудително прекратяване на сървъра → писач успява веднага (tournament:beta-disable)', async () => {
  const result = await runScript('tournamentBetaDisable.ts')
  assert.equal(result.code, 0, result.out); assert(result.out.includes('disabled'), result.out)
})
await check('B6 dry-run режимите са readOnly: основният DB файл не се променя (сървърът спрян)', async () => {
  const before = sha(dbFile)
  for (const [script, args] of [
    ['tournamentBetaStatus.ts', []],
    ['make-admin.ts', ['--email=nobody@example.test']],
    ['backfillProfileVisitLinks.ts', []],
    ['renameCatalogBotDisplayNames.ts', [`--server-root=${serverDir}`]],
    ['backfillPaymentMethodSnapshot.ts', [`--server-root=${serverDir}`]],
    ['reconcileLudoMatchWins.ts', [`--db=${dbFile}`]],
  ] as Array<[string, string[]]>) {
    const result = await runScript(script, args)
    assert(!result.out.includes('ОТКАЗ'), `${script}: ${result.out.slice(-300)}`)
  }
  assert.equal(sha(dbFile), before, 'dry-run е променил основния файл')
})
server = await startReady()
await check('B7 рестарт на сървъра: заключването е върнато → писачите пак отказват', async () => {
  REFUSED(await runScript('tournamentBetaDisable.ts'), 'след рестарт')
  REFUSED(await runScript('make-admin.ts', ['--email=nobody@example.test', '--confirm']), 'make-admin след рестарт')
})
await check('B8 втори сървър при работещ първи: изчаква и отказва, първият не е засегнат', async () => {
  const second = await spawnServer({ DATABASE_COORDINATION_WAIT_MS: '1500' })
  const started = Date.now()
  const code = await second.exited
  assert.notEqual(code, 0)
  assert(second.out().includes('СТАРТЪТ СЕ ОТКАЗВА') && second.out().includes('coordination_lock_busy'), second.out().slice(-600))
  assert(second.out().includes('изчаквам'), 'очаквах съобщение за чакане')
  assert(Date.now() - started >= 1200)
  await waitReady(server, 5000) // първият сървър не е засегнат
})
await kill(server)

await check('B9 писач държи заключването → сървърът чака и отказва ПРЕДИ миграции/достъп до базата', async () => {
  const freshRoot = join(serverDir, 'database/data')
  await rm(freshRoot, { recursive: true, force: true })
  const holder = await startHolder(dbFile)
  const srv = await spawnServer({ DATABASE_COORDINATION_WAIT_MS: '1500' })
  const code = await srv.exited
  assert.notEqual(code, 0)
  assert(srv.out().includes('СТАРТЪТ СЕ ОТКАЗВА') && srv.out().includes('coordination_lock_busy'), srv.out().slice(-600))
  assert(!existsSync(dbFile), 'основната база не трябва да е създадена/мигрирана, докато заключването не е придобито')
  await killHard(holder)
})
await check('B10 писач освобождава по време на чакането → сървърът стартира нормално', async () => {
  // Детерминистично: писачът се освобождава чак след като сървърът е съобщил, че чака.
  const holder = await startHolder(dbFile)
  const srv = await spawnServer({ DATABASE_COORDINATION_WAIT_MS: '20000' })
  try {
    const end = Date.now() + 90_000
    while (!srv.out().includes('изчаквам')) {
      if (srv.code() !== 'running' || Date.now() > end) throw new Error(`сървърът не съобщи чакане: ${srv.out().slice(-500)}`)
      await sleep(50)
    }
    assert(!existsSync(dbFile), 'по време на чакането основната база не се пипа')
    await killHard(holder)
    await waitReady(srv)
    assert(srv.out().includes('[db-coordination] заключването е придобито'))
    REFUSED(await runScript('tournamentBetaDisable.ts'), 'след чакания старт')
  } finally {
    await killHard(holder).catch(() => undefined)
    await kill(srv)
  }
})
await check('B11 грешка при придобиване (не BUSY): стартът се отказва, без fail-open и без достъп до базата', async () => {
  await rm(dataDir, { recursive: true, force: true })
  mkdirSync(lockFile, { recursive: true })
  const srv = await spawnServer({ DATABASE_COORDINATION_WAIT_MS: '1500' })
  const code = await srv.exited
  assert.notEqual(code, 0)
  assert(srv.out().includes('СТАРТЪТ СЕ ОТКАЗВА') && srv.out().includes('coordination_lock_error'), srv.out().slice(-600))
  assert(!existsSync(dbFile))
  await rm(lockFile, { recursive: true, force: true })
})
await check('B12 едновременен старт на два сървъра: точно един става готов, другият отказва', async () => {
  await rm(dataDir, { recursive: true, force: true })
  const [a, b] = await Promise.all([spawnServer({ DATABASE_COORDINATION_WAIT_MS: '2500' }), spawnServer({ DATABASE_COORDINATION_WAIT_MS: '2500' })])
  const outcomes = await Promise.allSettled([waitReady(a, 90_000), waitReady(b, 90_000)])
  const ready = outcomes.filter((o) => o.status === 'fulfilled').length
  const refused = [a, b].filter((s) => s.out().includes('СТАРТЪТ СЕ ОТКАЗВА'))
  assert.equal(ready, 1, `готови=${ready}\nA:${a.out().slice(-300)}\nB:${b.out().slice(-300)}`)
  assert.equal(refused.length, 1)
  await Promise.all([kill(a), kill(b)])
})

await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

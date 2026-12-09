/**
 * Етап 9Д.8 (допълнение) — fail-closed студен старт на защитата на регистъра на
 * изтриванията. Сървърът не слуша, докато няма първа НАДЕЖДНА оценка:
 *  - assess_failed / ledger_unreadable → асинхронно повторение с ограничен backoff,
 *    до 20 s (тук скъсено през PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS), после отказ;
 *  - оценка с установени блокирани профили е НАДЕЖДНА — старт без забавяне.
 *
 * U1–U4: функцията `awaitReliableProfileDeletionHistoryAssessment` (фалшив часовник).
 * C1–C6: реален сървър (src/index.ts) в изолирано копие; студен старт с начални
 *        SQLite fault правила (SQLITE_FAULT_INITIAL_RULES) и/или повреден регистър.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLudoE2eTestRegistrationHeaders, createLudoE2eTestVisitorId, enableDirectRegistrationInIsolatedDb, withLudoE2eRegistrationEnv } from './ludoE2eTestRegistration.js'
import { ensureProfileDeletionLedgerRecord } from '../src/db/profileDeletionLedger.js'
import {
  awaitReliableProfileDeletionHistoryAssessment,
  ProfileDeletionHistoryStartupError,
} from '../src/core/profileDeletionHistoryEnforcement.js'
import type { ProfileDeletionHistoryAssessment } from '../src/core/profileDeletionHistoryGuard.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nProfile deletion history — fail-closed cold start (Етап 9Д.8)\n')

const PASSWORD = 'ColdStart9d8Check!'
const SECRET = 'coldstart-9d8-secret-2026-1234567890abcdef'
const assessment = (reasons: string[], blocked: string[] = []): ProfileDeletionHistoryAssessment =>
  ({ verified: reasons.length === 0, restoreHold: false, reasons, blockedProfileIds: blocked, unreleasedRestoreIds: [] })

// ───────────────────────────── U — функцията ─────────────────────────────
console.log('U — awaitReliableProfileDeletionHistoryAssessment (фалшив часовник)')
function fakeClock() {
  let t = 0
  const sleeps: number[] = []
  return { now: () => t, sleeps, sleep: async (ms: number) => { sleeps.push(ms); t += ms } }
}
await check('U1 надеждна оценка (дори с установени блокирани профили, verified=false) → без забавяне и без повторение', async () => {
  const clock = fakeClock()
  let calls = 0
  const result = await awaitReliableProfileDeletionHistoryAssessment({ assess: () => { calls++; return assessment(['unreconciled_deletion:x'], ['p1']) }, ...clock })
  assert.equal(calls, 1); assert.deepEqual(clock.sleeps, []); assert.deepEqual(result.blockedProfileIds, ['p1'])
})
await check('U2 ненадеждна (assess_failed / ledger_unreadable) → асинхронно повторение с нарастващ ограничен backoff, успех при възстановяване', async () => {
  const clock = fakeClock()
  const outcomes = [assessment(['assess_failed:SQLITE_BUSY']), assessment(['ledger_unreadable']), assessment(['assess_failed:x']), assessment([])]
  let calls = 0; const retries: number[] = []; let beforeRetry = 0
  const result = await awaitReliableProfileDeletionHistoryAssessment({ assess: () => outcomes[calls++]!, beforeRetry: () => { beforeRetry++ }, onRetry: (i) => retries.push(i.attempt), ...clock })
  assert.equal(calls, 4); assert.deepEqual(clock.sleeps, [100, 200, 400]); assert.deepEqual(retries, [1, 2, 3]); assert.equal(beforeRetry, 3)
  assert.equal(result.verified, true)
})
await check('U3 изтичане на 20 s → ProfileDeletionHistoryStartupError с причината; backoff е ограничен до остатъка и до 2000 ms', async () => {
  const clock = fakeClock()
  await assert.rejects(
    awaitReliableProfileDeletionHistoryAssessment({ assess: () => assessment(['ledger_unreadable']), ...clock }),
    (error: unknown) => error instanceof ProfileDeletionHistoryStartupError && error.code === 'profile_deletion_history_unreliable' && error.lastReasons[0] === 'ledger_unreadable' && /20000 ms/.test(error.message),
  )
  assert(clock.sleeps.every((ms) => ms <= 2000), clock.sleeps.join(','))
  assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 20_000, 'общото изчакване е точно 20 s')
})
await check('U4 хвърляне от assess не се маскира (нетолерирана грешка остава фатална)', async () => {
  await assert.rejects(awaitReliableProfileDeletionHistoryAssessment({ assess: () => { throw new Error('boom') }, ...fakeClock() }), /boom/)
})

// ───────────────────────────── C — реален сървър ─────────────────────────────
console.log('\nC — реален сървър, студен старт')
const sourceServerRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workRoot = await mkdtemp(join(tmpdir(), 'pika-coldstart-9d8-'))
const root = join(workRoot, 'srv')
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(sourceServerRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const faultModule = join(root, 'sqliteFaultInjection.mjs')
await cp(join(sourceServerRoot, 'scripts/fixtures/sqliteFaultInjection.mjs'), faultModule)
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
await symlink(join(sourceServerRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
await symlink(join(sourceServerRoot, '../node_modules'), join(root, 'node_modules'), linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
const ledger = join(serverDir, 'database/deletion-ledger/profile-deletions.jsonl')
const port = await new Promise<number>((done, reject) => {
  const server = createServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})
type Srv = { child: ChildProcess; out: () => string; exited: Promise<number | null>; code: () => number | null | 'running' }
function spawnServer(extraEnv: Record<string, string> = {}): Srv {
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(faultModule).href, 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: withLudoE2eRegistrationEnv({ ...process.env, PORT: String(port), NODE_ENV: 'development',
      PROFILE_DELETION_HISTORY_INTERVAL_MS: '300', PROFILE_DELETION_LEDGER_PATH: ledger, PROFILE_DELETION_LEDGER_OFFSITE_REQUIRED: '0',
      PASSWORD_RESET_RATE_LIMIT_SECRET: SECRET, BELOT_GAME_WORKER_COUNT: '1', ...extraEnv }),
  })
  let out = ''
  let code: number | null | 'running' = 'running'
  const exited = new Promise<number | null>((done) => child.once('exit', (c) => { code = c; done(c) }))
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  return { child, out: () => out, exited, code: () => code }
}
async function waitReady(srv: Srv, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (srv.code() !== 'running') throw new Error(`сървърът излезе (${srv.code()}): ${srv.out().slice(-1500)}`)
    try {
      const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as { ok?: boolean; gameWorkerPool?: { state?: string }; gameWorkerLifecycle?: { state?: string } }
      if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return
    } catch { /* още не слуша */ }
    await sleep(150)
  }
  throw new Error(`startup timeout: ${srv.out().slice(-1500)}`)
}
const kill = async (srv: Srv) => { if (srv.code() === 'running') srv.child.kill('SIGKILL'); await srv.exited }
const listening = async () => { try { await fetch(`http://127.0.0.1:${port}/health`); return true } catch { return false } }
const me = async (cookie: string) => ((await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { Cookie: cookie } }).then((r) => r.json())) as { session: unknown }).session
const login = async (email: string) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD, rememberMe: false }) })
  return { status: res.status, body: await res.json() as { code?: string } }
}
async function register(label: string) {
  const runId = randomUUID()
  const email = `cs9d8-${label}-${runId.slice(0, 8)}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, label) },
    body: JSON.stringify({ email, displayName: `Cs${label}${runId.slice(0, 6)}`, password: PASSWORD, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, label) }) })
  const body = await res.json() as { session: { profile: { profileId: string } } }
  assert.equal(res.status, 200, JSON.stringify(body))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
const markDeleted = (profileId: string) => ensureProfileDeletionLedgerRecord(ledger, { v: 1, kind: 'request_deletion_decided', requestId: randomUUID(), profileId, recordedAt: new Date().toISOString() })
const GOOD_RULE = { sql: 'SELECT request_id FROM profile_deletion_requests WHERE db_deleted_at IS NOT NULL', errcode: 5, errstr: 'database is locked', methods: ['all'] }
const RETRY_LINE = 'първата оценка не е надеждна'

// Подготовка: два профила, регистърът доказва изтриване на първия (restore без reconcile).
let first = spawnServer()
await waitReady(first)
await enableDirectRegistrationInIsolatedDb(dbFile)
const victim = await register('victim')
const bystander = await register('bystander')
await kill(first)
markDeleted(victim.profileId)
const goodLedger = readFileSync(ledger, 'utf8')

await check('C1 assess_failed при студен старт, без възстановяване: отказ след изчакването, никога не слуша, ясно съобщение', async () => {
  const srv = spawnServer({ PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS: '1500', SQLITE_FAULT_INITIAL_RULES: JSON.stringify([GOOD_RULE]) })
  const code = await srv.exited
  assert.notEqual(code, 0)
  const out = srv.out()
  assert(out.includes('[profile-deletion-history] СТАРТЪТ СЕ ОТКАЗВА') && out.includes('profile_deletion_history_unreliable') && out.includes('assess_failed'), out.slice(-800))
  assert(out.includes(RETRY_LINE), 'очаквах повторения')
  assert(!/is running at/.test(out) && !(await listening()), 'сървърът не бива да слуша')
})
await check('C2 ledger_unreadable при студен старт, без поправка: отказ след изчакването, никога не слуша', async () => {
  appendFileSync(ledger, '{ not json }\n')
  const srv = spawnServer({ PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS: '1500' })
  const code = await srv.exited
  assert.notEqual(code, 0)
  const out = srv.out()
  assert(out.includes('СТАРТЪТ СЕ ОТКАЗВА') && out.includes('ledger_unreadable'), out.slice(-800))
  assert(!/is running at/.test(out) && !(await listening()))
  writeFileSync(ledger, goodLedger)
})
await check('C3 assess_failed, възстановяване в рамките на чакането: стартът продължава; блокът важи от първата заявка (преди слушане)', async () => {
  const srv = spawnServer({ SQLITE_FAULT_INITIAL_RULES: JSON.stringify([{ ...GOOD_RULE, remaining: 4 }]) })
  try {
    await waitReady(srv)
    const out = srv.out()
    const retries = out.split(RETRY_LINE).length - 1
    assert(retries >= 3 && retries <= 4, `повторения=${retries}`)
    assert(out.lastIndexOf(RETRY_LINE) < out.indexOf('is running at'), 'повторенията трябва да предхождат слушането')
    assert.equal(await me(victim.cookie), null, 'блокиран профил — стара сесия отказана веднага')
    assert.equal((await login(victim.email)).status, 403)
    assert(await me(bystander.cookie), 'другите профили са непокътнати')
  } finally { await kill(srv) }
})
await check('C4 ledger_unreadable, поправка в рамките на чакането: стартът продължава; блокът важи от първата заявка', async () => {
  appendFileSync(ledger, '{ not json }\n')
  const srv = spawnServer({ PROFILE_DELETION_HISTORY_STARTUP_WAIT_MS: '20000' })
  try {
    const end = Date.now() + 90_000
    while (!srv.out().includes(RETRY_LINE)) {
      if (srv.code() !== 'running' || Date.now() > end) throw new Error(`няма повторение: ${srv.out().slice(-500)}`)
      await sleep(50)
    }
    assert(!(await listening()), 'докато чака, сървърът не слуша')
    writeFileSync(ledger, goodLedger) // операторът поправя регистъра
    await waitReady(srv)
    assert.equal(await me(victim.cookie), null)
    assert.equal((await login(victim.email)).status, 403)
  } finally { await kill(srv) }
})
await check('C5 нормален старт с блокиран профил (надеждна оценка с установен блок, verified=false): без повторения и без забавяне; блокът важи веднага', async () => {
  const srv = spawnServer()
  try {
    await waitReady(srv)
    const out = srv.out()
    assert(!out.includes(RETRY_LINE), 'не трябва да има повторения')
    assert(out.includes('[profile-deletion-history] verified=false') && out.includes('unreconciled_deletion'), out.slice(-600))
    assert.equal(await me(victim.cookie), null)
    assert.equal((await login(victim.email)).status, 403)
  } finally { await kill(srv) }
})
await check('C6 нормален старт без блокирани профили: без повторения; достъпът е непокътнат', async () => {
  writeFileSync(ledger, goodLedger.split('\n').filter((line) => !line.includes(victim.profileId)).join('\n'))
  const srv = spawnServer()
  try {
    await waitReady(srv)
    assert(!srv.out().includes(RETRY_LINE))
    // (сесиите на профила вече са отнети от предишните стартове — достъпът се проверява с нов вход)
    assert.equal((await login(victim.email)).status, 200, 'без доказателство в регистъра входът не е блокиран')
  } finally { await kill(srv) }
})

await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

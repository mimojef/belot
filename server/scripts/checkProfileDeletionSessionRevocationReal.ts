/**
 * Етап 9Д.8 — надеждно отнемане на сесиите на профили, които регистърът доказва
 * като изтрити (profileDeletionHistoryGuard → revokeAllSessionsForProfile).
 *
 * Част A (в процеса, реални authStore + history guard + регистър + SQLite fault
 * injection на УПДЕЙТА за отнемане на сесиите):
 *  [L1–L3] ВЪЗПРОИЗВЕЖДА РИСКА със старата последователност на index.ts (HEAD
 *          f994634e, копирана дословно като `legacyRefresh`): профилът се маркира
 *          ПРЕДИ отнемането; при неуспех сесията остава валидна и нов опит няма;
 *          при неясна оценка блокът се сваля и входът се отваря.
 *  [F1–F8] новият enforcer: блок веднага (getSession/touchSession), автоматично
 *          довършване, идемпотентност, неясна оценка, нетолерирана грешка,
 *          няколко профила, рестарт.
 * Част B (реален сървър, SQLite fault по IPC): същите гаранции през HTTP и
 *  WebSocket, довършване без рестарт, възстановяване след рестарт (kill -9).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createAuthStore } from '../src/db/authStore.js'
import { createProfileDeletionHistoryGuard, type ProfileDeletionHistoryAssessment } from '../src/core/profileDeletionHistoryGuard.js'
import { createProfileDeletionHistoryEnforcer } from '../src/core/profileDeletionHistoryEnforcement.js'
import { ensureProfileDeletionLedgerRecord } from '../src/db/profileDeletionLedger.js'
import { createLudoE2eTestRegistrationHeaders, createLudoE2eTestVisitorId, enableDirectRegistrationInIsolatedDb, withLudoE2eRegistrationEnv } from './ludoE2eTestRegistration.js'
import { addSqliteFault, clearSqliteFaults, installSqliteFaultInjection } from './fixtures/sqliteFaultInjection.mjs'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nProfile deletion history → session revocation (Етап 9Д.8)\n')

const PASSWORD = 'Revoke9d8Check!'
const SECRET = 'revocation-9d8-secret-2026-1234567890abcdef'
const sourceServerRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workRoot = await mkdtemp(join(tmpdir(), 'pika-revoke-9d8-'))

// ───────────────────────────── Част A ─────────────────────────────
console.log('Част A — authStore + guard + регистър (в процеса)')
const aRoot = join(workRoot, 'a')
await mkdir(join(aRoot, 'database', 'migrations'), { recursive: true })
for (const entry of await readdir(join(sourceServerRoot, 'database', 'migrations'), { withFileTypes: true })) {
  if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') await cp(join(sourceServerRoot, 'database', 'migrations', entry.name), join(aRoot, 'database', 'migrations', entry.name))
}
const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: aRoot })
installSqliteFaultInjection()
const progressStore = await createPlayerProgressStore(databaseFilePath)

const legacySet = new Set<string>()
let newBlockEnabled = false
const enforcerHolder: { current: ReturnType<typeof createProfileDeletionHistoryEnforcer> | null } = { current: null }
const authStore = await createAuthStore(databaseFilePath, progressStore, {
  registrationVerificationCodeSecret: SECRET,
  getRegistrationVerificationMode: () => 'direct',
  // Същата връзка като index.ts: login gate-ът ползва блока по историята.
  isProfileScheduledForAdminDeletion: (profileId) => legacySet.has(profileId) || enforcerHolder.current?.isBlocked(profileId) === true,
  isProfileBlockedByDeletionHistory: (profileId) => newBlockEnabled && enforcerHolder.current?.isBlocked(profileId) === true,
})
const ledgerPath = join(aRoot, 'database', 'deletion-ledger', 'profile-deletions.jsonl')
const guard = await createProfileDeletionHistoryGuard({ databaseFilePath, ledgerPath, offsiteRequired: false })
guard.initialize()
const rawDb = new DatabaseSync(databaseFilePath, { open: true })
rawDb.exec('PRAGMA busy_timeout = 5000;')

type User = { profileId: string; email: string; token: string }
let counter = 0
function registerAndLogin(label: string): User {
  counter += 1
  const email = `rev-${label}-${counter}@example.test`
  const reg = authStore.register({ email, password: PASSWORD, displayName: `Rev${label}${counter}`, gender: 'male', visitorId: randomUUID() })
  if (!reg.ok || reg.mode !== 'direct') throw new Error(`регистрация: ${JSON.stringify(reg)}`)
  const login = authStore.login({ email, password: PASSWORD, rememberMe: false }) as { ok: boolean; sessionToken?: string }
  if (!login.ok || !login.sessionToken) throw new Error('вход')
  return { profileId: reg.session.profile.profileId as string, email, token: login.sessionToken }
}
const activeSessions = (profileId: string) => Number((rawDb.prepare('SELECT COUNT(*) AS c FROM account_sessions WHERE profile_id = ? AND revoked_at IS NULL').get(profileId) as { c: number }).c)
const markDeleted = (user: User) => ensureProfileDeletionLedgerRecord(ledgerPath, { v: 1, kind: 'request_deletion_decided', requestId: randomUUID(), profileId: user.profileId, recordedAt: new Date().toISOString() })
const loginResult = (user: User) => authStore.login({ email: user.email, password: PASSWORD, rememberMe: false }) as { ok: boolean; code?: string }
const REVOKE_FAULT_SQL = 'UPDATE account_sessions\\s+SET revoked_at = CURRENT_TIMESTAMP\\s+WHERE profile_id'
const injectRevokeBusy = () => addSqliteFault({ id: 'revoke-busy', sql: new RegExp(REVOKE_FAULT_SQL), errcode: 5, errstr: 'database is locked', methods: ['run'] })
const sessionSnapshot = (user: User) => authStore.getSession(user.token)

// Старата последователност от index.ts (HEAD f994634e), дословно по логика.
function legacyRefresh(assessment: ProfileDeletionHistoryAssessment, closeCalls: string[]): void {
  for (const profileId of assessment.blockedProfileIds) {
    if (legacySet.has(profileId)) continue
    legacySet.add(profileId)
    authStore.revokeAllSessionsForProfile(profileId)
    try { closeCalls.push(profileId) } catch { /* няма връзки */ }
  }
  for (const profileId of [...legacySet]) {
    if (!assessment.blockedProfileIds.includes(profileId)) legacySet.delete(profileId)
  }
}
const assessReal = () => guard.assess()

const legacyUser = registerAndLogin('legacy')
markDeleted(legacyUser)
await check('L0 контрола: регистърът доказва изтриване → профилът е в blockedProfileIds; сесията е валидна', () => {
  assert(assessReal().blockedProfileIds.includes(legacyUser.profileId))
  assert(sessionSnapshot(legacyUser) !== null)
})
await check('L1 РИСК: неуспешно отнемане → профилът е „блокиран“, но старата сесия остава ВАЛИДНА (HTTP/WS)', () => {
  injectRevokeBusy()
  assert.throws(() => legacyRefresh(assessReal(), []), /database is locked/)
  assert(legacySet.has(legacyUser.profileId), 'профилът е вече в множеството')
  assert.equal(loginResult(legacyUser).code, 'PROFILE_DELETION_SCHEDULED', 'новият вход е блокиран')
  assert(sessionSnapshot(legacyUser) !== null, 'старата сесия продължава да минава през getSession()')
  assert(authStore.touchSession(legacyUser.token).session !== null, 'и през touchSession() (HTTP)')
  assert(activeSessions(legacyUser.profileId) > 0)
})
await check('L2 РИСК: няма нов опит — след освобождаване на базата сесията остава валидна завинаги', () => {
  clearSqliteFaults()
  for (let cycle = 0; cycle < 3; cycle++) legacyRefresh(assessReal(), [])
  assert(activeSessions(legacyUser.profileId) > 0, 'сесията никога не се отнема')
  assert(sessionSnapshot(legacyUser) !== null)
})
await check('L3 РИСК: неясна оценка (нечетим регистър/грешка) сваля блока → входът се отваря за профил, доказан като изтрит', () => {
  const second = registerAndLogin('legacy2')
  markDeleted(second)
  legacyRefresh(assessReal(), []) // отнемането успява
  assert.equal(activeSessions(second.profileId), 0)
  assert.equal(loginResult(second).code, 'PROFILE_DELETION_SCHEDULED')
  legacyRefresh({ verified: false, restoreHold: true, reasons: ['assess_failed:SQLITE_BUSY'], blockedProfileIds: [], unreleasedRestoreIds: [] }, [])
  assert.equal(loginResult(second).ok, true, 'старият код отваря входа при assess_failed')
})

// ── Нов enforcer ──
const closeCalls: string[] = []
let tolerated = 0
let successes = 0
const makeEnforcer = () => createProfileDeletionHistoryEnforcer({
  revokeSessions: (profileId) => authStore.revokeAllSessionsForProfile(profileId),
  closeConnections: (profileId) => { closeCalls.push(profileId) },
  tolerateRevokeError: (error) => { const ok = (error as { errcode?: number }).errcode === 5 || (error as { errcode?: number }).errcode === 10; if (ok) tolerated++; return ok },
  onRevokeSucceeded: () => { successes++ },
})
let enforcer = makeEnforcer()
enforcerHolder.current = enforcer
newBlockEnabled = true
// Оценките на пълния guard включват и legacy профилите от L1–L3 → ползваме собствени.
const only = (...users: User[]): ProfileDeletionHistoryAssessment => ({ verified: false, restoreHold: false, reasons: [], blockedProfileIds: users.map((u) => u.profileId), unreleasedRestoreIds: [] })

const f = registerAndLogin('fix')
markDeleted(f)
await check('F1 неуспешно отнемане: достъпът е блокиран ВЕДНАГА (getSession/touchSession/вход), без хвърляне; сесията в базата още е активна', () => {
  assert(assessReal().blockedProfileIds.includes(f.profileId), 'реалният guard я доказва като изтрита')
  injectRevokeBusy()
  enforcer.apply(only(f))
  assert(enforcer.isBlocked(f.profileId))
  assert.equal(sessionSnapshot(f), null)
  assert.equal(authStore.touchSession(f.token).session, null)
  assert.equal(loginResult(f).code, 'PROFILE_DELETION_SCHEDULED')
  assert(activeSessions(f.profileId) > 0, 'UPDATE-ът реално е пропаднал')
  assert.deepEqual(enforcer.pendingRevocations(), [f.profileId])
  assert.equal(tolerated, 1)
  assert(closeCalls.includes(f.profileId))
})
await check('F2 автоматично довършване: следващият цикъл отнема сесиите; идемпотентно при повторение', () => {
  clearSqliteFaults()
  enforcer.apply(only(f))
  assert.equal(activeSessions(f.profileId), 0)
  assert.deepEqual(enforcer.pendingRevocations(), [])
  const closesBefore = closeCalls.length
  for (let i = 0; i < 3; i++) enforcer.apply(only(f))
  assert.equal(activeSessions(f.profileId), 0)
  assert.equal(closeCalls.length, closesBefore, 'повторните цикли не затварят връзки отново')
  assert.equal(sessionSnapshot(f), null)
  assert(successes >= 1)
})
await check('F3 неясна оценка (assess_failed / ledger_unreadable) НЕ сваля блока; пълноценна оценка без профила го сваля', () => {
  const g = registerAndLogin('amb')
  enforcer.apply(only(g))
  assert.equal(sessionSnapshot(g), null)
  for (const reasons of [['assess_failed:SQLITE_BUSY'], ['ledger_unreadable']]) {
    enforcer.apply({ verified: false, restoreHold: true, reasons, blockedProfileIds: [], unreleasedRestoreIds: [] })
    assert(enforcer.isBlocked(g.profileId), `блокът е свален при ${reasons[0]}`)
    assert.equal(loginResult(g).code, 'PROFILE_DELETION_SCHEDULED')
  }
  enforcer.apply({ verified: true, restoreHold: false, reasons: [], blockedProfileIds: [], unreleasedRestoreIds: [] })
  assert(!enforcer.isBlocked(g.profileId), 'пълноценна оценка (след reconcile) връща достъпа')
  assert.equal(loginResult(g).ok, true)
})
await check('F4 нетолерирана грешка (не-BUSY) се хвърля нагоре (fail-closed като досега), блокът остава', () => {
  const h = registerAndLogin('fatal')
  addSqliteFault({ id: 'revoke-fatal', sql: new RegExp(REVOKE_FAULT_SQL), errcode: 1, errstr: 'SQL logic error', methods: ['run'] })
  assert.throws(() => enforcer.apply(only(h)), /SQL logic error/)
  assert(enforcer.isBlocked(h.profileId))
  assert.equal(sessionSnapshot(h), null)
  clearSqliteFaults()
  enforcer.apply(only(h))
  assert.equal(activeSessions(h.profileId), 0)
})
await check('F5 няколко профила при BUSY: всички са блокирани веднага и се довършват заедно', () => {
  const users = [registerAndLogin('m1'), registerAndLogin('m2'), registerAndLogin('m3')]
  injectRevokeBusy()
  enforcer.apply(only(...users))
  for (const user of users) { assert.equal(sessionSnapshot(user), null); assert(activeSessions(user.profileId) > 0) }
  assert.equal(enforcer.pendingRevocations().length, 3)
  clearSqliteFaults()
  enforcer.apply(only(...users))
  for (const user of users) assert.equal(activeSessions(user.profileId), 0)
  assert.equal(enforcer.pendingRevocations().length, 0)
})
await check('F6 рестарт: нова инстанция + реална оценка от базата и регистъра → блок веднага, сесиите се отнемат', () => {
  const r = registerAndLogin('restart')
  markDeleted(r)
  injectRevokeBusy()
  enforcer.apply({ ...assessReal(), blockedProfileIds: [r.profileId] })
  assert(activeSessions(r.profileId) > 0, 'преди „срива“ сесията е още активна в базата')
  // „срив“: паметта се губи
  enforcer = makeEnforcer(); enforcerHolder.current = enforcer
  assert.equal(sessionSnapshot(r) !== null, true, 'докато оценката не е приложена, нищо допълнително не се блокира (както при празно множество)')
  clearSqliteFaults()
  const assessment = assessReal()
  assert(assessment.blockedProfileIds.includes(r.profileId))
  enforcer.apply(assessment)
  assert.equal(sessionSnapshot(r), null)
  assert.equal(activeSessions(r.profileId), 0)
})
await check('F7 не засяга други профили (не-блокиран профил запазва сесията си)', () => {
  const ok = registerAndLogin('bystander')
  const bad = registerAndLogin('target')
  enforcer.apply(only(bad))
  assert(sessionSnapshot(ok) !== null)
  assert(activeSessions(ok.profileId) > 0)
  assert.equal(sessionSnapshot(bad), null)
})
rawDb.close(); guard.close()
clearSqliteFaults()

// ───────────────────────────── Част B ─────────────────────────────
console.log('\nЧаст B — реален сървър (HTTP + WebSocket, fault по IPC)')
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
const serverLedger = join(serverDir, 'database/deletion-ledger/profile-deletions.jsonl')
const readDb = <T>(fn: (database: DatabaseSync) => T): T => {
  const database = new DatabaseSync(dbFile)
  try { database.exec('PRAGMA busy_timeout = 5000'); return fn(database) } finally { database.close() }
}
const port = await new Promise<number>((done, reject) => {
  const server = createServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})

let child: ChildProcess | null = null
let out = ''
let exitCode: number | null | 'running' = 'running'
async function start() {
  exitCode = 'running'
  child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(faultModule).href, 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: withLudoE2eRegistrationEnv({ ...process.env, PORT: String(port), NODE_ENV: 'development', SQLITE_FAULT_INJECTION_IPC: '1',
      PROFILE_DELETION_HISTORY_INTERVAL_MS: '300', PROFILE_DELETION_LEDGER_PATH: serverLedger, PROFILE_DELETION_LEDGER_OFFSITE_REQUIRED: '0',
      PASSWORD_RESET_RATE_LIMIT_SECRET: SECRET, BELOT_GAME_WORKER_COUNT: '1' }),
  })
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  child.once('exit', (code) => { exitCode = code })
  for (let attempt = 0; attempt < 800; attempt++) {
    if (exitCode !== 'running') throw new Error(`server exited: ${out.slice(-3000)}`)
    try { const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return } catch { /* starting */ }
    await sleep(150)
  }
  throw new Error(`startup timeout: ${out.slice(-3000)}`)
}
async function killServer() {
  if (child && exitCode === 'running') { const done = new Promise((r) => child!.once('exit', r)); child.kill('SIGKILL'); await done }
}
let ipcSeq = 0
function fault(action: 'add' | 'clear', rule?: { sql: string; errcode: number; errstr: string; remaining?: number; methods?: string[] }): Promise<any> {
  const id = ++ipcSeq
  return new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error('ipc timeout')), 10_000)
    const onMessage = (m: any) => { if (m?.kind === 'sqlite-fault-ack' && m.id === id) { clearTimeout(timer); child!.off('message', onMessage); done(m) } }
    child!.on('message', onMessage)
    child!.send({ kind: 'sqlite-fault', action, id, rule: rule && { ...rule, id: `r${id}` } })
  })
}
const base = () => `http://127.0.0.1:${port}`
async function until<T>(label: string, fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 25_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = await fn(); if (v) return v as T; await sleep(50) }
  throw new Error(`timeout: ${label}`)
}
type Reg = { cookie: string; profileId: string; email: string }
async function register(label: string): Promise<Reg> {
  const runId = randomUUID()
  const email = `s9d8-${label}-${runId.slice(0, 8)}@example.test`
  const res = await fetch(`${base()}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, label) },
    body: JSON.stringify({ email, displayName: `S9${label}${runId.slice(0, 6)}`, password: PASSWORD, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, label) }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
const meSession = async (cookie: string) => ((await fetch(`${base()}/api/auth/me`, { headers: { Cookie: cookie } }).then((r) => r.json())) as any).session
const httpLogin = async (email: string) => {
  const res = await fetch(`${base()}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD, rememberMe: false }) })
  return { status: res.status, body: await res.json() as any }
}
type Client = { ws: WebSocket; frames: any[]; opened: boolean; closed: boolean }
function connect(cookie: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const c: Client = { ws, frames: [], opened: false, closed: false }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
  ws.on('open', () => { c.opened = true })
  ws.on('close', () => { c.closed = true })
  ws.on('error', () => { c.closed = true })
  return new Promise((done) => { ws.once('open', () => done(c)); ws.once('close', () => done(c)); ws.once('error', () => done(c)) })
}
const activeDbSessions = (profileId: string) => readDb((d) => Number((d.prepare('SELECT COUNT(*) AS c FROM account_sessions WHERE profile_id = ? AND revoked_at IS NULL').get(profileId) as { c: number }).c))
const serverMarkDeleted = (profileId: string) => ensureProfileDeletionLedgerRecord(serverLedger, { v: 1, kind: 'request_deletion_decided', requestId: randomUUID(), profileId, recordedAt: new Date().toISOString() })
const REVOKE_RULE = { sql: REVOKE_FAULT_SQL, errcode: 5, errstr: 'database is locked', methods: ['run'] }

await start()
await enableDirectRegistrationInIsolatedDb(dbFile)
let victim!: Reg
let victimWs!: Client
await check('B1 преди блока: HTTP сесията и WebSocket работят', async () => {
  victim = await register('victim')
  assert(await meSession(victim.cookie))
  victimWs = await connect(victim.cookie)
  assert(victimWs.opened)
  await until('connected frame', () => victimWs.frames.some((f) => f.type === 'connected'))
})
await check('B2 BUSY на отнемането: достъпът е блокиран веднага през HTTP и WebSocket, сесията в базата е още активна, процесът оцелява', async () => {
  await fault('add', REVOKE_RULE)
  serverMarkDeleted(victim.profileId)
  await until('сесията е отказана', async () => (await meSession(victim.cookie)) === null)
  assert.equal(activeDbSessions(victim.profileId), 1, 'UPDATE-ът за отнемане е пропаднал (BUSY), а достъпът вече е блокиран')
  await until('живата WS връзка е затворена', () => victimWs.closed)
  const fresh = await connect(victim.cookie)
  assert(!fresh.frames.some((f) => f.type === 'connected'), 'нова WS връзка със старата сесия не бива да получава connected')
  fresh.ws.terminate()
  const login = await httpLogin(victim.email)
  assert.equal(login.status, 403); assert.equal(login.body.code, 'PROFILE_DELETION_SCHEDULED')
  assert.equal(exitCode, 'running', 'процесът не пада при BUSY')
})
await check('B3 автоматично довършване без рестарт: след освобождаване сесиите се отнемат; повторенията са безвредни', async () => {
  const summary = await fault('clear')
  assert((summary.summary as Array<{ hits: number }>).some((rule) => rule.hits >= 1), 'правилото е засегнало отнемането')
  await until('сесиите са отнети в базата', () => activeDbSessions(victim.profileId) === 0)
  await sleep(1000)
  assert.equal(activeDbSessions(victim.profileId), 0)
  assert.equal(await meSession(victim.cookie), null)
  assert.equal(exitCode, 'running')
})
let crashed!: Reg
await check('B4 рестарт по средата на чакащо отнемане (kill -9): при старт блокът е веднага и сесиите се отнемат', async () => {
  crashed = await register('crash')
  assert(await meSession(crashed.cookie))
  await fault('add', REVOKE_RULE)
  serverMarkDeleted(crashed.profileId)
  await until('блокиран', async () => (await meSession(crashed.cookie)) === null)
  assert.equal(activeDbSessions(crashed.profileId), 1)
  await killServer()
  assert.equal(activeDbSessions(crashed.profileId), 1, 'след „срива“ сесията е още активна в базата')
  await start()
  assert.equal(await meSession(crashed.cookie), null, 'след рестарта сесията е отказана от първата заявка')
  await until('сесиите са отнети при старт', () => activeDbSessions(crashed.profileId) === 0)
  const login = await httpLogin(crashed.email)
  assert.equal(login.status, 403)
})
await check('B5 неясна оценка (BUSY при четене на оценката) не отваря достъпа на блокиран профил', async () => {
  const amb = await register('amb')
  serverMarkDeleted(amb.profileId)
  await until('блокиран', async () => (await meSession(amb.cookie)) === null)
  await fault('add', { sql: 'SELECT request_id FROM profile_deletion_requests WHERE db_deleted_at IS NOT NULL', errcode: 5, errstr: 'database is locked', methods: ['all'] })
  await sleep(1500) // няколко цикъла с неуспешна оценка
  const summary = await fault('clear')
  assert((summary.summary as Array<{ hits: number }>).some((rule) => rule.hits >= 2), 'оценката е пропадала в няколко цикъла')
  assert.equal(await meSession(amb.cookie), null)
  const login = await httpLogin(amb.email)
  assert.equal(login.status, 403); assert.equal(login.body.code, 'PROFILE_DELETION_SCHEDULED')
  assert.equal(exitCode, 'running')
})
await check('B6 непокътнат е достъпът на профили, които не са блокирани', async () => {
  const fine = await register('fine')
  await sleep(800)
  assert(await meSession(fine.cookie))
  const ws = await connect(fine.cookie)
  assert(ws.opened)
  ws.ws.terminate()
})
await killServer()
await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

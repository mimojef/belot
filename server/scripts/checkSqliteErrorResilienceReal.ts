/**
 * Етап 9Д.2 — реален сървър (изолирано копие на src/dist/migrations, нова
 * синтетична база), реални HTTP регистрации и WebSocket клиенти.
 *
 *  РЕАЛЕН SQLITE_BUSY: отделна SQLite връзка държи BEGIN IMMEDIATE:
 *   [R1] 6 s lock: нови WS връзки по време на lock-а (доказаният път на срива
 *        от 9Д.1), monitoringHistory.record и refillCatalogBotWallets (тестови
 *        интервали 1 s вместо 60 s / 5 мин) → процесът не пада, PID е същият,
 *        съществуващата връзка работи, след освобождаване всичко се възстановява;
 *        ботският портфейл е точно 50000 (без двойно зареждане);
 *   [R2] многократни кратки прозорци; [R3] продължителен прозорец (35 s) —
 *        логовете остават ограничени;
 *   [R4] баннат профил по време на lock-а пак получава session_banned.
 *  СИМУЛИРАНИ грешки (fault injection на node:sqlite по IPC, само в копието):
 *   [R0] /health няма поле sqliteErrors (диагностиката е само в паметта и в лога);
 *   [R5] удостоверяване при свързване (BUSY) → контролиран отказ 1013, без регистрация;
 *   [R6] bootstrap (BUSY в четене) → отказ след регистрацията, обичайното почистване;
 *   [R7] заявката за изтичане на поканите (IOERR вътре в транзакцията) → ROLLBACK, връзката продължава;
 *   [R8] monitoring INSERT: FULL / IOERR_WRITE / LOCKED / BUSY_SNAPSHOT; [R9] refill: FULL;
 *   [R10] SQLITE_ERROR, IOERR_DATA, IOERR_CORRUPTFS, CORRUPT в monitoring INSERT → НЕ се
 *        толерират (процесът спира, както досега; рестарт между случаите).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nSQLite error resilience — real server (Етап 9Д.2)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-sqlite-9d2-real-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const faultModule = join(root, 'sqliteFaultInjection.mjs')
await cp(join(serverRoot, 'scripts/fixtures/sqliteFaultInjection.mjs'), faultModule)
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
await symlink(join(serverRoot, '../node_modules'), join(root, 'node_modules'), linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
function db<T>(fn: (database: DatabaseSync) => T): T {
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
  // Един процес (node --import tsx) — PID-ът е самият сървър.
  child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(faultModule).href, 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', SQLITE_FAULT_INJECTION_IPC: '1',
      MONITORING_HISTORY_INTERVAL_MS: '1000', CATALOG_BOT_REFILL_INTERVAL_MS: '1000',
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'sqlite-9d2-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
  })
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  child.once('exit', (code) => { exitCode = code })
  for (let attempt = 0; attempt < 600; attempt++) {
    if (exitCode !== 'running') throw new Error(`server exited: ${out.slice(-3000)}`)
    try { const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return } catch { /* starting */ }
    await sleep(100)
  }
  throw new Error(`startup timeout: ${out.slice(-3000)}`)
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
const healthBody = async () => await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any
// Диагностиката НЕ е в /health — проверява се по ограничените [sqlite-error] редове.
const diagEvents = (from: number, op: string, event?: string) => out.slice(from).split('\n')
  .filter((l) => l.startsWith('[sqlite-error]') && l.includes(`"operation":"${op}"`) && (event === undefined || l.includes(`"event":"${event}"`)))

type Client = { ws: WebSocket; frames: any[]; closed: boolean; closeCode: number | null; clientId: string | null }
function connectRaw(cookie: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const c: Client = { ws, frames: [], closed: false, closeCode: null, clientId: null }
  ws.on('message', (raw) => { const f = JSON.parse(raw.toString()); c.frames.push(f); if (f.type === 'connected') c.clientId = f.clientId })
  ws.on('close', (code) => { c.closed = true; c.closeCode = code })
  ws.on('error', () => {})
  return new Promise((done) => { ws.once('open', () => done(c)); ws.once('close', () => done(c)) })
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(25) }
  throw new Error(`timeout: ${label}`)
}
async function register(): Promise<{ cookie: string; profileId: string }> {
  db((d) => d.exec("DELETE FROM registration_rate_limit_events"))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `s9d2-${randomUUID()}@example.test`, displayName: `S9${randomUUID().slice(0, 8)}`, password: 'Sqlite9d2Check!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
}

// ─── Чужд писач ──────────────────────────────────────────────────────────────
let lockDb: DatabaseSync | null = null
async function lock() {
  if (lockDb) unlock() // предишна проверка е паднала, докато lock-ът е задържан
  for (let i = 0; i < 400; i++) {
    try { lockDb = new DatabaseSync(dbFile); lockDb.exec('BEGIN IMMEDIATE'); return } catch { try { lockDb?.close() } catch { /* */ } lockDb = null; await sleep(5) }
  }
  throw new Error('lock not acquired')
}
function unlock() { lockDb!.exec('ROLLBACK'); lockDb!.close(); lockDb = null }

// ─── Наблюдател (ping RTT) ───────────────────────────────────────────────────
const rtt: Array<{ at: number; ms: number }> = []
let observer: Client | null = null
let pinging = true
async function pingLoop() {
  while (pinging) {
    if (observer && !observer.closed) {
      const before = observer.frames.length, at = Date.now()
      observer.ws.send(JSON.stringify({ type: 'ping' }))
      try { await until('pong', () => observer!.frames.slice(before).some((f) => f.type === 'pong'), 15_000); rtt.push({ at, ms: Date.now() - at }) } catch { /* */ }
      observer.frames.length = 0
    }
    await sleep(100)
  }
}
const maxRtt = (from: number, to: number) => Math.max(0, ...rtt.filter((r) => r.at >= from - 100 && r.at <= to).map((r) => r.ms))
const sqliteLines = (from: number) => out.slice(from).split('\n').filter((l) => l.startsWith('[sqlite-error]'))

try {
  await start()
  const pid = child!.pid
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const A = await register(), B = await register(), C = await register()
  observer = await connectRaw(A.cookie)
  await until('observer connected', () => observer!.clientId)
  void pingLoop()
  const humanMoney = () => db((d) => (d.prepare("SELECT SUM(w.yellow_coins_balance) s FROM profile_wallets w JOIN profiles p USING (profile_id) WHERE p.profile_kind = 'human'").get() as { s: number }).s)
  const money0 = humanMoney()
  const bot = db((d) => d.prepare("SELECT profile_id FROM profiles WHERE profile_kind = 'bot' AND status = 'active' AND is_temporary = 0 LIMIT 1").get() as { profile_id: string } | undefined)?.profile_id
  // Етап 10.3: изтичането на покани започва транзакция САМО при изтекла покана
  // (read-only pre-check). Тестовете, които проверяват грешка в самата
  // транзакция, засяват изтекла покана (турнир + отбор + покана) през DB.
  const seedDueInvite = (inviter: string, invitee: string): string => db((d) => {
    const tournamentId = randomUUID(), teamId = randomUUID(), inviteId = randomUUID()
    d.prepare("INSERT INTO tournaments (tournament_id, name, entry_fee, player_capacity, start_mode, status) VALUES (?, ?, 10, 8, 'fill', 'open')").run(tournamentId, `Due ${tournamentId.slice(0, 6)}`)
    d.prepare("INSERT INTO tournament_teams (team_id, tournament_id, status) VALUES (?, ?, 'forming')").run(teamId, tournamentId)
    d.prepare("INSERT INTO tournament_partner_invites (invite_id, tournament_id, team_id, inviter_profile_id, invitee_profile_id, status, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
      .run(inviteId, tournamentId, teamId, inviter, invitee, new Date(Date.now() - 60_000).toISOString())
    return inviteId
  })
  const inviteStatusOf = (id: string): string | undefined => db((d) => (d.prepare('SELECT status FROM tournament_partner_invites WHERE invite_id = ?').get(id) as { status: string } | undefined)?.status)
  const monitoringRows = () => db((d) => (d.prepare('SELECT COUNT(*) n FROM monitoring_history').get() as { n: number }).n)

  await check('[R0] /health has no sqliteErrors field (public format unchanged)', async () => {
    const body = await healthBody()
    assert(body.ok === true && !('sqliteErrors' in body), Object.keys(body).join(','))
  })

  await check('[R1] real SQLITE_BUSY (6 s foreign BEGIN IMMEDIATE): no crash, same PID, new WS connections served, existing kept, periodic jobs skip and recover', async () => {
    assert(bot, 'catalog bot')
    db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100 WHERE profile_id = ?').run(bot))
    const dueInvite = seedDueInvite(A.profileId, C.profileId)
    const o0 = out.length
    await lock()
    const lockedAt = Date.now()
    const conns: Client[] = []
    for (let i = 0; i < 3; i++) {
      const c = await connectRaw(B.cookie)
      await until('connected during lock', () => c.clientId || c.closed, 15_000)
      conns.push(c)
    }
    await sleep(Math.max(0, 6000 - (Date.now() - lockedAt)))
    const monitoringDuring = monitoringRows()
    unlock()
    const releasedAt = Date.now()
    await until('monitoring recovered', () => out.slice(o0).includes('"event":"recovered","operation":"monitoringHistory.record"'), 15_000)
    const recoveryMs = Date.now() - releasedAt
    await until('refill recovered', () => out.slice(o0).includes('"operation":"playerProgress.refillCatalogBotWallets"') && /"event":"recovered","operation":"playerProgress.refillCatalogBotWallets"/.test(out.slice(o0)), 15_000)
    await sleep(1500)
    const last = conns.at(-1)!
    assert(exitCode === 'running' && child!.pid === pid, `server exited ${exitCode}`)
    assert(conns.every((c) => c.clientId !== null), `refused during lock: ${conns.map((c) => c.closeCode)}`)
    assert(last.closed === false, 'last connection closed')
    assert(!observer!.closed, 'observer closed')
    for (const op of ['wsConnect.expirePartnerInvites', 'monitoringHistory.record', 'playerProgress.refillCatalogBotWallets']) {
      const failure = diagEvents(o0, op, 'failure')
      assert(failure.length === 1 && failure[0]!.includes('"kind":"busy"') && failure[0]!.includes('"code":"SQLITE_BUSY"'), `${op} failure lines ${failure.length}`)
    }
    // Следващо свързване след освобождаването затваря серията на изтичането.
    const after = await connectRaw(B.cookie)
    await until('connected after release', () => after.clientId, 10_000)
    await until('expire recovered', () => diagEvents(o0, 'wsConnect.expirePartnerInvites', 'recovered').length === 1, 10_000)
    const expireStreak = Number(/"failures":(\d+)/.exec(diagEvents(o0, 'wsConnect.expirePartnerInvites', 'recovered')[0]!)?.[1])
    assert(expireStreak === 3, `expire streak ${expireStreak}`)
    after.ws.close()
    const monDuring = Number(/"failures":(\d+)/.exec(diagEvents(o0, 'monitoringHistory.record', 'recovered')[0]!)?.[1])
    const refillDuring = Number(/"failures":(\d+)/.exec(diagEvents(o0, 'playerProgress.refillCatalogBotWallets', 'recovered')[0]!)?.[1])
    const expireDuring = expireStreak
    assert(monDuring >= 2 && refillDuring >= 2, `mon ${monDuring} refill ${refillDuring}`)
    assert(monitoringRows() > monitoringDuring, 'monitoring rows did not grow')
    const botBalance = db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(bot) as { b: number }).b)
    assert(botBalance === 50_000, `bot balance ${botBalance}`)
    assert(humanMoney() === money0, 'human money changed')
    const lines = sqliteLines(o0)
    console.log(`     lock 6 s: connects ok=${conns.length}, failures expire=${expireDuring} monitoring=${monDuring} refill=${refillDuring}; [sqlite-error] lines=${lines.length} (${lines.join('').length} B); monitoring recovered ${recoveryMs} ms after release; ping max ${maxRtt(lockedAt, releasedAt)} ms`)
    for (const c of conns) c.ws.close()
  })

  await check('[R2] four short lock windows (2.5 s) with connects in each: alive, bounded logs (≤ 1 failure + 1 recovered per operation per window)', async () => {
    const o0 = out.length
    for (let w = 0; w < 4; w++) {
      await lock()
      const c = await connectRaw(B.cookie)
      await until('connected', () => c.clientId || c.closed, 15_000)
      assert(c.clientId !== null, `refused in window ${w}`)
      await sleep(2500)
      unlock()
      c.ws.close()
      await sleep(1500)
    }
    await sleep(1500)
    const lines = sqliteLines(o0)
    const perOp = new Map<string, number>()
    for (const l of lines) { const op = /"operation":"([^"]+)"/.exec(l)?.[1] ?? '-'; perOp.set(op, (perOp.get(op) ?? 0) + 1) }
    assert(exitCode === 'running' && child!.pid === pid, 'server exited')
    assert([...perOp.values()].every((n) => n <= 8), JSON.stringify([...perOp]))
    console.log(`     4 windows: [sqlite-error] lines=${lines.length} per operation=${JSON.stringify(Object.fromEntries(perOp))}`)
  })

  await check('[R3] long lock window (35 s): alive, monitoring logs only failure + recovered (+≤1 ongoing), connections still served', async () => {
    const o0 = out.length
    await lock()
    const lockedAt = Date.now()
    const c = await connectRaw(B.cookie)
    await until('connected', () => c.clientId || c.closed, 15_000)
    await sleep(Math.max(0, 35_000 - (Date.now() - lockedAt)))
    unlock()
    const releasedAt = Date.now()
    await until('recovered', () => /"event":"recovered","operation":"monitoringHistory.record"/.test(out.slice(o0)), 15_000)
    const lines = sqliteLines(o0).filter((l) => l.includes('"monitoringHistory.record"'))
    assert(exitCode === 'running' && child!.pid === pid, 'server exited')
    assert(c.clientId !== null && !c.closed, 'connection refused/closed')
    assert(lines.length <= 3, `monitoring lines ${lines.length}`)
    const streak = { count: Number(/"failures":(\d+)/.exec(diagEvents(o0, 'monitoringHistory.record', 'recovered')[0] ?? '')?.[1]) }
    console.log(`     35 s: monitoring failures in streak=${streak?.count}, monitoring lines=${lines.length}, all [sqlite-error] lines=${sqliteLines(o0).length}; recovered ${Date.now() - releasedAt} ms after release; ping max ${maxRtt(lockedAt, releasedAt)} ms (5 s mute sweep wait = 9Д.5)`)
    c.ws.close()
  })

  await check('[R4] banned profile connecting during a foreign write lock still receives session_banned (auth checks not skipped)', async () => {
    db((d) => d.prepare("INSERT INTO profile_bans (ban_id, profile_id, banned_until, reason) VALUES (?, ?, ?, 'test')").run(randomUUID(), C.profileId, new Date(Date.now() + 86_400_000).toISOString()))
    await lock()
    let c: Client
    try {
      c = await connectRaw(C.cookie)
      await until('closed', () => c.closed, 15_000)
    } finally { unlock() }
    assert(c!.frames.some((f) => f.type === 'session_banned'), JSON.stringify(c!.frames.map((f) => f.type)))
    assert(exitCode === 'running', 'server exited')
  })

  const IOERR = { errcode: 10 | (1 << 8), errstr: 'disk I/O error' } // IOERR_READ (allowlist)
  const BUSY = { errcode: 5, errstr: 'database is locked' }
  await check('[R5] simulated SQLITE_BUSY in the session lookup → controlled refusal (1013), no registration, next connect works', async () => {
    const o0 = out.length
    await fault('add', { sql: 'token_lookup_hash = \\?', ...BUSY, remaining: 1, methods: ['get'] })
    const c = await connectRaw(B.cookie)
    await until('closed', () => c.closed, 10_000)
    const summary = (await fault('clear')).summary
    assert(c.closeCode === 1013 && c.clientId === null, `code ${c.closeCode} id ${c.clientId}`)
    assert(summary[0].hits === 1, JSON.stringify(summary))
    assert(!out.slice(o0).includes('[ws] client connected:'), 'connection was registered')
    const ok = await connectRaw(B.cookie)
    await until('connected', () => ok.clientId, 10_000)
    assert(exitCode === 'running' && child!.pid === pid, 'server exited')
    ok.ws.close()
  })

  await check('[R6] simulated SQLITE_BUSY in a bootstrap read → refused after registration, regular close cleanup ran, observer unaffected', async () => {
    const o0 = out.length
    await fault('add', { sql: 'FROM gift_notification_log\\s+WHERE recipient_profile_id = \\? AND read_at IS NULL', ...BUSY, remaining: 1, methods: ['all'] })
    const c = await connectRaw(B.cookie)
    await until('closed', () => c.closed, 10_000)
    await fault('clear')
    assert(c.clientId !== null, 'no connected frame')
    await until('close cleanup log', () => out.slice(o0).includes(`"connectionId":"${c.clientId}"`) && out.slice(o0).includes('[ws-close]'), 10_000)
    assert(/"operation":"wsConnect.bootstrap".*"action":"connection_refused"/.test(out.slice(o0)), 'diag line')
    const ok = await connectRaw(B.cookie)
    await until('connected', () => ok.clientId, 10_000)
    await sleep(300)
    assert(!ok.closed && !observer!.closed && exitCode === 'running' && child!.pid === pid, 'state')
    ok.ws.close()
  })

  await check('[R7] simulated IOERR inside the partner-invite expiry transaction → ROLLBACK, connection continues (degraded list)', async () => {
    const dueInvite = seedDueInvite(A.profileId, C.profileId)
    const o0 = out.length
    await fault('add', { sql: 'julianday\\(expires_at\\) <= julianday\\(\\?\\)', ...IOERR, remaining: 1, methods: ['all'] })
    const c = await connectRaw(B.cookie)
    await until('connected', () => c.clientId, 10_000)
    await sleep(500)
    const summary = (await fault('clear')).summary
    assert(summary[0].hits === 1 && !c.closed, `hits ${summary[0].hits} closed ${c.closed}`)
    assert(diagEvents(o0, 'wsConnect.expirePartnerInvites', 'failure').some((l) => l.includes('"kind":"ioerr"') && l.includes('"errcode":266')), 'ioerr not logged')
    // Без незатворена транзакция: следващото свързване изпълнява изтичането успешно.
    const next = await connectRaw(B.cookie)
    await until('connected', () => next.clientId, 10_000)
    await sleep(300)
    await until('recovered', () => diagEvents(o0, 'wsConnect.expirePartnerInvites', 'recovered').length === 1, 10_000)
    assert(exitCode === 'running', 'server exited')
    // отборът без запис се изтрива при изтичането (каскадно и поканата) → вече не е чакаща
    assert(inviteStatusOf(dueInvite) !== 'pending', `invite ${inviteStatusOf(dueInvite)}`)
    c.ws.close(); next.ws.close()
  })

  await check('[R7b] Етап 10.3: simulated IOERR in the read-only pre-check → no transaction opened, degraded list, connection continues, expiry applied afterwards', async () => {
    const dueInvite = seedDueInvite(A.profileId, C.profileId)
    const o0 = out.length
    await fault('add', { sql: 'julianday\\(expires_at\\) <= julianday\\(\\?\\)', ...IOERR, remaining: 1, methods: ['get'] })
    const c = await connectRaw(B.cookie)
    await until('connected', () => c.clientId, 10_000)
    await sleep(500)
    const summary = (await fault('clear')).summary
    assert(summary[0].hits === 1 && !c.closed, `hits ${summary[0].hits} closed ${c.closed}`)
    assert(diagEvents(o0, 'wsConnect.expirePartnerInvites', 'failure').some((l) => l.includes('"kind":"ioerr"') && l.includes('"errcode":266')), 'ioerr not logged')
    const next = await connectRaw(B.cookie)
    await until('connected', () => next.clientId, 10_000)
    await sleep(300)
    await until('recovered', () => diagEvents(o0, 'wsConnect.expirePartnerInvites', 'recovered').length === 1, 10_000)
    assert(exitCode === 'running' && inviteStatusOf(dueInvite) !== 'pending', `exit ${exitCode} invite ${inviteStatusOf(dueInvite)}`)
    c.ws.close(); next.ws.close()
  })

  for (const [name, errcode, errstr] of [['SQLITE_FULL', 13, 'database or disk is full'], ['SQLITE_IOERR_WRITE', 10 | (3 << 8), 'disk I/O error'],
    ['SQLITE_LOCKED', 6, 'database table is locked'], ['SQLITE_BUSY_SNAPSHOT', 517, 'database is locked']] as const) {
    await check(`[R8] simulated ${name} in monitoringHistory.record for ~3 s → skipped, counted, timer continues, recovers`, async () => {
      const o0 = out.length, rows0 = monitoringRows()
      await fault('add', { sql: 'INSERT INTO monitoring_history', errcode, errstr, methods: ['run'] })
      await sleep(3200)
      const summary = (await fault('clear')).summary
      await until('recovered', () => /"event":"recovered","operation":"monitoringHistory.record"/.test(out.slice(o0)), 10_000)
      assert(summary[0].hits >= 2 && exitCode === 'running' && child!.pid === pid, `hits ${summary[0].hits}`)
      assert(monitoringRows() > rows0, 'no recovery rows')
    })
  }
  await check('[R9] simulated SQLITE_FULL in refillCatalogBotWallets → skipped, recovers, bot balance exact (no double refill)', async () => {
    const o0 = out.length
    db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 200 WHERE profile_id = ?').run(bot))
    await fault('add', { sql: 'yellow_coins_balance = 50000', errcode: 13, errstr: 'database or disk is full', methods: ['run'] })
    await sleep(2500)
    const during = db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(bot) as { b: number }).b)
    await fault('clear')
    await until('recovered', () => /"event":"recovered","operation":"playerProgress.refillCatalogBotWallets"/.test(out.slice(o0)), 10_000)
    const after = db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(bot) as { b: number }).b)
    assert(during === 200 && after === 50_000 && humanMoney() === money0, `during ${during} after ${after}`)
  })
  const fatal: Array<[string, number, string]> = [['SQLITE_ERROR', 1, 'SQL logic error'], ['SQLITE_IOERR_DATA', 8202, 'disk I/O error'],
    ['SQLITE_IOERR_CORRUPTFS', 8458, 'disk I/O error'], ['SQLITE_CORRUPT', 11, 'database disk image is malformed']]
  for (const [index, [name, errcode, errstr]] of fatal.entries()) {
    await check(`[R10] simulated ${name} in monitoringHistory.record is NOT tolerated (process stops, as before)`, async () => {
      await fault('add', { sql: 'INSERT INTO monitoring_history', errcode, errstr, methods: ['run'] })
      await until('exit', () => exitCode !== 'running', 10_000)
      assert(exitCode !== 0, `exit ${exitCode}`)
    })
    if (index < fatal.length - 1) await start()
  }
  const integrity = db((d) => (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
  await check('[R11] integrity_check = ok', () => assert.equal(integrity, 'ok'))
} finally {
  pinging = false
  if (lockDb) { try { unlock() } catch { /* */ } }
  if (child && exitCode === 'running') { child.kill('SIGKILL'); await sleep(500) }
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nSQLite error resilience real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

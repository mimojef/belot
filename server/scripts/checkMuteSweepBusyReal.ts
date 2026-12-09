/**
 * Етап 9Д.5 [T4] — реален сървър (изолирано копие на src/dist/migrations, нова
 * синтетична база), реален външен SQLite write lock 6 s, наблюдател с ping RTT.
 *
 * Засят е изтекъл мют; muteExpirySweep (5 s) среща чужд BEGIN IMMEDIATE.
 * Очаква се: ping max по време на lock-а << 5,7 s (измерено в 9Д.1 / run7),
 * сървърът не пада, sweep-ът се пропуска с backoff, след освобождаване
 * известието се създава точно веднъж и се доставя на онлайн профила.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nMute sweep under a real foreign write lock — real server (Етап 9Д.5, T4)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-sqlite-9d5-real-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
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
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development',
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'sqlite-9d5-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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

type Client = { ws: WebSocket; frames: any[]; closed: boolean; clientId: string | null }
function connectRaw(cookie: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const c: Client = { ws, frames: [], closed: false, clientId: null }
  ws.on('message', (raw) => { const f = JSON.parse(raw.toString()); c.frames.push(f); if (f.type === 'connected') c.clientId = f.clientId })
  ws.on('close', () => { c.closed = true })
  ws.on('error', () => {})
  return new Promise((done) => { ws.once('open', () => done(c)); ws.once('close', () => done(c)) })
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(25) }
  throw new Error(`timeout: ${label}`)
}
async function register(): Promise<{ cookie: string; profileId: string }> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `s9d5-${randomUUID()}@example.test`, displayName: `S5${randomUUID().slice(0, 8)}`, password: 'Sqlite9d5Check!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
}

let lockDb: DatabaseSync | null = null
async function lock() {
  for (let i = 0; i < 400; i++) {
    try { lockDb = new DatabaseSync(dbFile); lockDb.exec('BEGIN IMMEDIATE'); return } catch { try { lockDb?.close() } catch { /* */ } lockDb = null; await sleep(5) }
  }
  throw new Error('lock not acquired')
}
function unlock() { lockDb!.exec('ROLLBACK'); lockDb!.close(); lockDb = null }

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
    await sleep(50)
  }
}
const maxRtt = (from: number, to: number) => Math.max(0, ...rtt.filter((r) => r.at >= from - 100 && r.at <= to).map((r) => r.ms))
const diag = (from: number, event?: string) => out.slice(from).split('\n')
  .filter((l) => l.startsWith('[sqlite-error]') && l.includes('"operation":"topics.muteExpirySweep"') && (event === undefined || l.includes(`"event":"${event}"`)))

try {
  await start()
  const pid = child!.pid
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const A = await register(), B = await register()
  observer = await connectRaw(A.cookie)
  await until('observer connected', () => observer!.clientId)
  const bConn = await connectRaw(B.cookie)
  await until('B connected', () => bConn.clientId)
  void pingLoop()
  await sleep(1500)

  await check('[T4] 6 s foreign lock + expired mute: no event-loop freeze, no crash, one notice after release, delivered online', async () => {
    const actor = db((d) => (d.prepare('SELECT account_id a FROM accounts LIMIT 1').get() as { a: string }).a)
    const expiredMuteRows = () => db((d) => (d.prepare('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?').get(B.profileId) as { c: number }).c)
    const noticeRows = () => db((d) => (d.prepare("SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ? AND kind = 'expired'").get(B.profileId) as { c: number }).c)
    // сеем изтекъл мют и веднага заключваме; ако sweep-ът е успял между двете → повтаряме
    let seeded = false, lockedAt = 0
    for (let attempt = 0; attempt < 5 && !seeded; attempt++) {
      db((d) => d.prepare('INSERT OR REPLACE INTO topic_section_mutes (profile_id, muted_until, muted_by_account_id, reason) VALUES (?, ?, ?, ?)')
        .run(B.profileId, new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace('T', ' '), actor, 'seed'))
      await lock(); lockedAt = Date.now()
      if (expiredMuteRows() === 1) seeded = true
      else { unlock(); db((d) => d.prepare("DELETE FROM topic_mute_end_notices WHERE profile_id = ?").run(B.profileId)) }
    }
    assert(seeded, 'could not seed the expired mute under lock')
    const o0 = out.length
    bConn.frames.length = 0
    await sleep(Math.max(0, 6000 - (Date.now() - lockedAt)))
    const stillThere = expiredMuteRows()
    unlock()
    const releasedAt = Date.now()
    const pingMax = maxRtt(lockedAt, releasedAt)
    await until('notice created', () => noticeRows() === 1, 45_000)
    await until('delivered to online profile', () => bConn.frames.some((f) => f.type === 'mute_end_notices'), 10_000)
    const recoveryMs = Date.now() - releasedAt
    await sleep(1500)
    assert(exitCode === 'running' && child!.pid === pid, `server exited ${exitCode}`)
    assert(stillThere === 1, 'expired row must remain while locked')
    assert(noticeRows() === 1, `notice rows ${noticeRows()}`)
    assert(expiredMuteRows() === 0, 'expired row removed after release')
    const failures = diag(o0, 'failure')
    assert(failures.length === 1 && failures[0]!.includes('"kind":"busy"') && failures[0]!.includes('"action":"skipped_until_next_cycle"'), `failure lines ${failures.length}`)
    assert(diag(o0, 'recovered').length === 1, 'one recovered line')
    assert(!out.slice(o0).includes('[mute-expiry-sweep] failed'), 'no generic failure log')
    const count = Number(/"failures":(\d+)/.exec(diag(o0, 'recovered')[0]!)?.[1])
    assert(count >= 1 && count <= 2, `failed attempts during 6 s lock: ${count} (backoff)`)
    console.log(`     lock 6 s: ping max ${pingMax} ms (9Д.1/run7: 5754 ms); failed sweep attempts=${count}; notice created+delivered ${recoveryMs} ms after release; [sqlite-error] lines=${diag(o0).length}`)
    assert(pingMax < 1000, `ping max ${pingMax} ms during the lock`)
  })

  const integrity = db((d) => (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
  await check('integrity_check = ok', () => assert.equal(integrity, 'ok'))
} finally {
  pinging = false
  if (lockDb) { try { unlock() } catch { /* */ } }
  if (child && exitCode === 'running') { child.kill('SIGKILL'); await sleep(500) }
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nMute sweep real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

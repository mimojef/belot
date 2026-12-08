/**
 * Етап 6Б4Б — regression check: проверката за ангажимент в „Свара“ в общия WS
 * guard се прави веднъж на съобщение; resume_room я ползва повторно само за
 * същия профил. Реален сървър (изолирано копие, временна база), реални WS.
 *
 * Броят на DB проверките = изпълненията на SQL заявката на findActiveMatchId
 * в сървърния процес (preload брояч; само за този тест). Всеки сценарий:
 * точен payload на отговора + брой проверки за съобщението.
 *
 * Употреба: npm run check:svara-admission-commitment-reuse
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { findSvaraCommitmentInMessage, recordSvaraAdmissionCheck, toSvaraCommitmentLocation } from '../src/core/svaraAdmissionCommitmentCheck.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) }
  catch (error) { failed++; console.error(`  FAIL ${label}:`, error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const BLOCKED_MESSAGE = 'Вече участвате в друга игра. Напуснете я, преди да започнете нова.'
const SVARA_ACTIVE = { type: 'error', code: 'svara_commitment_active', message: 'Вече участваш на маса за Свара. Напусни я, преди да започнеш друга игра.' }
const DELETION_PENDING = { type: 'error', code: 'profile_deletion_pending', message: 'Профилът ви е подаден за изтриване. Не можете да влезете в игра, докато заявката е активна.' }

console.log('\nSvara admission commitment reuse (Етап 6Б4Б)\n')

// ── чисти функции ───────────────────────────────────────────────────────────
await check('pure: location mapping identical to the previous findActiveSvaraCommitment; reuse only for a performed check of the same profile', () => {
  assert.equal(toSvaraCommitmentLocation(null), null)
  assert.equal(toSvaraCommitmentLocation({ matchId: '' }), null, 'fail-closed marker has no location')
  assert.deepEqual(toSvaraCommitmentLocation({ matchId: 'm1', phase: 'lobby' }), { gameType: 'svara', kind: 'waiting_room', matchId: 'm1' })
  assert.deepEqual(toSvaraCommitmentLocation({ matchId: 'm2', phase: 'in-progress' }), { gameType: 'svara', kind: 'active_match', matchId: 'm2' })
  assert.deepEqual(toSvaraCommitmentLocation({ matchId: 'm3' }), { gameType: 'svara', kind: 'active_match', matchId: 'm3' }, 'durable fallback (no phase)')
  let calls = 0
  const find = (id: string) => { calls++; return id === 'busy' ? { matchId: 'x' } : null }
  assert.equal(findSvaraCommitmentInMessage(null, 'p', find), null); assert.equal(calls, 1, 'not performed → full check')
  const performedEmpty = recordSvaraAdmissionCheck('p', null)
  assert.equal(findSvaraCommitmentInMessage(performedEmpty, 'p', find), null); assert.equal(calls, 1, 'performed without commitment → reused, no new check')
  assert.deepEqual(findSvaraCommitmentInMessage(performedEmpty, 'busy', find), { matchId: 'x' }); assert.equal(calls, 2, 'other profile → full check')
  const performedMarker = recordSvaraAdmissionCheck('p', { matchId: '' })
  assert.deepEqual(findSvaraCommitmentInMessage(performedMarker, 'p', find), { matchId: '' }, 'fail-closed marker is reused as-is (non-null)')
  assert(Object.isFrozen(performedEmpty))
})

// ── изолиран сървър ─────────────────────────────────────────────────────────
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-svara-admission-reuse-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
await symlink(join(serverRoot, '../node_modules'), join(root, 'node_modules'), linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
const counterFile = join(root, 'svara-commitment-reads.txt')
const preloadFile = join(root, 'count-svara-commitment-reads.mjs')
// Брои само изпълненията на SQL-а на findActiveMatchId/listActiveMatchCommitments в сървърния процес.
await writeFile(preloadFile, `import { StatementSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
let reads = 0
const all = StatementSync.prototype.all
StatementSync.prototype.all = function (...args) {
  if (this.sourceSQL.includes('SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots')) writeFileSync(${JSON.stringify(counterFile)}, String(++reads))
  return all.apply(this, args)
}
`)
const reads = () => existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0
function db<T>(fn: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(dbFile)
  try { database.exec('PRAGMA busy_timeout = 5000'); return fn(database) } finally { database.close() }
}
const port = await new Promise<number>((done, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const a = server.address(); assert(a && typeof a !== 'string'); server.close(() => done(a.port)) })
})
let child: ChildProcess | null = null
let serverOutput = ''
async function start() {
  child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), SVARA_TEST_ENABLED: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preloadFile).href}`.trim(),
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'svara-admission-reuse-secret-2026-123456', BELOT_GAME_WORKER_COUNT: '1', BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate' },
  })
  child.stdout!.on('data', (c) => { serverOutput += c.toString() })
  child.stderr!.on('data', (c) => { serverOutput += c.toString() })
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${serverOutput}`)
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any
      if (health.ok && health.gameWorkerPool?.state === 'ready') return
    } catch { /* starting */ }
    await sleep(100)
  }
  throw new Error(`server startup timeout: ${serverOutput}`)
}
async function stop() {
  if (!child || child.exitCode !== null) return
  const running = child
  const exited = new Promise<void>((done) => running.once('exit', () => done()))
  running.kill('SIGTERM')
  const timer = setTimeout(() => running.kill('SIGKILL'), 5000)
  await exited; clearTimeout(timer)
}
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[] }
const clients: Client[] = []
async function connect(cookie = '', profileId = ''): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: cookie ? { Cookie: cookie } : {} })
  const client: Client = { profileId, cookie, ws, frames: [] }
  ws.on('message', (raw) => client.frames.push(JSON.parse(raw.toString())))
  await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
  clients.push(client)
  return client
}
async function user(): Promise<Client> {
  db((database) => database.exec('DELETE FROM registration_rate_limit_events'))
  const email = `svara-reuse-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `SR${randomUUID().slice(0, 8)}`, password: 'SvaraReuseCheck1!', gender: 'male', visitorId: randomUUID() }),
  })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  db((database) => database.prepare('UPDATE accounts SET role = ? WHERE email = ?').run('admin', email))
  return connect(res.headers.getSetCookie()[0]!.split(';')[0]!, body.session.profile.profileId)
}
const send = (client: Client, payload: unknown) => client.ws.send(JSON.stringify(payload))
async function frame(client: Client, predicate: (value: any) => boolean) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const index = client.frames.findIndex(predicate)
    if (index !== -1) return client.frames.splice(index, 1)[0]
    await sleep(20)
  }
  throw new Error(`frame timeout: ${JSON.stringify(client.frames).slice(-1500)}`)
}
async function barrier(client: Client) { send(client, { type: 'ping' }); await frame(client, (f) => f.type === 'pong') }
/** Изпраща съобщение, чака отговора и връща { отговор, брой DB проверки за „Свара“ }. */
async function measured(client: Client, payload: unknown, predicate: (value: any) => boolean) {
  await barrier(client)
  client.frames.length = 0
  const before = reads()
  send(client, payload)
  const response = await frame(client, predicate)
  await barrier(client)
  return { response, checks: reads() - before }
}
const RESPONSES = new Set(['private_room_updated', 'cross_game_commitment_blocked', 'error', 'room_resume_failed', 'room_resumed', 'session_in_game'])
const response = (f: any) => RESPONSES.has(f.type)

// DB-only мачове в „Свара“ (записани в общата база от „друг процес“; сървърът ги вижда само през DB fallback).
async function seedDbOnlySvaraLobby(creatorId: string): Promise<string> {
  const store = await createSvaraMatchSnapshotStore(dbFile)
  try {
    const matchId = randomUUID()
    createSvaraMatchRuntime({ persistence: store, now: () => Date.now() }).registerMatch({ matchId, creator: { playerId: creatorId }, capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    return matchId
  } finally { store.close() }
}
const deleteSvaraRow = (matchId: string) => db((database) => database.prepare('DELETE FROM svara_match_snapshots WHERE match_id = ?').run(matchId))

try {
  await start()
  db((database) => database.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const a = await user(), b = await user(), owner = await user()
  const privateRoom = { type: 'create_private_room', stake: 5000, waitMinutes: 5 }
  const leavePrivate = async (client: Client) => { send(client, { type: 'leave_private_room' }); await frame(client, (f) => f.type === 'private_room_left') }

  await check('admission without commitment: one Svara check per message (was 2), success unchanged', async () => {
    const { response: r, checks } = await measured(a, privateRoom, response)
    assert.equal(r.type, 'private_room_updated', JSON.stringify(r))
    assert.equal(checks, 1)
    await leavePrivate(a)
  })

  await check('admission with a Svara table in memory: identical cross_game_commitment_blocked payload; no DB check (RAM hit)', async () => {
    send(a, { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    const created = await frame(a, (f) => f.type === 'svara_table_updated')
    const matchId = created.table.matchId as string
    for (const payload of [privateRoom, { type: 'join_matchmaking', stake: 5000 }, { type: 'create_room', displayName: 'A' }]) {
      const { response: r, checks } = await measured(a, payload, response)
      assert.deepEqual(r, { type: 'cross_game_commitment_blocked', message: BLOCKED_MESSAGE, location: { gameType: 'svara', kind: 'waiting_room', matchId } })
      assert.equal(checks, 0)
    }
    // Последователни съобщения: ангажиментът изчезва между тях → следващото съобщение проверява наново.
    send(a, { type: 'leave_svara_table', requestId: randomUUID(), matchId })
    await frame(a, (f) => f.type === 'svara_table_left')
    const { response: after, checks } = await measured(a, privateRoom, response)
    assert.equal(after.type, 'private_room_updated', 'no stale result across messages'); assert.equal(checks, 1)
    await leavePrivate(a)
  })

  await check('consecutive messages: a commitment that appears between messages blocks the next one (no cross-message reuse)', async () => {
    const { response: first } = await measured(b, privateRoom, response)
    assert.equal(first.type, 'private_room_updated'); await leavePrivate(b)
    const matchId = await seedDbOnlySvaraLobby(b.profileId)
    try {
    const { response: second, checks } = await measured(b, privateRoom, response)
    assert.deepEqual(second, { type: 'cross_game_commitment_blocked', message: BLOCKED_MESSAGE, location: { gameType: 'svara', kind: 'active_match', matchId } }, 'durable fallback has no phase → active_match (unchanged mapping)')
    assert.equal(checks, 1)
    } finally { deleteSvaraRow(matchId) }
    const { response: third } = await measured(b, privateRoom, response)
    assert.equal(third.type, 'private_room_updated'); await leavePrivate(b)
  })

  await check('corrupt active Svara snapshot: identical fail-closed svara_commitment_active; one check (was 2)', async () => {
    const matchId = await seedDbOnlySvaraLobby(randomUUID())
    db((database) => { database.exec('PRAGMA ignore_check_constraints = ON'); database.prepare("UPDATE svara_match_snapshots SET snapshot_json = 'not json' WHERE match_id = ?").run(matchId) })
    try {
      for (const payload of [privateRoom, { type: 'join_matchmaking', stake: 5000 }]) {
        const { response: r, checks } = await measured(b, payload, response)
        assert.deepEqual(r, { ...SVARA_ACTIVE, requestType: (payload as { type: string }).type }); assert.equal(checks, 1)
      }
    } finally { deleteSvaraRow(matchId) }
  })

  // resume_room: стая на owner (legacy create_room → room_snapshot с reconnectToken).
  send(owner, { type: 'create_room', displayName: 'Owner' })
  await frame(owner, (f) => f.type === 'room_created')
  const snapshot = await frame(owner, (f) => f.type === 'room_snapshot' && typeof f.reconnectToken === 'string')
  const resume = { type: 'resume_room', roomId: snapshot.roomId, reconnectToken: snapshot.reconnectToken }
  const RESUME_FAILED = { type: 'room_resume_failed', roomId: snapshot.roomId, message: 'Невалиден код за връщане в играта.' }

  await check('resume_room, same profile as token owner, no commitment: one check (was 3), resume succeeds', async () => {
    const { response: r, checks } = await measured(owner, resume, response)
    assert.equal(r.type, 'room_resumed', JSON.stringify(r)); assert.equal(checks, 1)
  })

  const ownerSvara = await seedDbOnlySvaraLobby(owner.profileId)
  await check('resume_room, same profile with a Svara commitment: identical guard refusal; one check', async () => {
    const { response: r, checks } = await measured(owner, resume, response)
    assert.deepEqual(r, { type: 'cross_game_commitment_blocked', message: BLOCKED_MESSAGE, location: { gameType: 'svara', kind: 'active_match', matchId: ownerSvara } })
    assert.equal(checks, 1)
  })

  await check('resume_room, different registered profile with the owner\'s token: guard checks the sender, a separate full check for the owner (2, was 3)', async () => {
    const { response: r, checks } = await measured(b, resume, response)
    assert.deepEqual(r, RESUME_FAILED); assert.equal(checks, 2)
  })

  await check('resume_room from a guest connection: no guard check (not performed) → full check for the owner (1, unchanged)', async () => {
    const guest = await connect()
    const { response: r, checks } = await measured(guest, resume, response)
    assert.deepEqual(r, RESUME_FAILED); assert.equal(checks, 1)
  })
  deleteSvaraRow(ownerSvara)

  await check('pending profile deletion: identical profile_deletion_pending refusal before any Svara check', async () => {
    const c = await user()
    db((database) => {
      const profile = database.prepare('SELECT account_id, created_at FROM profiles WHERE profile_id = ?').get(c.profileId) as { account_id: string; created_at: string }
      const requestedAt = (database.prepare(`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS t`).get() as { t: string }).t
      const scheduledFor = new Date(Date.parse(requestedAt) + 30 * 86_400_000).toISOString()
      database.prepare(`INSERT INTO profile_deletion_requests (request_id, profile_id, account_id_snapshot, profile_created_at_snapshot, requested_at, scheduled_for) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), c.profileId, profile.account_id, profile.created_at, requestedAt, scheduledFor)
    })
    for (const payload of [privateRoom, { type: 'join_matchmaking', stake: 5000 }, resume]) {
      const { response: r } = await measured(c, payload, response)
      assert.deepEqual(r, { ...DELETION_PENDING, requestType: (payload as { type: string }).type })
    }
  })
} finally {
  for (const client of clients) client.ws.terminate()
  await stop()
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) }
  }
}
console.log(`\nSvara admission commitment reuse: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1

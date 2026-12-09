/**
 * Етап 9Д.4В — безплатен реванш (stake 0) е fail-closed (реален сървър,
 * изолирано копие, 4 реални WebSocket клиента, реален lock).
 *
 *  [F0] маса без залог стига до края на мача;
 *  [F1] реванш под реален lock → новият мач НЕ стартира в RAM, отказ с отделен код;
 *  [F2] след освобождаване безплатният реванш стартира веднъж, с траен snapshot.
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
  finally { if (lockDb) unlock() }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nBelot free replay fail-closed — real server (Етап 9Д.4В)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-belot-9d4c-free-'))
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
  child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(faultModule).href, 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', SQLITE_FAULT_INJECTION_IPC: '1',
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'belot-9d4c-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
async function kill() {
  if (!child || exitCode !== 'running') return
  const c = child; const exited = new Promise<void>((done) => c.once('exit', () => done()))
  c.kill('SIGKILL'); await exited
}
let ipcSeq = 0
function fault(action: 'add' | 'clear', rule?: Record<string, unknown>): Promise<any> {
  const id = ++ipcSeq
  return new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error('ipc timeout')), 10_000)
    const onMessage = (m: any) => { if (m?.kind === 'sqlite-fault-ack' && m.id === id) { clearTimeout(timer); child!.off('message', onMessage); done(m) } }
    child!.on('message', onMessage)
    child!.send({ kind: 'sqlite-fault', action, id, rule: rule && { ...rule, id: `r${id}` } })
  })
}
let lockDb: DatabaseSync | null = null
async function lock() {
  for (let i = 0; i < 400; i++) {
    try { lockDb = new DatabaseSync(dbFile); lockDb.exec('BEGIN IMMEDIATE'); return } catch { try { lockDb?.close() } catch { /* */ } lockDb = null; await sleep(5) }
  }
  throw new Error('lock not acquired')
}
function unlock() { if (!lockDb) return; lockDb.exec('ROLLBACK'); lockDb.close(); lockDb = null }
const lines = (re: RegExp) => out.split('\n').filter((l) => re.test(l))

// ─── Клиенти с автоматична игра (задържане по вид действие / клиент) ─────────
type Client = { tag: string; cookie: string; profileId: string; ws: WebSocket; frames: any[]; seat?: string; token?: string }
const hold = new Set<string>(['cut', 'bid', 'play'])
const heldClients = new Set<string>()
let epoch = 0
const responded = new Set<string>()
let roomId = ''
let declarationProbe: ((c: Client, f: any) => boolean) | null = null
function drive(c: Client, f: any) {
  if (!f.game || f.roomId !== roomId || heldClients.has(c.tag)) return
  const g = f.game
  const once = (kind: string, key: string, payload: unknown) => {
    if (hold.has(kind)) return
    const k = `${c.tag}:${kind}:${key}:${epoch}`
    if (responded.has(k)) return
    responded.add(k); send(c, payload)
  }
  if (g.cutting?.canSubmitCut) once('cut', `${g.cutting.deckCount}:${JSON.stringify(f.score ?? null)}`, { type: 'submit_cut_index', roomId, cutIndex: Math.max(1, Math.floor(g.cutting.deckCount / 2)) })
  if (g.bidding?.canSubmitBid) once('bid', `${g.bidding.entries.length}:${JSON.stringify(f.score ?? null)}`, { type: 'submit_bid_action', roomId, action: g.bidding.validActions?.suits?.clubs ? { type: 'suit', suit: 'clubs' } : { type: 'pass' } })
  const p = g.playing
  if (p?.sweepOffer && p.sweepOffer.seat === f.yourSeat) once('sweep', `${p.sweepOffer.expiresAt}`, { type: 'submit_sweep_decision', roomId, decision: 'decline' })
  if (p && p.currentTurnSeat === f.yourSeat && p.validCardIds?.length) {
    if (declarationProbe !== null && declarationProbe(c, f)) return
    once('play', `${JSON.stringify(f.score ?? null)}:${p.completedTricksCount}:${p.currentTrickPlays.length}`, { type: 'submit_play_card', roomId, cardId: p.validCardIds[0] })
  }
}
function attach(c: Client) {
  c.ws.on('message', (raw) => {
    let f: any; try { f = JSON.parse(raw.toString()) } catch { return }
    c.frames.push(f)
    if (f.type === 'room_snapshot') { if (f.yourSeat) c.seat = f.yourSeat; if (f.reconnectToken) c.token = f.reconnectToken; drive(c, f) }
  })
  c.ws.on('error', () => {})
}
async function openWs(c: Client) {
  c.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: c.cookie } })
  attach(c)
  await new Promise<void>((done, reject) => { c.ws.once('open', () => done()); c.ws.once('error', reject) })
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(20) }
  throw new Error(`timeout: ${label}`)
}
const send = (c: Client, m: unknown) => c.ws.send(JSON.stringify(m))
const since = (c: Client, from: number, pred: (f: any) => boolean) => c.frames.slice(from).find(pred)
const lastRoom = (c: Client) => { for (let i = c.frames.length - 1; i >= 0; i--) { const f = c.frames[i]; if (f.type === 'room_snapshot' && f.roomId === roomId) return f } return undefined }
async function register(tag: string): Promise<Client> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `b9d4c-${randomUUID()}@example.test`, displayName: `B4${tag}${randomUUID().slice(0, 6)}`, password: 'Belot9d4bCheck!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const c = { tag, cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, ws: null as unknown as WebSocket, frames: [] } as Client
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(c.profileId))
  await openWs(c)
  return c
}
function release(kind: string, clients: Client[]) {
  hold.delete(kind); epoch++
  for (const c of clients) { const f = lastRoom(c); if (f) drive(c, f) }
}
function redrive(clients: Client[]) { epoch++; for (const c of clients) { const f = lastRoom(c); if (f) drive(c, f) } }

// ─── Трайно състояние на стаята ──────────────────────────────────────────────
function dbRoom() {
  return db((d) => {
    const row = d.prepare('SELECT state_version, snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { state_version: number; snapshot_json: string } | undefined
    if (!row) return null
    const room = JSON.parse(row.snapshot_json)
    return { v: Number(row.state_version), room, auth: room.game?.authoritativeState }
  })
}
const playedCount = (auth: any, cardId: string) => [auth?.playing?.currentTrick, ...(auth?.playing?.completedTricks ?? [])].flatMap((t: any) => t?.plays ?? []).filter((p: any) => p.card?.id === cardId).length
const handHas = (auth: any, seat: string, cardId: string) => (auth?.hands?.[seat] ?? []).some((card: any) => card.id === cardId)
const sig = (f: any) => JSON.stringify([f?.game?.authoritativePhase, f?.game?.bidding?.entries?.length ?? null, f?.game?.playing?.completedTricksCount ?? null, f?.game?.playing?.currentTrickPlays?.length ?? null, f?.game?.handCounts ?? null, f?.game?.cutting?.deckCount ?? null])
function marks(clients: Client[]) { return clients.map((c) => c.frames.length) }
function noGameBroadcast(clients: Client[], from: number[], signature: string) {
  for (const [i, c] of clients.entries()) {
    const changed = c.frames.slice(from[i]).find((f) => f.type === 'room_snapshot' && f.roomId === roomId && sig(f) !== signature)
    if (changed) return `${c.tag} got ${sig(changed)} (expected ${signature})`
  }
  return null
}
function assertControlledRefusal(err: any, requestType: string) {
  assert(err?.type === 'error' && err.code === 'room_action_unavailable', `not a controlled refusal: ${JSON.stringify(err)}`)
  assert.equal(err.requestType, requestType)
  assert(!/sqlite|database|locked|busy|ioerr|disk/i.test(err.message), `SQLite details leaked: ${err.message}`)
}
const turnClient = (clients: Client[]) => clients.find((c) => { const f = lastRoom(c); return f?.game?.playing?.currentTurnSeat === f?.yourSeat && f?.game?.playing?.validCardIds?.length })
const UPSERT = 'INSERT INTO active_room_snapshots'
const DELETE_ROOM = 'DELETE FROM active_room_snapshots\\s+WHERE room_id' // финал = условно изтриване
const completionRows = () => db((d) => d.prepare('SELECT match_scope, profile_id FROM belot_match_completion_ledger WHERE room_id = ?').all(roomId) as Array<{ match_scope: string; profile_id: string }>)
const VERIFY_READ = 'SELECT state_version, snapshot_json\\s+FROM active_room_snapshots'
const payoutRows = (scopePrefix: string) => db((d) => d.prepare("SELECT profile_id, room_id FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'").all(`${scopePrefix}:%`) as Array<{ profile_id: string; room_id: string }>)

const count = (sql: string, ...params: unknown[]) => db((d) => (d.prepare(sql).get(...(params as never[])) as { n: number }).n)

// ─── Етап 9Д.4В: безплатен реванш (stake 0) — fail-closed ────────────────────
try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const clients = [await register('a'), await register('b'), await register('c'), await register('d')]
  hold.clear()
  const m0 = clients[0]!.frames.length
  send(clients[0]!, { type: 'create_room' })
  const first = await until('room', () => since(clients[0]!, m0, (f) => f.type === 'room_snapshot'))
  roomId = first.roomId
  for (const c of clients.slice(1)) { send(c, { type: 'join_room', roomId }); await sleep(200) }
  await until('all seated', () => clients.every((c) => lastRoom(c)?.yourSeat))
  redrive(clients)

  await check('[F0] setup: free room (stake 0) reaches match end', async () => {
    await until('playing', () => dbRoom()?.auth?.phase && dbRoom()!.auth.phase !== 'cutting' ? true : undefined, 60_000).catch(() => undefined)
    await kill()
    db((d) => {
      const row = d.prepare('SELECT snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { snapshot_json: string }
      const room = JSON.parse(row.snapshot_json)
      assert(!(room.config.stakeAmount > 0), 'room has a stake')
      room.game.authoritativeState.score.match = { teamA: 150, teamB: 150 }
      d.prepare('UPDATE active_room_snapshots SET snapshot_json = ? WHERE room_id = ?').run(JSON.stringify(room), roomId)
    })
    await start()
    for (const c of clients) { c.frames = []; await openWs(c); send(c, { type: 'resume_room', roomId, reconnectToken: c.token }) }
    await until('restored', () => clients.every((c) => lastRoom(c)))
    redrive(clients)
    await until('match-ended', () => lastRoom(clients[0]!)?.game?.authoritativePhase === 'match-ended', 360_000)
    await until('final settled (row removed)', () => dbRoom() === null, 15_000)
  })

  await check('[F1] free replay under a real lock: the new match is NOT started in RAM; refusal sent (room_action_unavailable, request_replay for the last voter, notice for the others); no snapshot', async () => {
    hold.add('cut'); hold.add('bid'); hold.add('play')
    for (const c of clients.slice(0, 3)) { send(c, { type: 'request_replay', roomId }); await sleep(200) }
    const m = marks(clients)
    await lock()
    send(clients[3]!, { type: 'request_replay', roomId })
    const err = await until('refusal', () => since(clients[3]!, m[3]!, (f) => f.type === 'error'), 15_000)
    await sleep(400)
    const during = dbRoom()
    unlock()
    assert(err.code === 'room_action_unavailable' && err.requestType === 'request_replay', JSON.stringify(err))
    const others = clients.slice(0, 3).map((c, i) => since(c, m[i]!, (f) => f.type === 'error'))
    assert(others.every((e) => e?.code === 'room_action_unavailable' && e.requestType == null), JSON.stringify(others))
    assert(during === null, 'snapshot written under lock')
    const startedInRam = clients.some((c, i) => c.frames.slice(m[i]).some((f) => f.type === 'room_snapshot' && f.game?.authoritativePhase !== 'match-ended'))
    assert(!startedInRam, 'new match broadcast without a durable snapshot')
    assert(lastRoom(clients[0]!)?.game?.authoritativePhase === 'match-ended', 'room left match-ended')
  })

  await check('[F2] after release: the free replay starts once with a durable initial snapshot (free replays remain possible)', async () => {
    for (const c of clients) { send(c, { type: 'request_replay', roomId }); await sleep(200) }
    const started = await until('new match durable', () => { const d = dbRoom(); return d !== null && d.auth?.phase !== 'match-ended' ? d : undefined }, 20_000)
    await until('broadcast', () => lastRoom(clients[0]!)?.game?.authoritativePhase !== 'match-ended', 10_000)
    assert(count("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'stake_debit'", `${roomId}:%`) === 0, 'stake debited for a free replay')
    assert(started.v > 0 && exitCode === 'running', 'state')
  })
} finally {
  if (lockDb) unlock()
  await kill()
  await sleep(300)
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failed > 0) console.log(out.split('\n').filter((l) => /room-write|room-snapshot|belot-settlement|replay|sqlite-error|Error/.test(l)).slice(-60).join('\n'))
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

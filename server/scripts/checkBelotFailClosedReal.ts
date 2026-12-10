/**
 * Етап 9Д.4Б — fail-closed игрово състояние при Белот с реален сървър
 * (изолирано копие, нова синтетична база, реални HTTP регистрации, 4 реални
 * WebSocket клиента на частна маса със залог, реален SQLite lock и симулирани
 * грешки през съществуващия fault injection).
 *
 *  [B1] отказано цепене (реален lock)          [B2] отказана обява
 *  [B3] отказана карта + клиентски resync       [B4] записан, но докладван като неуспешен кандидат (веднъж)
 *  [B5] замразяване (нечетима проверка) + reconnect + повторен опит → потвърден запис точно веднъж
 *  [B6] замразяване → доказано незаписан → отказ, след това нормален ход
 *  [B7] неуспешен worker запис (симулиран BUSY) — поемане от бот, преход scoring → нов рунд не се публикува до записа
 *  [B8] отказано връщане на контрола           [B9] отказани декларации
 *  [B10] рестарт веднага след отказ
 *  [B11] край на мача: условното изтриване BUSY ×4 → без match-ended и изплащане; после 1 изтрит ред → веднъж
 *  [B15] финал при ЛИПСВАЩ ред преди изтриването + неясен резултат (IOERR) → замразяване, без match-ended,
 *        payout и onApplied; липсата на ред не е доказателство
 *  [B12] отказан глас за реванш + нормален реванш (нов мач)
 *  [B13] отказан изход: без санкция и без освобождаване; след това изход веднъж
 *  [B14] без отказани монотонни записи при нормална игра (присъствие, рестарт, реванш)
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
import { detectServerDeclarationsInHand } from '../src/game/declarations/detectServerDeclarationsInHand.js'
import { validateServerDeclarationKeysForPlay } from '../src/game/submitServerPlayCard.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
  finally { if (lockDb) unlock() }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nBelot fail-closed — real server (Етап 9Д.4Б)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-belot-9d4b-real-'))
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
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'belot-9d4b-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
function fault(action: 'add' | 'clear' | 'status', rule?: Record<string, unknown>): Promise<any> {
  const id = ++ipcSeq
  return new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error('ipc timeout')), 10_000)
    const onMessage = (m: any) => { if (m?.kind === 'sqlite-fault-ack' && m.id === id) { clearTimeout(timer); child!.off('message', onMessage); done(m) } }
    child!.on('message', onMessage)
    child!.send({ kind: 'sqlite-fault', action, id, rule: rule && { ...rule, id: `r${id}` } })
  })
}
// Етап 11.2: еднаквите грешки в лога се обобщават, затова неуспешните записи се
// броят по задействанията на самото правило, а не по редове.
async function untilFaultHits(label: string, added: { id: number }, hits: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await fault('status')
    if ((status.summary.find((r: any) => r.id === `r${added.id}`)?.hits ?? 0) >= hits) return
    await sleep(25)
  }
  throw new Error(`timeout: ${label}`)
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
    body: JSON.stringify({ email: `b9d4b-${randomUUID()}@example.test`, displayName: `B4${tag}${randomUUID().slice(0, 6)}`, password: 'Belot9d4bCheck!', gender: 'male', visitorId: randomUUID() }) })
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
const DELETE_ROOM = 'UPDATE active_room_snapshots\\s+SET snapshot_version' // 9Д.4В: финал = траен маркер (условно UPDATE до finished)
const completionRows = () => db((d) => d.prepare('SELECT match_scope, profile_id FROM belot_match_completion_ledger WHERE room_id = ?').all(roomId) as Array<{ match_scope: string; profile_id: string }>)
const VERIFY_READ = 'SELECT state_version, snapshot_json, room_status\\s+FROM active_room_snapshots'
const payoutRows = (scopePrefix: string) => db((d) => d.prepare("SELECT profile_id, room_id FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'").all(`${scopePrefix}:%`) as Array<{ profile_id: string; room_id: string }>)

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid
  const clients = [await register('a'), await register('b'), await register('c'), await register('d')]
  const [host] = clients
  send(host!, { type: 'create_private_room', stake: 5000, isLocked: false, humanTurnTimeoutMs: 10000 })
  const created = await until('private room', () => host!.frames.find((f) => f.type === 'private_room_updated'))
  const pr = created.room.id
  send(clients[1]!, { type: 'join_private_room', privateRoomId: pr, team: 'A', slotIndex: 1 }); await sleep(300)
  send(clients[2]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 0 }); await sleep(300)
  send(clients[3]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 1 })
  const full = await until('room full', () => host!.frames.find((f) => f.type === 'private_room_full'), 20_000)
  roomId = full.roomId
  for (const c of clients) { const f = lastRoom(c); if (f) drive(c, f) }

  await check('[B1] refused cut under a real lock: controlled error, no broadcast, DB unchanged; after release the cut applies', async () => {
    const cutter = await until('cutter', () => clients.find((c) => lastRoom(c)?.game?.cutting?.canSubmitCut), 40_000)
    const signature = sig(lastRoom(cutter)); const v0 = dbRoom()!.v; const m = marks(clients); const a0 = cutter.frames.length
    await lock()
    send(cutter, { type: 'submit_cut_index', roomId, cutIndex: 16 })
    const err = await until('refusal', () => since(cutter, a0, (f) => f.type === 'error'))
    await sleep(300)
    const during = dbRoom()!.v
    unlock()
    assertControlledRefusal(err, 'submit_cut_index')
    assert.equal(noGameBroadcast(clients, m, signature), null)
    assert.equal(during, v0)
    release('cut', clients)
    await until('cut applied', () => dbRoom()!.v > v0 && dbRoom()!.auth?.phase !== 'cutting')
  })

  await check('[B2] refused bid under a real lock: no entry stored or broadcast; after release the bid applies', async () => {
    const bidder = await until('bidder', () => clients.find((c) => lastRoom(c)?.game?.bidding?.canSubmitBid), 40_000)
    const signature = sig(lastRoom(bidder)); const before = dbRoom()!; const m = marks(clients); const a0 = bidder.frames.length
    await lock()
    send(bidder, { type: 'submit_bid_action', roomId, action: { type: 'pass' } })
    const err = await until('refusal', () => since(bidder, a0, (f) => f.type === 'error'))
    await sleep(300)
    const during = dbRoom()!
    unlock()
    assertControlledRefusal(err, 'submit_bid_action')
    assert.equal(noGameBroadcast(clients, m, signature), null)
    assert(during.v === before.v && during.auth.bidding.entries.length === before.auth.bidding.entries.length)
    release('bid', clients)
    await until('bid applied', () => dbRoom()!.auth.bidding.entries.length > before.auth.bidding.entries.length || dbRoom()!.auth.phase === 'playing')
  })

  let actor: Client
  await check('[B3] refused card under a real lock; client resync (resume_room) shows the confirmed state', async () => {
    actor = await until('turn', () => turnClient(clients), 60_000)
    const f0 = lastRoom(actor); const cardId = f0.game.playing.validCardIds[0]
    const signature = sig(f0); const v0 = dbRoom()!.v; const m = marks(clients); const a0 = actor.frames.length
    await lock()
    send(actor, { type: 'submit_play_card', roomId, cardId })
    const err = await until('refusal', () => since(actor, a0, (f) => f.type === 'error'))
    await sleep(300)
    const during = dbRoom()!
    unlock()
    assertControlledRefusal(err, 'submit_play_card')
    assert.equal(noGameBroadcast(clients, m, signature), null)
    assert(during.v === v0 && handHas(during.auth, actor.seat!, cardId), 'card persisted')
    const r0 = actor.frames.length
    send(actor, { type: 'resume_room', roomId, reconnectToken: actor.token })
    await until('room_resumed', () => since(actor, r0, (f) => f.type === 'room_resumed'))
    const snap = await until('resync snapshot', () => since(actor, r0, (f) => f.type === 'room_snapshot' && f.roomId === roomId))
    assert(snap.game.playing.validCardIds.includes(cardId) && sig(snap) === signature, 'resync shows a different state')
  })

  await check('[B4] written but reported as failed (IOERR after the UPSERT): verified → applied exactly once, no error', async () => {
    const f0 = lastRoom(actor); const cardId = f0.game.playing.validCardIds[0]; const v0 = dbRoom()!.v; const a0 = actor.frames.length
    const frozen0 = lines(/\[room-write\] room FROZEN/).length
    await fault('add', { sql: UPSERT, methods: ['run'], after: true, errcode: 10, errstr: 'disk I/O error', remaining: 1, args: roomId })
    send(actor, { type: 'submit_play_card', roomId, cardId })
    await until('card broadcast', () => since(actor, a0, (f) => f.type === 'room_snapshot' && JSON.stringify(f.game?.playing?.currentTrickPlays ?? []).includes(`"${cardId}"`)))
    await sleep(300)
    const after = dbRoom()!
    await fault('clear')
    assert(!since(actor, a0, (f) => f.type === 'error'), 'error sent for a written candidate')
    assert(after.v === v0 + 1 && !handHas(after.auth, actor.seat!, cardId), `v ${v0}->${after.v}`)
    assert.equal(playedCount(after.auth, cardId), 1)
    assert.equal(lines(/\[room-write\] room FROZEN/).length, frozen0)
  })

  await check('[B5] unknown write + unreadable verification → room frozen (no broadcast, retries refused, reconnect sees the confirmed state) → verified written → applied once', async () => {
    const a = await until('next turn', () => turnClient(clients))
    const f0 = lastRoom(a); const cardId = f0.game.playing.validCardIds[0]; const signature = sig(f0); const v0 = dbRoom()!.v
    const other = clients.find((c) => c !== a)!
    const m = marks(clients); const a0 = a.frames.length
    await fault('add', { sql: UPSERT, methods: ['run'], after: true, errcode: 10, errstr: 'disk I/O error', remaining: 1, args: roomId })
    await fault('add', { sql: VERIFY_READ, methods: ['get'], errcode: 10, errstr: 'disk I/O error', remaining: 4 })
    send(a, { type: 'submit_play_card', roomId, cardId })
    const err = await until('frozen refusal', () => since(a, a0, (f) => f.type === 'error'))
    assertControlledRefusal(err, 'submit_play_card')
    await until('frozen log', () => lines(/\[room-write\] room FROZEN/).length > 0)
    // повторен опит по време на замразяването → отказ
    const a1 = a.frames.length
    send(a, { type: 'submit_play_card', roomId, cardId })
    assertControlledRefusal(await until('retry refusal', () => since(a, a1, (f) => f.type === 'error')), 'submit_play_card')
    // reconnect по време на замразяването → потвърденото (старо) състояние
    other.ws.close(); await sleep(300)
    other.frames = []
    await openWs(other)
    send(other, { type: 'resume_room', roomId, reconnectToken: other.token })
    await until('resumed', () => other.frames.find((f) => f.type === 'room_resumed'))
    const resumedSnap = await until('resumed snapshot', () => other.frames.find((f) => f.type === 'room_snapshot' && f.roomId === roomId))
    assert.equal(sig(resumedSnap), signature)
    assert.equal(noGameBroadcast(clients.filter((c) => c !== other), m.filter((_, i) => clients[i] !== other), signature), null)
    assert(dbRoom()!.v === v0 + 1, 'candidate is in the DB (written before the IOERR)')
    // потвърждение: следващата успешна проверка → същият кандидат, веднъж
    await until('unfrozen', () => lines(/\[room-write\] room unfrozen .* result=written/).length > 0, 20_000)
    await until('card broadcast', () => since(a, a0, (f) => f.type === 'room_snapshot' && JSON.stringify(f.game?.playing?.currentTrickPlays ?? f.game?.playing ?? []).includes(`"${cardId}"`)))
    await sleep(300)
    await fault('clear')
    const after = dbRoom()!
    assert(after.v === v0 + 1 && !handHas(after.auth, a.seat!, cardId), `v ${v0}->${after.v}`)
    const seatOfOther = after.room.seats[other.seat!].participant
    assert(seatOfOther.isConnected === true, 'presence of the reconnected client was not merged')
  })

  await check('[B6] unknown write (not executed) → frozen → verified NOT written → unfrozen; then the move applies normally', async () => {
    const a = await until('next turn', () => turnClient(clients))
    const f0 = lastRoom(a); const cardId = f0.game.playing.validCardIds[0]; const v0 = dbRoom()!.v; const a0 = a.frames.length
    const absent0 = lines(/\[room-write\] room unfrozen .* result=absent/).length
    await fault('add', { sql: UPSERT, methods: ['run'], errcode: 10, errstr: 'disk I/O error', remaining: 1, args: roomId })
    await fault('add', { sql: VERIFY_READ, methods: ['get'], errcode: 10, errstr: 'disk I/O error', remaining: 1 })
    send(a, { type: 'submit_play_card', roomId, cardId })
    assertControlledRefusal(await until('refusal', () => since(a, a0, (f) => f.type === 'error')), 'submit_play_card')
    await until('unfrozen absent', () => lines(/\[room-write\] room unfrozen .* result=absent/).length > absent0, 10_000)
    await fault('clear')
    const during = dbRoom()!
    assert(during.v === v0 && handHas(during.auth, a.seat!, cardId), 'not-written candidate visible in DB')
    const a1 = a.frames.length
    send(a, { type: 'submit_play_card', roomId, cardId })
    await until('applied', () => since(a, a1, (f) => f.type === 'room_snapshot' && JSON.stringify(f.game?.playing ?? null).includes(`"${cardId}"`)))
    assert.equal(dbRoom()!.v, v0 + 1)
  })

  let botSeatClient: Client
  await check('[B7] worker write fails (simulated SQLITE_BUSY on the worker write; bot takeover, then scoring → next round): nothing published until durable, then applied', async () => {
    // Тук грешката е СИМУЛИРАНА (както преди 9Д.5). След 9Д.5 mute sweep-ът вече не
    // блокира event loop-а при реален lock (stage-9d5-busy-timeout.md), т.е. реален
    // lock за worker пътя вече е възможен — не е добавян в тази стъпка.
    // човек изпуска хода → поемане от бот (worker кандидат); ботът играе за него
    botSeatClient = await until('turn', () => turnClient(clients))
    heldClients.add(botSeatClient.tag)
    release('play', clients)
    await until('bot takeover', () => dbRoom()!.auth.players[botSeatClient.seat!].controlledByBot === true, 30_000)
    // детерминистичен worker преход: „scoring“ се показва 5 s, после worker-ът го придвижва
    await until('scoring', () => lastRoom(clients[0]!)?.game?.authoritativePhase === 'scoring', 120_000)
    await sleep(300)
    const signature = sig(lastRoom(clients[0]!)); const m = marks(clients); const v0 = dbRoom()!.v
    const failLines = () => lines(/\[game-worker-tick\] Failed to persist candidate/).length
    const fail0 = failLines()
    const added = await fault('add', { sql: UPSERT, methods: ['run'], errcode: 5, errstr: 'database is locked', remaining: 12, args: roomId })
    await untilFaultHits('4 failed worker writes', added, 4, 20_000)
    await until('persist failure logged', () => failLines() > fail0, 5_000)
    assert(lines(/\[game-worker-tick\] Failed to persist candidate/).at(-1)!.includes(`roomId=${roomId}`), 'roomId in the log line')
    assert(failLines() - fail0 < 4, 'identical failures must be summarized, not repeated')
    const during = dbRoom()!.v
    const broadcast = noGameBroadcast(clients, m, signature)
    await fault('clear')
    assert.equal(broadcast, null)
    assert.equal(during, v0)
    assert.equal(lines(/\[room-write\] room FROZEN .*origin=worker/).length, 0, 'certain BUSY must not freeze the room')
    await until('transition applied', () => dbRoom()!.v > v0 && lastRoom(clients[0]!)?.game?.authoritativePhase !== 'scoring', 15_000)
  })

  await check('[B8] refused resume_human_control under a real lock; after release control returns', async () => {
    const c = botSeatClient; const a0 = c.frames.length; const v0 = dbRoom()!.v
    await lock()
    send(c, { type: 'resume_human_control', roomId })
    const err = await until('refusal', () => since(c, a0, (f) => f.type === 'error'))
    await sleep(200)
    const during = dbRoom()!
    unlock()
    assertControlledRefusal(err, 'resume_human_control')
    assert(during.v === v0 && during.auth.players[c.seat!].controlledByBot === true)
    heldClients.delete(c.tag)
    send(c, { type: 'resume_human_control', roomId })
    await until('control returned', () => dbRoom()!.auth.players[c.seat!].controlledByBot === false, 10_000)
    release('play', clients)
  })

  await check('[B9] refused declarations under a real lock (card + declaration keys): nothing stored; after release declared once', async () => {
    let target: { c: Client; cardId: string; keys: string[] } | null = null
    declarationProbe = (c, f) => {
      if (target !== null) return target.c === c
      const p = f.game.playing
      if (p.completedTricksCount !== 0) return false
      const state = dbRoom()?.auth
      if (!state?.playing) return false
      for (const candidate of detectServerDeclarationsInHand(state.hands[c.seat!], state.bidding.winningBid)) {
        if (candidate.type === 'belote') continue
        for (const cardId of p.validCardIds) {
          if (validateServerDeclarationKeysForPlay(state, c.seat as never, cardId, [candidate.key]).ok) { target = { c, cardId, keys: [candidate.key] }; return true }
        }
      }
      return false
    }
    redrive(clients)
    const t = await until('declaration opportunity', () => target, 240_000) as { c: Client; cardId: string; keys: string[] }
    const v0 = dbRoom()!.v; const decl0 = dbRoom()!.auth.declarations.length; const m = marks(clients); const signature = sig(lastRoom(t.c)); const a0 = t.c.frames.length
    await lock()
    send(t.c, { type: 'submit_play_card', roomId, cardId: t.cardId, declarationKeys: t.keys })
    const err = await until('refusal', () => since(t.c, a0, (f) => f.type === 'error'))
    await sleep(200)
    const during = dbRoom()!
    unlock()
    assertControlledRefusal(err, 'submit_play_card')
    assert.equal(noGameBroadcast(clients, m, signature), null)
    assert(during.v === v0 && during.auth.declarations.length === decl0 && handHas(during.auth, t.c.seat!, t.cardId))
    send(t.c, { type: 'submit_play_card', roomId, cardId: t.cardId, declarationKeys: t.keys })
    await until('declared', () => dbRoom()!.v === v0 + 1)
    const declared = dbRoom()!.auth.declarations.filter((d: any) => d.seat === t.c.seat && d.key === t.keys[0])
    assert.equal(declared.length, 1)
    declarationProbe = null
    redrive(clients)
  })

  await check('[B10] restart immediately after a refused card: the durable state is restored (card still in hand)', async () => {
    hold.add('play')
    await sleep(1_500) // вече изпратените ходове се прилагат
    const a = await until('turn', () => { const seat = dbRoom()?.auth?.playing?.currentTurnSeat; return clients.find((c) => c.seat === seat && lastRoom(c)?.game?.playing?.currentTurnSeat === seat && lastRoom(c)?.game?.playing?.validCardIds?.length) }, 60_000)
    const cardId = lastRoom(a).game.playing.validCardIds[0]; const v0 = dbRoom()!.v; const a0 = a.frames.length
    await lock()
    send(a, { type: 'submit_play_card', roomId, cardId })
    assertControlledRefusal(await until('refusal', () => since(a, a0, (f) => f.type === 'error')), 'submit_play_card')
    await kill()
    unlock()
    const stored = dbRoom()!
    assert(stored.v === v0 && handHas(stored.auth, a.seat!, cardId))
    // ускоряване на края на мача (синтетична база): резултат 150:150 → следващото раздаване решава мача
    db((d) => {
      const row = d.prepare('SELECT snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { snapshot_json: string }
      const room = JSON.parse(row.snapshot_json)
      room.game.authoritativeState.score.match = { teamA: 150, teamB: 150 }
      d.prepare('UPDATE active_room_snapshots SET snapshot_json = ? WHERE room_id = ?').run(JSON.stringify(room), roomId)
    })
    await start()
    assert(child!.pid !== pid)
    for (const c of clients) { c.frames = []; await openWs(c); send(c, { type: 'resume_room', roomId, reconnectToken: c.token }) }
    const snap = await until('restored snapshot', () => lastRoom(a))
    assert(snap.game.playing.validCardIds.includes(cardId), 'restored state lost the card')
    release('play', clients)
  })

  await check('[B11] end of match: final conditional DELETE BUSY ×4 → no match-ended, no payout; then 1 row deleted → match-ended and payout exactly once', async () => {
    const added = await fault('add', { sql: DELETE_ROOM, methods: ['run'], errcode: 5, errstr: 'database is locked', remaining: 4, args: roomId })
    const m = marks(clients)
    await untilFaultHits('4 failed final writes', added, 4, 360_000)
    const sawEnd = clients.some((c, i) => c.frames.slice(m[i]).some((x) => x.type === 'room_snapshot' && x.game?.authoritativePhase === 'match-ended'))
    const payoutsBefore = payoutRows(roomId).length
    assert(!sawEnd && payoutsBefore === 0, `match-ended broadcast=${sawEnd} payouts=${payoutsBefore}`)
    await until('match-ended broadcast', () => lastRoom(clients[0]!)?.game?.authoritativePhase === 'match-ended', 15_000)
    await sleep(2_000)
    await fault('clear')
    const payouts = payoutRows(roomId)
    // по един ред на участник за ЕДИН мач (match_scope)
    const completion = completionRows()
    assert.equal(payouts.length, 2, JSON.stringify(payouts))
    assert.equal(new Set(payouts.map((p) => p.profile_id)).size, 2)
    assert(completion.length === 4 && new Set(completion.map((r) => r.profile_id)).size === 4 && new Set(completion.map((r) => r.match_scope)).size === 1, JSON.stringify(completion))
    assert.equal(lines(/\[room-write\] room FROZEN .*origin=worker/).length, 0)
    // приключил мач = изтрит snapshot ред (status=finished)
    assert.equal(dbRoom(), null)
  })

  await check('[B12] refused replay vote under a real lock (no vote broadcast); then a normal replay starts a new match', async () => {
    // при match-ended snapshot редът вече е изтрит — трайният ефект на гласа е
    // изтриването (no-op); под lock то също е отказано (BUSY) → контролиран отказ
    const a0 = clients[0]!.frames.length; const m = marks(clients)
    await lock()
    send(clients[0]!, { type: 'request_replay', roomId })
    const err = await until('refusal', () => since(clients[0]!, a0, (f) => f.type === 'error'))
    await sleep(200)
    const during = dbRoom()
    unlock()
    assertControlledRefusal(err, 'request_replay')
    assert.equal(during, null)
    const voteBroadcast = clients.some((c, i) => c.frames.slice(m[i]).some((f) => f.type === 'room_snapshot' && JSON.stringify(f).includes('"replayVotes":["')))
    assert(!voteBroadcast, 'refused vote was broadcast')
    hold.add('cut'); hold.add('bid'); hold.add('play')
    for (const c of clients) { send(c, { type: 'request_replay', roomId }); await sleep(150) }
    await until('new match', () => { const d = dbRoom(); return d !== null && d.auth?.phase !== 'match-ended' ? d : undefined }, 20_000)
    const debits = db((d) => d.prepare("SELECT DISTINCT room_id FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'stake_debit'").all(`${roomId}:%`) as Array<{ room_id: string }>)
    assert.equal(debits.length, 2, JSON.stringify(debits))
  })

  await check('[B13] refused leave under a real lock: no penalty, participant not released; after release leave applies once', async () => {
    const c = clients[3]!; const a0 = c.frames.length
    const wallet0 = db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(c.profileId) as { b: number }).b)
    const penalties = () => db((d) => (d.prepare('SELECT COUNT(*) n FROM table_exit_penalties WHERE room_id = ? AND profile_id = ?').get(roomId, c.profileId) as { n: number }).n)
    await lock()
    send(c, { type: 'leave_active_room', roomId, acceptPenalty: true })
    const err = await until('refusal', () => since(c, a0, (f) => f.type === 'error'))
    await sleep(200)
    const during = dbRoom()!
    unlock()
    assertControlledRefusal(err, 'leave_active_room')
    const wallet1 = db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(c.profileId) as { b: number }).b)
    assert(penalties() === 0 && wallet1 === wallet0, `penalty rows=${penalties()} wallet ${wallet0}->${wallet1}`)
    assert(during.room.seats[c.seat!].participant.permanentlyLeftAt === null)
    const a1 = c.frames.length
    send(c, { type: 'leave_active_room', roomId, acceptPenalty: true })
    const left = await until('left', () => since(c, a1, (f) => f.type === 'left_active_room'))
    const after = dbRoom()!
    assert(after.room.seats[c.seat!].participant.permanentlyLeftAt !== null)
    assert(penalties() === (left.penalty ? 1 : 0), `penalty rows=${penalties()} msg=${JSON.stringify(left.penalty)}`)
  })

  await check('[B15] final with the row MISSING before the DELETE + unclear result (IOERR): absence is not proof → frozen; no match-ended, no payout, no onApplied (completion ledger); stays frozen on rechecks', async () => {
    // рестарт с резултат 150:150 → следващото раздаване на втория мач решава мача
    await kill()
    db((d) => {
      const row = d.prepare('SELECT snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { snapshot_json: string }
      const room = JSON.parse(row.snapshot_json)
      room.game.authoritativeState.score.match = { teamA: 150, teamB: 150 }
      d.prepare('UPDATE active_room_snapshots SET snapshot_json = ? WHERE room_id = ?').run(JSON.stringify(room), roomId)
    })
    await start()
    const players = clients.slice(0, 3)
    for (const c of players) { c.frames = []; await openWs(c); send(c, { type: 'resume_room', roomId, reconnectToken: c.token }) }
    await until('restored', () => players.every((c) => lastRoom(c)))
    hold.clear(); redrive(players)
    const payouts0 = payoutRows(roomId).length
    const completion0 = completionRows().length
    await fault('add', { sql: DELETE_ROOM, methods: ['run'], after: true, errcode: 10, errstr: 'disk I/O error', remaining: 1, args: roomId })
    const m = marks(players)
    // на всяко „scoring“: редът изчезва отвън (ако не е финалът, следващият запис го създава отново)
    const handled = new Set<string>()
    const deadline = Date.now() + 360_000
    while (lines(/\[room-write\] room FROZEN .*origin=worker/).length === 0) {
      assert(Date.now() < deadline, 'final not reached')
      const f = lastRoom(players[0]!)
      const key = JSON.stringify(f?.score ?? null)
      if (f?.game?.authoritativePhase === 'scoring' && !handled.has(key)) {
        handled.add(key)
        db((d) => d.prepare('DELETE FROM active_room_snapshots WHERE room_id = ?').run(roomId))
      }
      await sleep(20)
    }
    await sleep(4_000) // повторни проверки (0,5 + 1 + 2 s): редът липсва → остава неясно
    const sawEnd = players.some((c, i) => c.frames.slice(m[i]).some((x) => x.type === 'room_snapshot' && x.game?.authoritativePhase === 'match-ended'))
    await fault('clear')
    assert(!sawEnd, 'match-ended broadcast without a proven final')
    assert.equal(payoutRows(roomId).length, payouts0, 'payout without a proven final')
    assert.equal(completionRows().length, completion0, 'onApplied (completion ledger) ran without a proven final')
    assert.equal(lines(/\[room-write\] room unfrozen .*origin=worker/).length, 0, 'unfrozen on a missing row')
    assert.equal(dbRoom(), null)
    assert.equal(exitCode, 'running')
  })

  await check('[B14] no rejected monotonic writes during normal play / presence / restart / replay; server alive', () => {
    assert.equal(lines(/\[room-snapshot\] write rejected/).length, 0, lines(/write rejected/).join('\n'))
    assert.equal(lines(/apply after unfreeze failed/).length, 0)
    assert.equal(exitCode, 'running')
  })
} finally {
  if (process.env.CHECK_SERVER_LOG) { const { writeFileSync } = await import('node:fs'); writeFileSync(process.env.CHECK_SERVER_LOG, out) }
  if (lockDb) unlock()
  await kill()
  await sleep(300)
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failed > 0) console.log(out.split('\n').filter((l) => /room-write|room-snapshot|game-worker-tick|sqlite-error|Error/.test(l)).slice(-60).join('\n'))
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

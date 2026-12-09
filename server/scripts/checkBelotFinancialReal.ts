/**
 * Етап 9Д.4В — финансови защити при Белот с реален сървър (изолирано копие,
 * нова база, 4 реални WebSocket клиента, реален lock, IPC fault injection).
 *
 *  [R1] старт на частна маса: BUSY в атомарния старт → отказ без удържане, участниците са освободени
 *       (реален lock спира още join_private_room; реален lock върху старта — checkBelotFinancialGuards [S4]);
 *  [R2] неясен старт (IOERR при COMMIT + нечетима проверка) → задържани участници, нищо не се праща;
 *       проверката потвърждава → стартира веднъж, всеки залог веднъж;
 *  [R3] финал с временно неуспешно изплащане → трайният маркер остава; довършено БЕЗ рестарт, веднъж;
 *  [R4] реванш под реален lock → отказ без удържане; после реванш с всеки залог веднъж;
 *  [R5] срив между трайния финал и completion ledger + изплащане → маркерът оцелява; boot довършва веднъж;
 *  [R6] общо: 8 удържания, 4 изплащания, без задържани случаи.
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
console.log('\nBelot financial guards — real server (Етап 9Д.4В)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-belot-9d4c-real-'))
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


// ─── Етап 9Д.4В: помощни функции ─────────────────────────────────────────────
const STAKE = 5000
const count = (sql: string, ...params: unknown[]) => db((d) => (d.prepare(sql).get(...(params as never[])) as { n: number }).n)
const debitsFor = (scope: string) => count("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id = ? AND entry_type = 'stake_debit'", scope)
const allDebits = () => count("SELECT COUNT(*) n FROM match_economy_ledger WHERE entry_type = 'stake_debit'")
const payoutsFor = (scope: string) => db((d) => d.prepare("SELECT profile_id FROM match_economy_ledger WHERE room_id = ? AND entry_type = 'winner_payout'").all(scope) as Array<{ profile_id: string }>)
const completionFor = (scope: string) => count('SELECT COUNT(*) n FROM belot_match_completion_ledger WHERE match_scope = ?', scope)
const markerOf = (rid: string) => db((d) => d.prepare("SELECT state_version v FROM active_room_snapshots WHERE room_id = ? AND room_status = 'finished'").get(rid) as { v: number } | undefined)
const heldCount = () => count('SELECT COUNT(*) n FROM belot_held_payouts')
const walletOf = (c: Client) => count('SELECT yellow_coins_balance n FROM profile_wallets WHERE profile_id = ?', c.profileId)

async function openPrivateRoom(clients: Client[], beforeLastJoin?: () => Promise<void>): Promise<number[]> {
  const marks0 = marks(clients)
  send(clients[0]!, { type: 'create_private_room', stake: STAKE, isLocked: false, humanTurnTimeoutMs: 10000 })
  const created = await until('private room', () => since(clients[0]!, marks0[0]!, (f) => f.type === 'private_room_updated'))
  const pr = created.room.id
  send(clients[1]!, { type: 'join_private_room', privateRoomId: pr, team: 'A', slotIndex: 1 }); await sleep(300)
  send(clients[2]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 0 }); await sleep(300)
  if (beforeLastJoin) await beforeLastJoin()
  send(clients[3]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 1 })
  return marks0
}
async function restartWithScore(players: Client[]) {
  await kill()
  db((d) => {
    const row = d.prepare('SELECT snapshot_json FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { snapshot_json: string }
    const room = JSON.parse(row.snapshot_json)
    room.game.authoritativeState.score.match = { teamA: 150, teamB: 150 }
    d.prepare('UPDATE active_room_snapshots SET snapshot_json = ? WHERE room_id = ?').run(JSON.stringify(room), roomId)
  })
  await start()
  for (const c of players) { c.frames = []; await openWs(c); send(c, { type: 'resume_room', roomId, reconnectToken: c.token }) }
  await until('restored', () => players.every((c) => lastRoom(c)))
  hold.clear(); redrive(players)
}
const COMPLETION_INSERT = 'INSERT OR IGNORE INTO belot_match_completion_ledger'
const LEDGER_INSERT = 'INSERT INTO match_economy_ledger'

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const clients = [await register('a'), await register('b'), await register('c'), await register('d')]

  // Реален lock тук спира още join_private_room (самото влизане пише в базата),
  // затова стартовата транзакция получава симулиран BUSY; реален lock върху
  // атомарния старт — checkBelotFinancialGuards [S4].
  await check('[R1] private room start refused (BUSY inside the atomic start): no debit, no snapshot; members released (private_room_expired)', async () => {
    const debits0 = allDebits()
    const m = await openPrivateRoom(clients, async () => { await fault('add', { sql: 'yellow_coins_balance = yellow_coins_balance -', methods: ['run'], errcode: 5, errstr: 'database is locked', remaining: 1 }) })
    await until('expired', () => clients.every((c, i) => since(c, m[i]!, (f) => f.type === 'private_room_expired')), 15_000)
    await sleep(300)
    await fault('clear')
    assert.equal(allDebits(), debits0)
    assert(clients.every((c, i) => !since(c, m[i]!, (f) => f.type === 'room_snapshot' || f.type === 'private_room_full')), 'room started under lock')
    assert(lines(/\[private-room\] match start refused \(storage\)/).length > 0, 'refusal log')
  })

  let scope1 = ''
  await check('[R2] unclear start (COMMIT IOERR + unreadable verification): participants held, nothing sent; verified → started once, each stake once', async () => {
    const wallets0 = clients.map(walletOf)
    await fault('add', { sql: 'INSERT INTO active_room_snapshots', methods: ['run'], remaining: 1, arm: [
      { sql: '^COMMIT', methods: ['exec'], after: true, errcode: 10, errstr: 'disk I/O error', remaining: 1 },
      { sql: 'SELECT state_version, snapshot_json, room_status', methods: ['get'], errcode: 10, errstr: 'disk I/O error', remaining: 3 },
    ] })
    const m = await openPrivateRoom(clients)
    await until('unknown start', () => lines(/\[private-room\] match start UNKNOWN/).length > 0, 15_000)
    await sleep(600)
    const sentWhilePending = clients.some((c, i) => since(c, m[i]!, (f) => f.type === 'room_snapshot' || f.type === 'private_room_full' || f.type === 'private_room_expired'))
    await until('verified', () => lines(/\[room-write\] room unfrozen .*action=private_room_start result=written/).length > 0, 20_000)
    const full = await until('private_room_full', () => since(clients[0]!, m[0]!, (f) => f.type === 'private_room_full'), 10_000)
    await fault('clear')
    roomId = full.roomId
    assert(!sentWhilePending, 'unconfirmed start was sent or participants released')
    await until('snapshots', () => clients.every((c) => lastRoom(c)))
    const startVersion = dbRoom()!.v
    scope1 = `${roomId}:v${startVersion}`
    assert.equal(debitsFor(scope1), 4)
    clients.forEach((c, i) => assert.equal(walletOf(c), wallets0[i]! - STAKE, `wallet ${c.tag}`))
  })

  let finalScope1 = ''
  await check('[R3] final with a transient payout failure: durable final marker kept (no loss), completion ledger written; settled WITHOUT restart by the retry timer; paid once', async () => {
    await restartWithScore(clients)
    await fault('add', { sql: LEDGER_INSERT, methods: ['run'], args: 'winner_payout', errcode: 5, errstr: 'database is locked', remaining: 1 })
    await until('final not settled', () => lines(/\[belot-settlement\] final NOT settled/).length > 0, 360_000)
    const marker = markerOf(roomId)
    assert(marker !== undefined, 'final marker missing')
    finalScope1 = `${roomId}:v${marker.v}`
    assert(payoutsFor(finalScope1).length === 0 && completionFor(finalScope1) === 4, `payouts=${payoutsFor(finalScope1).length} completion=${completionFor(finalScope1)}`)
    await until('settled without restart', () => lines(/\[belot-settlement\] final settled without restart/).length > 0, 90_000)
    await fault('clear')
    assert.equal(payoutsFor(finalScope1).length, 2)
    assert.equal(markerOf(roomId), undefined)
    assert.equal(heldCount(), 0)
  })

  let scope2 = ''
  await check('[R4] replay start under a real lock: refused, votes reset, no stake for the new match; then the replay starts with each stake once', async () => {
    await until('match-ended', () => lastRoom(clients[0]!)?.game?.authoritativePhase === 'match-ended', 15_000)
    hold.add('cut'); hold.add('bid'); hold.add('play')
    const debits0 = allDebits()
    for (const c of clients.slice(0, 3)) { send(c, { type: 'request_replay', roomId }); await sleep(200) }
    const a0 = clients[3]!.frames.length
    await lock()
    send(clients[3]!, { type: 'request_replay', roomId })
    const err = await until('refusal', () => since(clients[3]!, a0, (f) => f.type === 'error'), 15_000)
    await sleep(300)
    unlock()
    assert(err.code === 'room_action_unavailable' && !/sqlite|database|locked/i.test(err.message), JSON.stringify(err))
    assert.equal(allDebits(), debits0)
    assert(lastRoom(clients[0]!)?.game?.authoritativePhase === 'match-ended', 'replay started under lock')
    for (const c of clients) { send(c, { type: 'request_replay', roomId }); await sleep(200) }
    await until('new match', () => { const d = dbRoom(); return d !== null && d.auth?.phase !== 'match-ended' ? d : undefined }, 20_000)
    scope2 = `${roomId}:v${dbRoom()!.v}`
    assert.equal(debitsFor(scope2), 4)
    assert.equal(allDebits(), debits0 + 4)
  })

  await check('[R5] crash between the durable final and completion ledger + payout (both failed live): marker survives the restart; boot completes completion and payout exactly once', async () => {
    await restartWithScore(clients)
    await fault('add', { sql: COMPLETION_INSERT, methods: ['run'], errcode: 5, errstr: 'database is locked', remaining: 1 })
    await fault('add', { sql: LEDGER_INSERT, methods: ['run'], args: 'winner_payout', errcode: 5, errstr: 'database is locked', remaining: 1 })
    const notSettled0 = lines(/\[belot-settlement\] final NOT settled/).length
    await until('final not settled', () => lines(/\[belot-settlement\] final NOT settled/).length > notSettled0, 360_000)
    await kill() // срив веднага след трайния финал, преди completion ledger и изплащането
    const marker = markerOf(roomId)
    assert(marker !== undefined, 'marker lost')
    const finalScope2 = `${roomId}:v${marker.v}`
    assert(completionFor(finalScope2) === 0 && payoutsFor(finalScope2).length === 0, 'obligation partially written before the crash')
    await start()
    await until('boot settled', () => markerOf(roomId) === undefined, 20_000)
    assert.equal(completionFor(finalScope2), 4)
    assert.equal(payoutsFor(finalScope2).length, 2)
    assert.equal(heldCount(), 0)
  })

  await check('[R6] totals: two matches → 8 stake debits, 4 winner payouts (2 per final), no held cases, server alive', () => {
    assert.equal(debitsFor(scope1) + debitsFor(scope2), 8)
    assert.equal(count("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'", `${roomId}:%`), 4)
    assert.equal(heldCount(), 0)
    assert.equal(exitCode, 'running')
  })
} finally {
  if (process.env.CHECK_SERVER_LOG) { const { writeFileSync } = await import('node:fs'); writeFileSync(process.env.CHECK_SERVER_LOG, out) }
  if (lockDb) unlock()
  await kill()
  await sleep(300)
  await rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failed > 0) console.log(out.split('\n').filter((l) => /room-write|room-snapshot|belot-settlement|private-room|match-economy|sqlite-error|Error/.test(l)).slice(-60).join('\n'))
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

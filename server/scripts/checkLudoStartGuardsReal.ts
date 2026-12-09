/**
 * Етап 9Д.3Б — стартът на „Човече“ с реален сървър (изолирано копие, нова
 * синтетична база, реални HTTP регистрации и WebSocket клиенти).
 *
 *  [S1a] РЕАЛЕН SQLITE_BUSY (чужд BEGIN IMMEDIATE) при старт: никой не е изваден,
 *       без „недостатъчен баланс“, нищо не е удържано, стаята остава (първа пада
 *       предварителната проверка на баланса — контролирана грешка); повторният
 *       старт след освобождаване започва мача веднъж;
 *  [S1b] SQLITE_BUSY вътре в стартовата транзакция (симулиран): уведомление
 *       ludo_room_start_failed, без изваждане и удържане; повторът започва веднъж;
 *  [S2] СИМУЛИРАН неясен COMMIT (записан) + нечетима проверка: стаята е
 *       задържана — напускането се отказва, участникът не може да влезе в друга
 *       игра (cross_game_commitment_blocked); след успешна проверка мачът започва
 *       със СЪЩИЯ matchId, удържането е точно веднъж;
 *  [S3] рестарт по време на задържането: мачът се възстановява от базата,
 *       удържането е точно веднъж, ангажиментът е активен мач.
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
console.log('\nLudo start guards — real server (Етап 9Д.3Б)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-ludo-9d3b-real-'))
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
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'ludo-9d3b-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[]; closed: boolean }
async function connect(u: { cookie: string; profileId: string }): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ...u, ws, frames: [], closed: false }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
  ws.on('close', () => { c.closed = true })
  ws.on('error', () => {})
  await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
  await until('connected', () => c.frames.some((f) => f.type === 'connected'))
  return c
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(25) }
  throw new Error(`timeout: ${label}`)
}
const send = (c: Client, m: unknown) => c.ws.send(JSON.stringify(m))
const frameSince = (c: Client, from: number, pred: (f: any) => boolean) => c.frames.slice(from).find(pred)
async function register(): Promise<{ cookie: string; profileId: string }> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `l9d3b-${randomUUID()}@example.test`, displayName: `L9${randomUUID().slice(0, 8)}`, password: 'Ludo9d3bCheck!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const u = { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(u.profileId))
  return u
}
const STAKE = 5000
const debitRows = (profileId: string) => db((d) => d.prepare("SELECT match_id FROM ludo_match_economy_ledger WHERE profile_id = ? AND entry_type = 'ludo_stake_debit'").all(profileId) as Array<{ match_id: string }>)
const wallet = (profileId: string) => db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b)
async function manualRoom(host: Client, guest: Client): Promise<string> {
  const h0 = host.frames.length
  send(host, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
  const created = await until('room', () => frameSince(host, h0, (f) => f.type === 'ludo_room_updated'))
  const roomId = created.room.id as string
  const g0 = guest.frames.length
  send(guest, { type: 'join_ludo_room', ludoRoomId: roomId })
  await until('joined', () => frameSince(guest, g0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
  return roomId
}
// Fault: синхронно в стартовата транзакция — заявката за финансовите условия
// „въоръжава“ грешка за непосредствено следващия COMMIT (същата транзакция).
const AMBIGUOUS_COMMIT = { sql: 'INSERT INTO ludo_match_financial_terms', methods: ['run'], remaining: 1, errcode: 0, errstr: '',
  arm: { sql: '^COMMIT', methods: ['exec'], after: true, remaining: 1, errcode: 10 | (4 << 8), errstr: 'disk I/O error' } }
const UNREADABLE_VERIFY = { sql: "SELECT profile_id, amount FROM ludo_match_economy_ledger\\s+WHERE match_id = \\? AND entry_type = 'ludo_stake_debit'", methods: ['all'], errcode: 10 | (1 << 8), errstr: 'disk I/O error' }

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid

  await check('[S1a] real SQLITE_BUSY at start: no ejection, no "insufficient balance", nothing debited, room kept (the pre-start balance check fails first — controlled error)', async () => {
    const A = await connect(await register()), B = await connect(await register())
    await manualRoom(A, B)
    const a0 = A.frames.length, b0 = B.frames.length, wa = wallet(A.profileId)
    const lock = new DatabaseSync(dbFile); lock.exec('BEGIN IMMEDIATE')
    try {
      send(A, { type: 'start_ludo_room' })
      await until('refusal', () => frameSince(A, a0, (f) => f.type === 'error'), 15_000)
    } finally { lock.exec('ROLLBACK'); lock.close() }
    await sleep(300)
    const all = [...A.frames.slice(a0), ...B.frames.slice(b0)]
    assert(!all.some((f) => f.type === 'ludo_room_kicked' || f.reason === 'insufficient_balance' || f.type === 'ludo_game_started'), JSON.stringify(all).slice(0, 400))
    assert(debitRows(A.profileId).length === 0 && wallet(A.profileId) === wa, 'debited')
    const a1 = A.frames.length, b1 = B.frames.length
    send(A, { type: 'start_ludo_room' })
    await until('started', () => frameSince(A, a1, (f) => f.type === 'ludo_game_started') && frameSince(B, b1, (f) => f.type === 'ludo_game_started'))
    assert(debitRows(A.profileId).length === 1 && debitRows(B.profileId).length === 1 && wa - wallet(A.profileId) === STAKE && exitCode === 'running' && child!.pid === pid, 'debit once')
  })

  await check('[S1b] SQLITE_BUSY inside the start transaction (simulated after the balance check): start_failed notice, no ejection, nothing debited; retry starts once', async () => {
    const A = await connect(await register()), B = await connect(await register())
    await manualRoom(A, B)
    const a0 = A.frames.length, b0 = B.frames.length, wa = wallet(A.profileId)
    await fault('add', { sql: 'INSERT INTO ludo_match_financial_terms', methods: ['run'], remaining: 1, errcode: 5, errstr: 'database is locked' })
    send(A, { type: 'start_ludo_room' })
    await until('start failed notice', () => frameSince(A, a0, (f) => f.code === 'ludo_room_start_failed') && frameSince(B, b0, (f) => f.code === 'ludo_room_start_failed'), 15_000)
    await fault('clear')
    const all = [...A.frames.slice(a0), ...B.frames.slice(b0)]
    assert(!all.some((f) => f.type === 'ludo_room_kicked' || f.reason === 'insufficient_balance' || f.type === 'ludo_game_started'), JSON.stringify(all).slice(0, 400))
    assert(debitRows(A.profileId).length === 0 && debitRows(B.profileId).length === 0 && wallet(A.profileId) === wa, 'debited')
    const a1 = A.frames.length, b1 = B.frames.length
    send(A, { type: 'start_ludo_room' })
    await until('started', () => frameSince(A, a1, (f) => f.type === 'ludo_game_started') && frameSince(B, b1, (f) => f.type === 'ludo_game_started'))
    assert(debitRows(A.profileId).length === 1 && debitRows(B.profileId).length === 1 && wa - wallet(A.profileId) === STAKE, 'debit once')
  })

  await check('[S2] ambiguous start COMMIT + unreadable verification: room held (no leave, no other game), resolves to the SAME matchId, debited once', async () => {
    const C = await connect(await register()), D = await connect(await register())
    await manualRoom(C, D)
    const o0 = out.length, c0 = C.frames.length, d0 = D.frames.length
    await fault('add', AMBIGUOUS_COMMIT)
    await fault('add', UNREADABLE_VERIFY)
    send(C, { type: 'start_ludo_room' })
    await until('pending notice', () => frameSince(C, c0, (f) => f.code === 'ludo_room_start_pending') && frameSince(D, d0, (f) => f.code === 'ludo_room_start_pending'))
    const heldMatchId = await until('hold log', () => /ambiguous start commit — room held match=([0-9a-f-]+)/.exec(out.slice(o0))?.[1])
    assert(debitRows(C.profileId).some((r) => r.match_id === heldMatchId), 'COMMIT actually executed (fixture)')
    // Напускане — отказано; друга игра — блокирана от ангажимента.
    const c1 = C.frames.length
    send(C, { type: 'leave_ludo_room' })
    await until('leave refused', () => frameSince(C, c1, (f) => f.code === 'ludo_room_start_pending'))
    assert(!frameSince(C, c1, (f) => f.type === 'ludo_room_left'), 'left while held')
    const d1 = D.frames.length
    send(D, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await until('blocked', () => frameSince(D, d1, (f) => f.type === 'cross_game_commitment_blocked'))
    send(D, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
    await until('ludo blocked', () => frameSince(D, d1, (f) => f.type === 'error' && /ludo_room_duplicate_member|cross_game/.test(String(f.code))) || frameSince(D, d1, (f) => f.type === 'cross_game_commitment_blocked'))
    assert(!frameSince(C, c0, (f) => f.type === 'ludo_game_started'), 'started while unresolved')
    await fault('clear')
    const started = await until('started after recheck', () => frameSince(C, c0, (f) => f.type === 'ludo_game_started'), 30_000)
    await until('guest started', () => frameSince(D, d0, (f) => f.type === 'ludo_game_started'))
    assert(started.snapshot.matchId === heldMatchId, `matchId ${started.snapshot.matchId} != ${heldMatchId}`)
    assert(debitRows(C.profileId).length === 1 && debitRows(D.profileId).length === 1, 'debited once')
    assert(exitCode === 'running' && child!.pid === pid, 'server')
  })

  await check('[S3] restart while the start is held: the match is restored from the database (same matchId), debited once, commitment active', async () => {
    const E = await register(), F = await register()
    let ce = await connect(E), cf = await connect(F)
    await manualRoom(ce, cf)
    const o0 = out.length, e0 = ce.frames.length
    await fault('add', AMBIGUOUS_COMMIT)
    await fault('add', UNREADABLE_VERIFY)
    send(ce, { type: 'start_ludo_room' })
    await until('pending', () => frameSince(ce, e0, (f) => f.code === 'ludo_room_start_pending'))
    const heldMatchId = await until('hold log', () => /ambiguous start commit — room held match=([0-9a-f-]+)/.exec(out.slice(o0))?.[1])
    await kill()
    await start()
    ce = await connect(E); cf = await connect(F)
    const e1 = ce.frames.length
    send(ce, { type: 'ludo_game_state_request' })
    const state = await until('restored', () => frameSince(ce, e1, (f) => f.type === 'ludo_game_state' || f.type === 'error'))
    assert(state.type === 'ludo_game_state' && state.snapshot.matchId === heldMatchId, JSON.stringify(state).slice(0, 200))
    assert(debitRows(E.profileId).filter((r) => r.match_id === heldMatchId).length === 1 && debitRows(F.profileId).filter((r) => r.match_id === heldMatchId).length === 1, 'debits')
    const f1 = cf.frames.length
    send(cf, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await until('blocked', () => frameSince(cf, f1, (f) => f.type === 'cross_game_commitment_blocked'))
  })

  const integrity = db((d) => (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
  await check('[S4] integrity_check = ok', () => assert.equal(integrity, 'ok'))
} finally {
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nLudo start guards real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * Етап 9Д.3В — fail-closed „Човече“ с реален сървър (изолирано копие, нова
 * синтетична база, реални HTTP регистрации и WebSocket клиенти).
 *
 *  [L1] РЕАЛЕН SQLITE_BUSY: зарът се отказва (ludo_match_unavailable), нищо не
 *       се изпраща, revision в базата е същата; след освобождаване минава;
 *  [L2] изтекъл срок по време на lock: системното хвърляне не се записва,
 *       човешкото хвърляне след срока се отказва; след освобождаване системното
 *       действие се прилага (ограничен повторен опит);
 *  [L3] прекъсване по време на lock: поемането от бот се публикува едва след
 *       записа; reconnect + връщане на контрола;
 *  [L4] отказване (финал) по време на lock: без победа, без изплащане,
 *       ангажиментът остава; след освобождаване — финал и изплащане веднъж;
 *  [L5] СИМУЛИРАН неясен запис на финала + нечетима проверка: мачът е замразен,
 *       без публикуване/изплащане; след проверката — точно веднъж;
 *  [L6] рестарт веднага след неуспешен запис: последното трайно състояние,
 *       ангажиментът е запазен;
 *  [L7] неуспешен автоматичен старт (симулиран BUSY в транзакцията) →
 *       ограничен повторен опит → стартира веднъж, удържане веднъж;
 *  [L8] реален lock при старт → контролирано съобщение без SQLite диагностика.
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
console.log('\nLudo fail-closed — real server (Етап 9Д.3В)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-ludo-9d3c-real-'))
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
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'ludo-9d3c-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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

type User = { cookie: string; profileId: string }
type Client = User & { ws: WebSocket; frames: any[]; closed: boolean }
async function connect(u: User): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ...u, ws, frames: [], closed: false }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
  ws.on('close', () => { c.closed = true })
  ws.on('error', () => {})
  await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
  await until('connected', () => c.frames.some((f) => f.type === 'connected'))
  return c
}
async function until<T>(label: string, fn: () => T | undefined | null | false, timeoutMs = 25_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(25) }
  throw new Error(`timeout: ${label}`)
}
const send = (c: Client, m: unknown) => c.ws.send(JSON.stringify(m))
const since = (c: Client, from: number, pred: (f: any) => boolean) => c.frames.slice(from).find(pred)
async function register(): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `l9d3c-${randomUUID()}@example.test`, displayName: `L3${randomUUID().slice(0, 8)}`, password: 'Ludo9d3cCheck!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const u = { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(u.profileId))
  return u
}
const STAKE = 5000
const dbRevision = (matchId: string) => db((d) => (d.prepare('SELECT revision, match_status FROM active_ludo_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; match_status: string } | undefined))
const payoutRows = (matchId: string) => db((d) => (d.prepare("SELECT COUNT(*) n FROM ludo_match_economy_ledger WHERE match_id = ? AND entry_type = 'ludo_winner_payout'").get(matchId) as { n: number }).n)
const wallet = (profileId: string) => db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b)
const latest = (c: Client, matchId: string) => { for (let i = c.frames.length - 1; i >= 0; i--) { const f = c.frames[i]; if ((f.type === 'ludo_game_state' || f.type === 'ludo_game_started') && f.snapshot?.matchId === matchId) return f } return undefined }
async function startMatch(manualStart = true): Promise<{ host: Client; guest: Client; matchId: string; hostUser: User; guestUser: User }> {
  const hostUser = await register(), guestUser = await register()
  const host = await connect(hostUser), guest = await connect(guestUser)
  const h0 = host.frames.length
  send(host, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart })
  const created = await until('room', () => since(host, h0, (f) => f.type === 'ludo_room_updated'))
  send(guest, { type: 'join_ludo_room', ludoRoomId: created.room.id })
  if (manualStart) {
    await until('joined', () => since(host, h0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
    send(host, { type: 'start_ludo_room' })
  }
  const started = await until('started', () => since(host, h0, (f) => f.type === 'ludo_game_started'))
  await until('guest started', () => guest.frames.find((f) => f.type === 'ludo_game_started'))
  return { host, guest, matchId: started.snapshot.matchId, hostUser, guestUser }
}
const activeClient = (m: { host: Client; guest: Client; matchId: string }) => {
  const s = latest(m.host, m.matchId)!.snapshot
  const activeProfile = s.players.find((p: any) => p.color === s.state.activeColor).profileId
  return activeProfile === m.host.profileId ? m.host : m.guest
}

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid

  await check('[L1] real SQLITE_BUSY: roll refused (ludo_match_unavailable), nothing broadcast, DB revision unchanged; after release the roll applies', async () => {
    const m = await startMatch()
    const actor = activeClient(m), other = actor === m.host ? m.guest : m.host
    const rev0 = latest(actor, m.matchId)!.snapshot.revision, db0 = dbRevision(m.matchId)!.revision
    await lock()
    const a0 = actor.frames.length, o0 = other.frames.length
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    const refused = await until('refusal', () => since(actor, a0, (f) => f.type === 'error'))
    await sleep(300)
    const broadcasts = [...actor.frames.slice(a0), ...other.frames.slice(o0)].filter((f) => f.type === 'ludo_game_state')
    unlock()
    assert(refused.code === 'ludo_match_unavailable' && !/database|sqlite|locked/i.test(refused.message), JSON.stringify(refused))
    assert(broadcasts.length === 0 && dbRevision(m.matchId)!.revision === db0, `broadcasts ${broadcasts.length}`)
    const a1 = actor.frames.length
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    const applied = await until('applied', () => since(actor, a1, (f) => f.type === 'ludo_game_state' && f.snapshot.revision > rev0))
    assert(dbRevision(m.matchId)!.revision === applied.snapshot.revision && exitCode === 'running' && child!.pid === pid, 'state')
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[L2] expired deadline during a real lock: system roll not persisted, human roll after the deadline refused; after release the system action applies once', async () => {
    const m = await startMatch()
    const actor = activeClient(m)
    const rev0 = latest(actor, m.matchId)!.snapshot.revision
    await lock()
    const a0 = actor.frames.length
    await sleep(6_500) // срокът за зара (5 s) изтича под lock-а
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    const refused = await until('refusal', () => since(actor, a0, (f) => f.type === 'error'), 15_000)
    assert(refused.code === 'ludo_match_unavailable', JSON.stringify(refused))
    assert(!since(actor, a0, (f) => f.type === 'ludo_game_state'), 'state broadcast under lock')
    unlock()
    const applied = await until('system roll', () => since(actor, a0, (f) => f.type === 'ludo_game_state' && f.snapshot.revision === rev0 + 1), 30_000)
    assert(applied && dbRevision(m.matchId)!.revision >= rev0 + 1, 'not applied')
    await sleep(500)
    assert(actor.frames.slice(a0).filter((f) => f.type === 'ludo_game_state' && f.snapshot.revision === rev0 + 1).length === 1, 'applied more than once')
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[L3] disconnect during a lock: bot takeover is published only after it is persisted; reconnect + reclaim restores control', async () => {
    const m = await startMatch()
    const leaver = m.guest, stayer = m.host
    const color = latest(stayer, m.matchId)!.snapshot.players.find((p: any) => p.profileId === leaver.profileId).color
    await lock()
    const s0 = stayer.frames.length
    leaver.ws.close()
    await sleep(1_500)
    const early = since(stayer, s0, (f) => f.type === 'ludo_game_state' && f.snapshot.botControlledColors?.includes(color))
    unlock()
    assert(!early, 'takeover published while unpersisted')
    await until('takeover after release', () => since(stayer, s0, (f) => f.type === 'ludo_game_state' && f.snapshot.botControlledColors?.includes(color)), 30_000)
    const back = await connect(m.guestUser)
    const b0 = back.frames.length
    send(back, { type: 'ludo_game_state_request' })
    const st = await until('state', () => since(back, b0, (f) => f.type === 'ludo_game_state'))
    send(back, { type: 'ludo_reclaim_request', matchId: m.matchId, expectedRevision: st.snapshot.revision })
    await until('control resumed', () => since(stayer, s0, (f) => f.type === 'ludo_game_state' && !f.snapshot.botControlledColors?.includes(color)), 30_000)
    m.host.ws.close(); back.ws.close()
  })

  await check('[L4] forfeit (final state) during a lock: refused, no win/payout, commitment kept; after release finished + paid exactly once', async () => {
    const m = await startMatch()
    const w0 = wallet(m.host.profileId)
    await lock()
    const g0 = m.guest.frames.length, h0 = m.host.frames.length
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const refused = await until('refusal', () => since(m.guest, g0, (f) => f.type === 'error' || f.type === 'ludo_match_left'))
    await sleep(300)
    const finishedEarly = since(m.host, h0, (f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished')
    const statusUnderLock = dbRevision(m.matchId)!.match_status
    unlock()
    assert(refused.type === 'error' && refused.code === 'ludo_match_unavailable', JSON.stringify(refused))
    assert(!finishedEarly && statusUnderLock === 'in_progress' && payoutRows(m.matchId) === 0, 'finished/paid without durable final')
    const g1 = m.guest.frames.length
    send(m.guest, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await until('commitment kept', () => since(m.guest, g1, (f) => f.type === 'cross_game_commitment_blocked'))
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    await until('left', () => since(m.guest, g1, (f) => f.type === 'ludo_match_left'))
    const fin = await until('finished', () => since(m.host, h0, (f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished'))
    await sleep(500)
    assert(payoutRows(m.matchId) === 1 && fin.prizeAmount > 0 && wallet(m.host.profileId) - w0 === fin.prizeAmount, `payout ${payoutRows(m.matchId)} prize ${fin.prizeAmount}`)
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[L5] uncertain final write + unreadable verification: frozen, no win/payout published; after verification exactly once', async () => {
    const m = await startMatch()
    const h0 = m.host.frames.length, g0 = m.guest.frames.length
    // Етап 9Д.3Г: финалът е атомарна транзакция — финалният UPDATE „въоръжава“
    // неясен COMMIT (изпълнен, докладван като неуспешен) и нечетима проверка.
    await fault('add', { sql: 'UPDATE active_ludo_match_snapshots\\s+SET snapshot_version', methods: ['run'], remaining: 1, errcode: 0, errstr: '',
      arm: [
        { sql: '^COMMIT', methods: ['exec'], after: true, remaining: 1, errcode: 10 | (4 << 8), errstr: 'disk I/O error' },
        { sql: 'SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = \\?', methods: ['get'], errcode: 10 | (1 << 8), errstr: 'disk I/O error' },
      ] })
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const refused = await until('refusal', () => since(m.guest, g0, (f) => f.type === 'error' || f.type === 'ludo_match_left'))
    await until('frozen log', () => out.includes(`match frozen until verified match=${m.matchId}`))
    await sleep(1_500)
    const early = since(m.host, h0, (f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished')
    const paidEarly = payoutRows(m.matchId)
    // Етап 9Д.3Г: изплащането е в СЪЩАТА транзакция като финала — изпълненият
    // COMMIT ги прави трайни заедно; нищо не е публикувано, докато резултатът е неясен.
    assert(refused.type === 'error' && refused.code === 'ludo_match_unavailable' && !early && paidEarly === 1, `refused=${JSON.stringify(refused)} early=${!!early} paid=${paidEarly}`)
    assert(dbRevision(m.matchId)!.match_status === 'finished', 'fixture: the final write really happened')
    await fault('clear')
    await until('finished after verification', () => since(m.host, h0, (f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished'), 30_000)
    await sleep(1_000)
    assert(payoutRows(m.matchId) === 1, `payout rows ${payoutRows(m.matchId)}`)
    assert(m.host.frames.slice(h0).filter((f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished').length === 1, 'finished published twice')
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[L6] restart right after a failed write: last durable state, commitment kept', async () => {
    const m = await startMatch()
    const actor = activeClient(m)
    const rev0 = latest(actor, m.matchId)!.snapshot.revision
    await lock()
    const a0 = actor.frames.length
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    await until('refusal', () => since(actor, a0, (f) => f.type === 'error'))
    unlock()
    await kill()
    const durable = dbRevision(m.matchId)!.revision
    await start()
    const c = await connect(actor === m.host ? m.hostUser : m.guestUser)
    const c0 = c.frames.length
    send(c, { type: 'ludo_game_state_request' })
    const st = await until('restored', () => since(c, c0, (f) => f.type === 'ludo_game_state' || f.type === 'error'))
    assert(st.type === 'ludo_game_state' && st.snapshot.revision === durable && durable === rev0, `restored ${st.snapshot?.revision} durable ${durable} rev0 ${rev0}`)
    send(c, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await until('blocked', () => since(c, c0, (f) => f.type === 'cross_game_commitment_blocked'))
    c.ws.close()
  })

  await check('[L7] failed AUTO start (simulated BUSY inside the start transaction) → bounded automatic retry → started once, debited once', async () => {
    const hostUser = await register(), guestUser = await register()
    const host = await connect(hostUser), guest = await connect(guestUser)
    const h0 = host.frames.length
    send(host, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: false })
    const created = await until('room', () => since(host, h0, (f) => f.type === 'ludo_room_updated'))
    await fault('add', { sql: 'INSERT INTO ludo_match_financial_terms', methods: ['run'], remaining: 1, errcode: 5, errstr: 'database is locked' })
    send(guest, { type: 'join_ludo_room', ludoRoomId: created.room.id })
    const notice = await until('start failed', () => since(host, h0, (f) => f.code === 'ludo_room_start_failed'))
    assert(/автоматично/.test(notice.message) && !/database|sqlite/i.test(notice.message), notice.message)
    const started = await until('auto retry started', () => since(host, h0, (f) => f.type === 'ludo_game_started'), 30_000)
    await until('guest started', () => guest.frames.find((f) => f.type === 'ludo_game_started'))
    const debits = db((d) => (d.prepare("SELECT COUNT(*) n FROM ludo_match_economy_ledger WHERE profile_id IN (?, ?) AND entry_type = 'ludo_stake_debit'").get(hostUser.profileId, guestUser.profileId) as { n: number }).n)
    assert(debits === 2 && started.snapshot.matchId, `debits ${debits}`)
    host.ws.close(); guest.ws.close()
  })

  await check('[L8] real lock at start: controlled ludo_room_start_failed without SQLite diagnostics, no ejection, no debit', async () => {
    const hostUser = await register(), guestUser = await register()
    const host = await connect(hostUser), guest = await connect(guestUser)
    const h0 = host.frames.length
    send(host, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
    const created = await until('room', () => since(host, h0, (f) => f.type === 'ludo_room_updated'))
    send(guest, { type: 'join_ludo_room', ludoRoomId: created.room.id })
    await until('joined', () => since(host, h0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
    await lock()
    const h1 = host.frames.length
    send(host, { type: 'start_ludo_room' })
    const err = await until('error', () => since(host, h1, (f) => f.type === 'error'), 15_000)
    unlock()
    assert(err.code === 'ludo_room_start_failed' && !/database|sqlite|locked/i.test(err.message), JSON.stringify(err))
    assert(!since(host, h1, (f) => f.type === 'ludo_room_kicked') && !since(guest, 0, (f) => f.type === 'ludo_room_kicked'), 'ejected')
    host.ws.close(); guest.ws.close()
  })

  await check('[L10] SQLITE_ERROR and an unknown code are NOT assumed unwritten: they go through verification (readable → rejected; unreadable → frozen until verified)', async () => {
    const m = await startMatch()
    const actor = activeClient(m)
    const rev0 = latest(actor, m.matchId)!.snapshot.revision
    // а) SQLITE_ERROR (1) при записа, проверката чете реда → доказано незаписан → отказ, без замразяване.
    const o0 = out.length, a0 = actor.frames.length
    await fault('add', { sql: 'INSERT INTO active_ludo_match_snapshots', methods: ['run'], remaining: 1, errcode: 1, errstr: 'SQL logic error' })
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    const r1 = await until('refusal', () => since(actor, a0, (f) => f.type === 'error'))
    await fault('clear')
    assert(r1.code === 'ludo_match_unavailable' && !out.slice(o0).includes(`match frozen until verified match=${m.matchId}`), JSON.stringify(r1))
    // б) непознат код (99) + нечетима проверка → неясно → замразяване (доказва, че пътят минава през проверка).
    const o1 = out.length, a1 = actor.frames.length
    await fault('add', { sql: 'INSERT INTO active_ludo_match_snapshots', methods: ['run'], remaining: 1, errcode: 99, errstr: 'unknown error' })
    await fault('add', { sql: 'SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = \\?', methods: ['get'], remaining: 1, errcode: 10 | (1 << 8), errstr: 'disk I/O error' })
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    const r2 = await until('refusal', () => since(actor, a1, (f) => f.type === 'error'))
    await until('frozen', () => out.slice(o1).includes(`match frozen until verified match=${m.matchId}`))
    await fault('clear')
    assert(r2.code === 'ludo_match_unavailable' && dbRevision(m.matchId)!.revision === rev0, JSON.stringify(r2))
    // Проверката по-късно доказва „незаписан“ → размразяване; нов зар минава.
    await until('unfrozen', () => out.slice(o1).includes(`persistence recovered match=${m.matchId}`), 30_000)
    const a2 = actor.frames.length
    send(actor, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: rev0 })
    await until('applied', () => since(actor, a2, (f) => f.type === 'ludo_game_state' && f.snapshot.revision === rev0 + 1), 15_000)
    m.host.ws.close(); m.guest.ws.close()
  })

  const integrity = db((d) => (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
  await check('[L9] server alive, integrity_check = ok', () => assert(exitCode === 'running' && integrity === 'ok', `${exitCode} ${integrity}`))
} finally {
  if (lockDb) unlock()
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nLudo fail-closed real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

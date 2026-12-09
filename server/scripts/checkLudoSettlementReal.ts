/**
 * Етап 9Д.3Г — уреждане на финала в „Човече“ с реален сървър (изолирано копие,
 * синтетична база, реални HTTP регистрации и WebSocket клиенти; тестов
 * интервал за периодичното довършване 1 s).
 *
 *  [S1] нормален атомарен финал (противникът е под бот): победа с награда,
 *       балансът е обновен веднъж, историята, прогресът, почистване;
 *  [S2] неуспешно изплащане вътре във финалната транзакция → няма финал, няма
 *       изплащане, ангажиментът остава; после — финал и изплащане веднъж;
 *  [S3] задържан финансов случай (вече платен друг победител): финалът е
 *       записан, наградата НЕ се показва като получена, без ново плащане,
 *       участниците са освободени, доказателствата остават; рестарт → пак
 *       задържан, без плащане; периодичното довършване не го обработва;
 *  [S4] грешка при прогреса след финала → периодично довършване без рестарт,
 *       без двойно начисляване/плащане;
 *  [S5] грешка при историята след финала → периодично довършване;
 *  [S6] reconnect след финала не показва неизплатена награда.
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
  finally { if (child && exitCode === 'running') await fault('clear').catch(() => {}) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nLudo settlement — real server (Етап 9Д.3Г)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-ludo-9d3d-real-'))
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
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', SQLITE_FAULT_INJECTION_IPC: '1', LUDO_SETTLEMENT_COMPLETION_INTERVAL_MS: '1000',
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'ludo-9d3d-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
type User = { cookie: string; profileId: string }
type Client = User & { ws: WebSocket; frames: any[] }
async function connect(u: User): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ...u, ws, frames: [] }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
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
    body: JSON.stringify({ email: `l9d3d-${randomUUID()}@example.test`, displayName: `L4${randomUUID().slice(0, 8)}`, password: 'Ludo9d3dCheck!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const u = { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(u.profileId))
  return u
}
const STAKE = 5000
const payoutRows = (m: string) => db((d) => d.prepare("SELECT profile_id, amount FROM ludo_match_economy_ledger WHERE match_id = ? AND entry_type = 'ludo_winner_payout'").all(m) as Array<{ profile_id: string; amount: number }>)
const wallet = (p: string) => db((d) => (d.prepare('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?').get(p) as { b: number }).b)
const activeRow = (m: string) => db((d) => d.prepare('SELECT match_status, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = ?').get(m) as { match_status: string; snapshot_json: string } | undefined)
const history = (m: string) => db((d) => d.prepare('SELECT status, winner_profile_id FROM ludo_room_matches WHERE match_id = ?').get(m) as { status: string; winner_profile_id: string | null } | undefined)
const progression = (m: string) => db((d) => (d.prepare('SELECT COUNT(*) n FROM profile_completed_game_ledger WHERE scope_id = ?').get(m) as { n: number }).n)
async function startMatch(): Promise<{ host: Client; guest: Client; matchId: string; hostUser: User; guestUser: User }> {
  const hostUser = await register(), guestUser = await register()
  const host = await connect(hostUser), guest = await connect(guestUser)
  const h0 = host.frames.length
  send(host, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
  const created = await until('room', () => since(host, h0, (f) => f.type === 'ludo_room_updated'))
  send(guest, { type: 'join_ludo_room', ludoRoomId: created.room.id })
  await until('joined', () => since(host, h0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
  send(host, { type: 'start_ludo_room' })
  const started = await until('started', () => since(host, h0, (f) => f.type === 'ludo_game_started'))
  await until('guest started', () => guest.frames.find((f) => f.type === 'ludo_game_started'))
  return { host, guest, matchId: started.snapshot.matchId, hostUser, guestUser }
}
const finishedFor = (c: Client, from: number, matchId: string) => since(c, from, (f) => f.type === 'ludo_game_state' && f.snapshot.matchId === matchId && f.snapshot.state.status === 'finished')

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())

  await check('[S1] normal atomic finish with a bot-controlled opponent: win + prize, balance updated once, history, progression, cleanup', async () => {
    const m = await startMatch()
    const w0 = wallet(m.host.profileId)
    m.guest.ws.close() // противникът минава под бот
    await until('takeover', () => m.host.frames.find((f) => f.type === 'ludo_game_state' && (f.snapshot.botControlledColors ?? []).length > 0))
    const guestBack = await connect(m.guestUser)
    const h0 = m.host.frames.length
    send(guestBack, { type: 'leave_ludo_match', matchId: m.matchId })
    const fin = await until('finished', () => finishedFor(m.host, h0, m.matchId))
    await sleep(400)
    assert(fin.prizeAmount > 0 && fin.walletBalance === w0 + fin.prizeAmount && wallet(m.host.profileId) === w0 + fin.prizeAmount, `prize ${fin.prizeAmount} wallet ${fin.walletBalance}`)
    assert(payoutRows(m.matchId).length === 1 && history(m.matchId)?.status === 'finished' && history(m.matchId)!.winner_profile_id === m.host.profileId, 'payout/history')
    assert(progression(m.matchId) === 2 && activeRow(m.matchId) === undefined, `progression ${progression(m.matchId)} active ${!!activeRow(m.matchId)}`)
    m.host.ws.close(); guestBack.ws.close()
  })

  await check('[S2] payout fails inside the final transaction → no win, no payout, commitment kept; then finished + paid exactly once', async () => {
    const m = await startMatch()
    const w0 = wallet(m.host.profileId), h0 = m.host.frames.length, g0 = m.guest.frames.length
    await fault('add', { sql: 'yellow_coins_balance = yellow_coins_balance \\+ \\?', methods: ['run'], remaining: 1, errcode: 13, errstr: 'database or disk is full' })
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const refused = await until('refusal', () => since(m.guest, g0, (f) => f.type === 'error' || f.type === 'ludo_match_left'))
    await fault('clear')
    await sleep(300)
    assert(refused.type === 'error' && refused.code === 'ludo_match_unavailable' && !finishedFor(m.host, h0, m.matchId), JSON.stringify(refused))
    assert(payoutRows(m.matchId).length === 0 && activeRow(m.matchId)!.match_status === 'in_progress' && history(m.matchId)?.status !== 'finished', 'partial')
    const g1 = m.guest.frames.length
    send(m.guest, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await until('commitment kept', () => since(m.guest, g1, (f) => f.type === 'cross_game_commitment_blocked'))
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const fin = await until('finished', () => finishedFor(m.host, h0, m.matchId))
    await sleep(400)
    assert(payoutRows(m.matchId).length === 1 && wallet(m.host.profileId) - w0 === fin.prizeAmount && fin.prizeAmount > 0, 'paid once')
    m.host.ws.close(); m.guest.ws.close()
  })

  let heldMatchId = ''
  let heldHost: User | null = null
  await check('[S3] HELD financial case: final recorded, prize NOT shown as received, no payment, participants released, evidence kept', async () => {
    const m = await startMatch()
    heldMatchId = m.matchId; heldHost = m.hostUser
    // Наследен конфликт: вече записано изплащане към ДРУГ победител (гостът).
    db((d) => d.prepare("INSERT INTO ludo_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after) VALUES (?, ?, ?, 'ludo_winner_payout', 8000, 0)").run(randomUUID(), m.matchId, m.guest.profileId))
    const wh = wallet(m.host.profileId), wg = wallet(m.guest.profileId), h0 = m.host.frames.length
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const fin = await until('finished', () => finishedFor(m.host, h0, m.matchId))
    await sleep(400)
    assert(fin.prizeAmount === null && wallet(m.host.profileId) === wh && wallet(m.guest.profileId) === wg && payoutRows(m.matchId).length === 1, `prize ${fin.prizeAmount}`)
    const row = activeRow(m.matchId)
    assert(row?.match_status === 'finished' && JSON.parse(row.snapshot_json).settlementHold?.reason === 'different_winner' && history(m.matchId)?.status === 'finished', 'evidence')
    // Освобождаване след финала (потвърждение) — финансовият проблем не блокира играчите.
    const h1 = m.host.frames.length
    send(m.host, { type: 'leave_ludo_match', matchId: m.matchId })
    await until('left', () => since(m.host, h1, (f) => f.type === 'ludo_match_left'))
    send(m.host, { type: 'create_private_room', stake: STAKE, isLocked: false })
    await sleep(800)
    assert(!since(m.host, h1, (f) => f.type === 'cross_game_commitment_blocked'), 'participant blocked by a financial hold')
    await sleep(2_500) // няколко цикъла на периодичното довършване
    assert(payoutRows(m.matchId).length === 1 && activeRow(m.matchId)?.match_status === 'finished', 'held case processed')
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[S3b] restart: the held case survives, is not paid, and the boot summary counts it as held', async () => {
    await kill()
    const o0 = out.length
    await start()
    await until('summary', () => /restored active matches=\d+ finished: done=\d+ held=(\d+)/.exec(out.slice(o0)))
    const held = Number(/held=(\d+)/.exec(out.slice(o0))![1])
    assert(held >= 1 && payoutRows(heldMatchId).length === 1 && JSON.parse(activeRow(heldMatchId)!.snapshot_json).settlementHold && wallet(heldHost!.profileId) > 0, `held ${held}`)
  })

  await check('[S4] progression failure after the durable final → completed by the periodic job WITHOUT restart, no double credit/payout', async () => {
    const m = await startMatch()
    const w0 = wallet(m.host.profileId), h0 = m.host.frames.length
    await fault('add', { sql: 'INSERT INTO profile_completed_game_ledger', methods: ['run'], remaining: 1, errcode: 5, errstr: 'database is locked' })
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    const fin = await until('finished', () => finishedFor(m.host, h0, m.matchId))
    await fault('clear')
    assert(fin.prizeAmount > 0 && payoutRows(m.matchId).length === 1, 'final paid')
    await until('completed by the job', () => activeRow(m.matchId) === undefined, 20_000)
    assert(progression(m.matchId) === 2 && payoutRows(m.matchId).length === 1 && wallet(m.host.profileId) - w0 === fin.prizeAmount, `progression ${progression(m.matchId)}`)
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[S5] history write failure after the durable final → periodic completion, snapshot kept until history is recorded', async () => {
    const m = await startMatch()
    const h0 = m.host.frames.length
    await fault('add', { sql: "UPDATE ludo_room_matches\\s+SET status = 'finished'", methods: ['run'], remaining: 1, errcode: 5, errstr: 'database is locked' })
    send(m.guest, { type: 'leave_ludo_match', matchId: m.matchId })
    await until('finished', () => finishedFor(m.host, h0, m.matchId))
    await fault('clear')
    await until('completed by the job', () => activeRow(m.matchId) === undefined, 20_000)
    assert(history(m.matchId)?.status === 'finished' && payoutRows(m.matchId).length === 1, 'history')
    m.host.ws.close(); m.guest.ws.close()
  })

  await check('[S6] reconnect after a held final does not present an unpaid prize; integrity ok', async () => {
    const integrity = db((d) => (d.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check)
    const c = await connect(heldHost!)
    const c0 = c.frames.length
    send(c, { type: 'ludo_game_state_request' })
    const st = await until('state', () => since(c, c0, (f) => f.type === 'ludo_game_state' || f.type === 'error'))
    assert(st.type === 'error' || st.prizeAmount === null, JSON.stringify(st).slice(0, 200))
    assert(integrity === 'ok' && exitCode === 'running', integrity)
    c.ws.close()
  })
} finally {
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nLudo settlement real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

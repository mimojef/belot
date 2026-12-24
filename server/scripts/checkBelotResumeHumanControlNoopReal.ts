/**
 * Белот — „Върни се“ (resume_human_control) за място, което вече се управлява от човек
 * (реален сървър, изолирано копие, нова синтетична база, реални HTTP регистрации и WebSocket
 * клиенти). Проверка на W1 от анализа за възстановяване на активен мач.
 *
 *  [R1] командата в средата на собствен ход (маса със срок 5 s): няма нов room_snapshot, срокът
 *       на хода НЕ се удължава — ботът поема при ПЪРВОНАЧАЛНИЯ deadline, не при по-късен
 *  [R2] нормалното връщане от бот: след поемането „Върни се“ връща контрола (snapshot с
 *       isControlledByBot=false за мястото)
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
console.log('\nBelot resume_human_control no-op — real server (W1)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-belot-resume-noop-real-'))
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
  exitCode = 'running'
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development',
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'belot-resume-noop-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[] }
async function connect(u: { cookie: string; profileId: string }): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ...u, ws, frames: [] }
  ws.on('message', (raw) => { c.frames.push(JSON.parse(raw.toString())) })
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
async function register(): Promise<{ cookie: string; profileId: string }> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `brn-${randomUUID()}@example.test`, displayName: `BR${randomUUID().slice(0, 8)}`, password: 'BelotResume1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const u = { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(u.profileId))
  return u
}
const occupied = (room: any) => room.slots.filter((s: any) => s.occupant !== null).length
function activeSeatOf(game: any): string | null {
  if (game?.authoritativePhase === 'cutting') return game.cutting?.selectedCutIndex === null ? game.cutting?.cutterSeat ?? null : null
  if (game?.authoritativePhase === 'bidding') return game.bidding?.currentBidderSeat ?? null
  if (game?.authoritativePhase === 'playing') return game.playing?.currentTurnSeat ?? null
  return null
}
const seatOf = (f: any, seat: string) => f.seats.find((s: any) => s.seat === seat) ?? null

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid

  // Частна маса 2 човека + 2 бота, срок на хода 5 s.
  const host = await connect(await register()), guest = await connect(await register())
  send(host, { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 5, humanTurnTimeoutMs: 5000 })
  const created = await until('room', () => host.frames.find((f) => f.type === 'private_room_updated'))
  send(host, { type: 'add_bot_to_private_room_team', team: 'A' })
  await until('bot A', () => host.frames.find((f) => f.type === 'private_room_updated' && occupied(f.room) === 2))
  send(guest, { type: 'join_private_room', privateRoomId: created.room.id, team: 'B', slotIndex: 0 })
  await until('guest joined', () => guest.frames.find((f) => f.type === 'private_room_updated' && occupied(f.room) === 3))
  send(guest, { type: 'add_bot_to_private_room_team', team: 'B' })

  // Първият човешки ход: кой клиент е на ход и на кое място.
  const turn = await until('first human turn', () => {
    for (const c of [host, guest]) {
      const f = c.frames.find((x) => x.type === 'room_snapshot' && x.game && x.isPrivateTableOrigin === true && x.yourSeat !== null &&
        activeSeatOf(x.game) === x.yourSeat && x.game.timerDeadlineAt !== null &&
        seatOf(x, x.yourSeat)?.isBot === false && seatOf(x, x.yourSeat)?.isControlledByBot === false)
      if (f) return { c, f }
    }
    return null
  }, 60_000)
  const P = turn.c
  const gameRoomId = turn.f.roomId as string
  const seat = turn.f.yourSeat as string
  const deadline0 = turn.f.game.timerDeadlineAt as number
  const snapshotsOf = (from: number) => P.frames.slice(from).filter((f) => f.type === 'room_snapshot' && f.roomId === gameRoomId)

  await check('[R1] resume in the middle of an own human turn: no snapshot, deadline not extended, takeover at the ORIGINAL deadline', async () => {
    await sleep(1200)
    const from = P.frames.length
    send(P, { type: 'resume_human_control', roomId: gameRoomId })
    send(P, { type: 'resume_human_control', roomId: gameRoomId })
    await sleep(900)
    const during = snapshotsOf(from)
    assert.equal(during.length, 0, `expected no snapshot, got ${during.length}: deadline ${during[0]?.game?.timerDeadlineAt} (was ${deadline0})`)
    assert(!P.frames.slice(from).some((f) => f.type === 'error'), 'unexpected error frame')
    const takeover = await until('bot takeover', () => P.frames.find((f) => f.type === 'room_snapshot' && f.roomId === gameRoomId && seatOf(f, seat)?.isControlledByBot === true), 15_000)
    const lag = takeover.game.serverNow - deadline0
    assert(lag >= 0 && lag <= 700, `takeover ${lag} ms after the ORIGINAL deadline (expected 0..700 ms; an extended deadline would be ≈2100+ ms)`)
  })

  await check('[R2] normal return from a bot: the seat gets human control back', async () => {
    const from = P.frames.length
    send(P, { type: 'resume_human_control', roomId: gameRoomId })
    const back = await until('control returned', () => P.frames.slice(from).find((f) => f.type === 'room_snapshot' && f.roomId === gameRoomId && seatOf(f, seat)?.isControlledByBot === false), 10_000)
    assert(back, 'no snapshot with control returned')
  })

  assert(exitCode === 'running' && child!.pid === pid, 'server restarted')
} finally {
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nBelot resume noop real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

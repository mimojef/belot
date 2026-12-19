/**
 * „Не се сърди човече“ — изместена WebSocket връзка срещу новата жива връзка
 * (реален сървър, изолирано копие, нова синтетична база, реални HTTP регистрации
 * и WebSocket клиенти). Проверка на W2 от анализа за възстановяване на активен мач.
 *
 * Сценарият: профилът P има жива връзка P1 в мач. Отваря се втора връзка P2 със
 * същата сесия — сървърът измества P1 (`session_displaced` + close). Изместената
 * връзка още в същия тик (преди затварянето) праща съобщение.
 *
 *  [D1] изместената връзка праща ludo_game_state_request → не пренасочва мача към
 *       себе си; след затварянето ѝ мястото НЕ минава към бот, докато P2 е жива
 *  [D2] изместената връзка праща ludo_roll_request (когато P е на ход) → без ход
 *       (ревизията не се променя), без бот
 *  [D3] изместената връзка не праща нищо, а новата още не е питала за състояние: затварянето на
 *       старата пак не дава мястото на бот
 *  [D4] контрол: жива връзка P2 — нормален roll се приема (при ход на P)
 *  [D5] контрол: затварянето на единствената жива връзка пак води до бот (правилото
 *       на играта е непроменено)
 *  [E1] изместената връзка праща leave_ludo_match → игнорира се (без отказ от мача)
 *  [E2] изричното напускане от актуалната връзка работи
 *  [E3] закъсняло затваряне на старата връзка не пренасочва мача и не го дава на бот; вързването
 *       остава към актуалната (затварянето ѝ пак води до бот)
 *  Командите на чакалнята (преди старт):
 *  [F1] изместената връзка не стартира мач и не предизвиква удържане на залози
 *  [F2] не напуска стаята           [F3] не изгонва играч
 *  [F4] не сяда и не създава стая (join/create)
 *  [F5] заявка за списъка от изместена връзка не връща членството към старата връзка
 *  [F6] актуалната връзка: вързване през списъка + старт (удържане точно веднъж)
 *  [F7] актуалната връзка: напускане и изгонване работят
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
console.log('\nLudo displaced connection — real server (W2)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-ludo-displaced-real-'))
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
      PASSWORD_RESET_RATE_LIMIT_SECRET: 'ludo-displaced-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1' },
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
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[]; closed: boolean }
type User = { cookie: string; profileId: string }
async function connect(u: User, onFrame?: (c: Client, f: any) => void): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { ...u, ws, frames: [], closed: false }
  ws.on('message', (raw) => { const f = JSON.parse(raw.toString()); c.frames.push(f); onFrame?.(c, f) })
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
async function register(): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `ldp-${randomUUID()}@example.test`, displayName: `LD${randomUUID().slice(0, 8)}`, password: 'LudoDisplaced1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  const u = { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId }
  db((d) => d.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(u.profileId))
  return u
}
const STAKE = 5000

// Стартира мач 1×1; връща потребителите, връзките им и началния snapshot.
async function startMatch() {
  const ua = await register(), ub = await register()
  const a = await connect(ua), b = await connect(ub)
  const a0 = a.frames.length
  send(a, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
  const created = await until('room', () => frameSince(a, a0, (f) => f.type === 'ludo_room_updated'))
  const b0 = b.frames.length
  send(b, { type: 'join_ludo_room', ludoRoomId: created.room.id })
  await until('joined', () => frameSince(b, b0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
  const a1 = a.frames.length, b1 = b.frames.length
  send(a, { type: 'start_ludo_room' })
  const startedA = await until('started A', () => frameSince(a, a1, (f) => f.type === 'ludo_game_started'))
  await until('started B', () => frameSince(b, b1, (f) => f.type === 'ludo_game_started'))
  const snapshot = startedA.snapshot
  const activeColor = snapshot.state.activeColor as string
  const activeProfileId = snapshot.players.find((p: any) => p.color === activeColor).profileId as string
  // „P“ е играчът НА ХОД; другият е наблюдателят за проверките.
  const [p, other, pUser] = activeProfileId === ua.profileId ? [a, b, ua] : [b, a, ub]
  const pColor = snapshot.players.find((x: any) => x.profileId === pUser.profileId).color as string
  return { p, other, pUser, pColor, matchId: snapshot.matchId as string, revision: snapshot.revision as number }
}
async function stateOf(c: Client): Promise<any> {
  const from = c.frames.length
  send(c, { type: 'ludo_game_state_request' })
  return (await until('state', () => frameSince(c, from, (f) => f.type === 'ludo_game_state'))).snapshot
}

try {
  await start()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid

  // Изместената връзка реагира още в обработката на `session_displaced` (преди
  // затварянето) — точно прозорецът, в който `ws` още предава съобщения.
  async function displace(p: Client, user: User, onDisplaced: (c: Client) => void) {
    const displacedFrom = p.frames.length
    p.ws.on('message', (raw) => { if (JSON.parse(raw.toString()).type === 'session_displaced') onDisplaced(p) })
    const p2 = await connect(user)
    await until('displaced', () => frameSince(p, displacedFrom, (f) => f.type === 'session_displaced'))
    await until('old closed', () => p.closed)
    return p2
  }

  await check('[D1] displaced connection state request does not rebind the match; its close does not hand the seat to a bot while the new connection is alive', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, (c) => send(c, { type: 'ludo_game_state_request' }))
    await sleep(2500)
    const snap = await stateOf(p2)
    assert(!snap.botControlledColors.includes(m.pColor), `seat ${m.pColor} was handed to a bot while the new connection is alive: ${JSON.stringify(snap.botControlledColors)}`)
    assert.equal(snap.revision, m.revision)
  })

  await check('[D2] displaced connection roll request is not executed', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, (c) => send(c, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: m.revision }))
    await sleep(1500)
    const snap = await stateOf(p2)
    assert.equal(snap.revision, m.revision, `displaced connection executed an action: revision ${m.revision} -> ${snap.revision}`)
    assert(!snap.botControlledColors.includes(m.pColor), 'seat went to a bot')
  })

  await check('[D3] displaced connection closes before the new one asked for state: the seat is not handed to a bot', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, () => {})
    await sleep(2500)
    const snap = await stateOf(p2)
    assert(!snap.botControlledColors.includes(m.pColor), `seat ${m.pColor} was handed to a bot: ${JSON.stringify(snap.botControlledColors)}`)
    assert.equal(snap.revision, m.revision)
  })

  await check('[D4] control: the live connection can roll normally', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, () => {})
    const snap0 = await stateOf(p2)
    const from = p2.frames.length
    send(p2, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: snap0.revision })
    await until('roll applied', () => frameSince(p2, from, (f) => (f.type === 'ludo_game_state' || f.type === 'ludo_game_updated' || f.snapshot?.revision > snap0.revision) && f.snapshot?.revision > snap0.revision))
    assert(!frameSince(p2, from, (f) => f.type === 'error'), 'live connection roll rejected')
  })

  await check('[D5] control: closing the only live connection still hands the seat to a bot (rule unchanged)', async () => {
    const m = await startMatch()
    m.p.ws.close()
    await until('closed', () => m.p.closed)
    await sleep(2500)
    const snap = await stateOf(m.other)
    assert(snap.botControlledColors.includes(m.pColor), `expected bot control for ${m.pColor}: ${JSON.stringify(snap.botControlledColors)}`)
  })

  await check('[E1] displaced connection leave_ludo_match is ignored: the match goes on, the player has not forfeited', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, (c) => send(c, { type: 'leave_ludo_match', matchId: m.matchId, source: 'unknown_legacy' }))
    await sleep(1500)
    const snap = await stateOf(p2)
    assert(snap.state.status !== 'finished', `match ended: ${snap.state.status}`)
    assert(!snap.state.leftColors.includes(m.pColor), `displaced connection forfeited ${m.pColor}`)
    assert(!m.p.frames.some((f) => f.type === 'ludo_match_left'), 'displaced connection got a leave confirmation')
  })

  await check('[E2] explicit leave from the live connection works (forfeit)', async () => {
    const m = await startMatch()
    const p2 = await displace(m.p, m.pUser, () => {})
    await stateOf(p2)
    const from = p2.frames.length
    send(p2, { type: 'leave_ludo_match', matchId: m.matchId, source: 'unknown_legacy' })
    await until('left', () => frameSince(p2, from, (f) => f.type === 'ludo_match_left'))
    const snap = await stateOf(m.other)
    assert(snap.state.status === 'finished' || snap.state.leftColors.includes(m.pColor), `leave had no effect: ${snap.state.status} ${JSON.stringify(snap.state.leftColors)}`)
  })

  await check('[E3] a LATE close of the old connection does not redirect the match from the current one to the stale one', async () => {
    const m = await startMatch()
    // Старата връзка не чете сокета си: close рамката ѝ „закъснява“, докато новата вече е активна.
    const rawSocket = (m.p.ws as any)._socket
    rawSocket.pause()
    const p2 = await connect(m.pUser)
    const asked = await stateOf(p2) // новата връзка е вързана към мача
    await sleep(1500)
    assert(!m.p.closed, 'fixture: the old connection must still be open')
    rawSocket.resume()
    await until('old closed late', () => m.p.closed)
    await sleep(2000)
    const afterLateClose = await stateOf(p2)
    assert(!afterLateClose.botControlledColors.includes(m.pColor), 'late close handed the seat to a bot')
    // Връзката още е вързана към актуалната: нормален ход се приема…
    const from = p2.frames.length
    send(p2, { type: 'ludo_roll_request', matchId: m.matchId, expectedRevision: afterLateClose.revision })
    await until('roll applied', () => frameSince(p2, from, (f) => f.snapshot?.revision > afterLateClose.revision))
    assert(asked.revision === m.revision && !frameSince(p2, from, (f) => f.type === 'error'), 'live connection roll rejected')
    // …и затварянето на актуалната връзка пак води до бот (доказва, че вързването е към нея, не към старата).
    p2.ws.close()
    await until('p2 closed', () => p2.closed)
    await sleep(2500)
    const finalSnap = await stateOf(m.other)
    assert(finalSnap.botControlledColors.includes(m.pColor), `closing the current connection did not hand over: ${JSON.stringify(finalSnap.botControlledColors)}`)
  })

  // ─── Командите на чакалнята (стая преди старт) ───────────────────────────────
  const debitRows = (profileId: string) => db((d) => d.prepare("SELECT match_id FROM ludo_match_economy_ledger WHERE profile_id = ? AND entry_type = 'ludo_stake_debit'").all(profileId).length)
  async function waitingRoom() {
    const hUser = await register(), gUser = await register()
    const h = await connect(hUser), g = await connect(gUser)
    const h0 = h.frames.length
    send(h, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
    const created = await until('room', () => frameSince(h, h0, (f) => f.type === 'ludo_room_updated'))
    const roomId = created.room.id as string
    const g0 = g.frames.length
    send(g, { type: 'join_ludo_room', ludoRoomId: roomId })
    await until('joined', () => frameSince(g, g0, (f) => f.type === 'ludo_room_updated' && f.room?.players?.length === 2))
    return { h, g, hUser, gUser, roomId }
  }
  // Състав на стаята, гледан през актуалната връзка (списъкът е само за четене).
  async function roomMembers(viewer: Client, roomId: string): Promise<string[] | null> {
    const from = viewer.frames.length
    send(viewer, { type: 'request_ludo_rooms_list' })
    const list = await until('rooms list', () => frameSince(viewer, from, (f) => f.type === 'ludo_rooms_list'))
    const room = list.rooms.find((r: any) => r.id === roomId)
    return room ? room.players.map((p: any) => p.profileId as string) : null
  }

  await check('[F1] displaced connection cannot start the match (no match, no stake debit)', async () => {
    const r = await waitingRoom()
    const h2 = await displace(r.h, r.hUser, (c) => send(c, { type: 'start_ludo_room' }))
    await sleep(2000)
    const all = [...r.h.frames, ...r.g.frames, ...h2.frames]
    assert(!all.some((f) => f.type === 'ludo_game_started'), 'a match was started by a displaced connection')
    assert.equal(debitRows(r.hUser.profileId) + debitRows(r.gUser.profileId), 0, 'stakes were debited')
  })

  await check('[F2] displaced connection cannot leave the room', async () => {
    const r = await waitingRoom()
    const g2 = await displace(r.g, r.gUser, (c) => send(c, { type: 'leave_ludo_room' }))
    await sleep(1000)
    assert(!r.g.frames.some((f) => f.type === 'ludo_room_left'), 'displaced connection got a leave confirmation')
    const members = await roomMembers(g2, r.roomId)
    assert(members?.includes(r.gUser.profileId), `the guest was removed from the room: ${JSON.stringify(members)}`)
  })

  await check('[F3] displaced connection cannot kick a player', async () => {
    const r = await waitingRoom()
    const h2 = await displace(r.h, r.hUser, (c) => send(c, { type: 'kick_from_ludo_room', profileId: r.gUser.profileId }))
    await sleep(1000)
    assert(!r.g.frames.some((f) => f.type === 'ludo_room_kicked'), 'the guest was kicked by a displaced connection')
    const members = await roomMembers(h2, r.roomId)
    assert(members?.includes(r.gUser.profileId), `the guest was removed from the room: ${JSON.stringify(members)}`)
  })

  await check('[F4] displaced create/join do not seat the profile (create_ludo_room, join_ludo_room)', async () => {
    const lonely = await register(), host = await register()
    const hostClient = await connect(host)
    const h0 = hostClient.frames.length
    send(hostClient, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
    const created = await until('room', () => frameSince(hostClient, h0, (f) => f.type === 'ludo_room_updated'))
    const l1 = await connect(lonely)
    const l2 = await displace(l1, lonely, (c) => {
      send(c, { type: 'join_ludo_room', ludoRoomId: created.room.id })
      send(c, { type: 'create_ludo_room', stake: STAKE, playerCount: 2, manualStart: true })
    })
    await sleep(1000)
    const members = await roomMembers(hostClient, created.room.id)
    assert(!members?.includes(lonely.profileId), 'the displaced connection seated the profile in the room')
    const from = hostClient.frames.length
    send(hostClient, { type: 'request_ludo_rooms_list' })
    const list = await until('rooms list', () => frameSince(hostClient, from, (f) => f.type === 'ludo_rooms_list'))
    assert(!list.rooms.some((room: any) => room.players.some((p: any) => p.profileId === lonely.profileId)), 'the displaced connection created a room')
    void l2
  })

  await check('[F5] a displaced rooms-list request does not move the membership back to the stale connection', async () => {
    const r = await waitingRoom()
    // Старата връзка не чете сокета си: съобщението ѝ идва, след като новата вече е вързана.
    const rawSocket = (r.h.ws as any)._socket
    rawSocket.pause()
    r.h.ws.on('message', (raw) => { if (JSON.parse(raw.toString()).type === 'session_displaced') send(r.h, { type: 'request_ludo_rooms_list' }) })
    const h2 = await connect(r.hUser)
    await roomMembers(h2, r.roomId) // новата връзка поема членството
    rawSocket.resume()
    await until('old closed late', () => r.h.closed)
    await sleep(500)
    const from = h2.frames.length
    send(h2, { type: 'start_ludo_room' })
    await until('started', () => frameSince(h2, from, (f) => f.type === 'ludo_game_started'))
  })

  await check('[F6] live connection keeps the normal room functionality: rebinding, start (debited once)', async () => {
    const r = await waitingRoom()
    const h2 = await displace(r.h, r.hUser, () => {})
    await roomMembers(h2, r.roomId) // списъкът вързва членството към новата връзка
    const h0 = h2.frames.length, g0 = r.g.frames.length
    send(h2, { type: 'start_ludo_room' })
    await until('started host', () => frameSince(h2, h0, (f) => f.type === 'ludo_game_started'))
    await until('started guest', () => frameSince(r.g, g0, (f) => f.type === 'ludo_game_started'))
    assert(debitRows(r.hUser.profileId) === 1 && debitRows(r.gUser.profileId) === 1, 'stakes were not debited exactly once')
  })

  await check('[F7] live connection can leave the room and kick a player', async () => {
    const r = await waitingRoom()
    // kick от хоста
    const g0 = r.g.frames.length
    send(r.h, { type: 'kick_from_ludo_room', profileId: r.gUser.profileId })
    await until('kicked', () => frameSince(r.g, g0, (f) => f.type === 'ludo_room_kicked'))
    // напускане от госта в друга стая
    const r2 = await waitingRoom()
    const from = r2.g.frames.length
    send(r2.g, { type: 'leave_ludo_room' })
    await until('left', () => frameSince(r2.g, from, (f) => f.type === 'ludo_room_left'))
    const members = await roomMembers(r2.h, r2.roomId)
    assert(members && !members.includes(r2.gUser.profileId), `the guest is still in the room: ${JSON.stringify(members)}`)
  })

  assert(exitCode === 'running' && child!.pid === pid, 'server restarted')
} finally {
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nLudo displaced connection real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

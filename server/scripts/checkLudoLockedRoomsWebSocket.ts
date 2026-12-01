/**
 * checkLudoLockedRoomsWebSocket.ts — Етап 3А: заключени маси и общи покани в „Не се сърди човече“.
 *
 * [L0] ludoRoomsStore (в процеса): заключена/отключена, право за сядане, премахване от
 *      домакина, напускане и повторно влизане, onRoomRemoved при старт/изпразване.
 * [W*] Реален изолиран сървър (временна база), реални регистрации и WebSocket:
 *      непоканен → ludo_room_locked; покана към приятел / не приятел; чужда покана;
 *      друга игра; приемане → сядане; повторно приемане; reconnect не заобикаля;
 *      Белот не е в общите покани; напускане на домакина → поканите се отменят;
 *      „Гледай“ на мач от заключена стая — само за поканените; отключена — както досега.
 *      Наблюдението е VIP функция: без VIP → ludo_match_watch_vip_required; VIP не отключва
 *      заключена стая; отнет VIP по време на наблюдение → ludo_spectator_ended (vip_required).
 *
 * Пускане: cd server && npx tsx scripts/checkLudoLockedRoomsWebSocket.ts
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { verifyVerificationCode } from '../src/db/authHelpers.js'
import { createLudoRoomsStore, type LudoRoom } from '../src/game/ludoRoomsStore.js'
import { createLudoMatchRuntime, type LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import { buildLudoMatchSnapshotRow } from '../src/db/activeLudoMatchSnapshotStore.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'

const TEST_REGISTRATION_SECRET = 'ludo-locked-ws-registration-secret-0123456789'
let testDatabaseFile = ''

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: unknown): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason instanceof Error ? reason.message : String(reason)}`)
}
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err) }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

// ─── [L0] Store в процеса ────────────────────────────────────────────────────
console.log('\ncheckLudoLockedRoomsWebSocket\n')
console.log('[L0] ludoRoomsStore')
{
  const removed: string[] = []
  const ready: string[] = []
  const store = createLudoRoomsStore({
    onRoomsChanged: () => {},
    onRoomReady: (room) => { ready.push(room.id) },
    onMemberKicked: () => {},
    onRoomRemoved: (room) => { removed.push(room.id) },
  })
  const player = (id: string) => ({ connectionId: `c-${id}`, profileId: id, displayName: id, avatarUrl: null })
  const open = store.createRoom({ ...player('oh'), stake: 1000, playerCount: 2, manualStart: true })
  await check('отключена стая: без locked/authorizedProfileIds (досегашната форма)', () => {
    assert(open.ok && open.room.locked === undefined && open.room.authorizedProfileIds === undefined, JSON.stringify(open))
  })
  const locked = store.createRoom({ ...player('lh'), stake: 1000, playerCount: 4, manualStart: true, locked: true })
  assert(locked.ok, 'create locked')
  const roomId = locked.room.id
  await check('заключена стая: право само за създателя', () => {
    assert(locked.room.locked === true && [...locked.room.authorizedProfileIds!].join() === 'lh', 'auth')
  })
  await check('непоканен → ludo_room_locked; стаята е непроменена', () => {
    const r = store.joinRoom({ roomId, ...player('x') })
    assert(!r.ok && r.code === 'ludo_room_locked' && r.message === 'Масата е заключена — нужна е покана.', JSON.stringify(r))
    assert(store.getRoomById(roomId)!.players.length === 1, 'players')
  })
  await check('authorizeProfile → сядане; отключена/непозната стая → false', () => {
    assert(store.authorizeProfile(roomId, 'f') === true, 'authorize')
    assert(store.joinRoom({ roomId, ...player('f') }).ok, 'join')
    assert(store.authorizeProfile(open.ok ? open.room.id : '', 'z') === false && store.authorizeProfile('missing', 'z') === false, 'false cases')
  })
  await check('премахнат от домакина губи правото → директно повторно влизане: ludo_room_locked', () => {
    const kick = store.kickMember('c-lh', 'f')
    assert(kick.ok, 'kick')
    assert(!store.getRoomById(roomId)!.authorizedProfileIds!.has('f') && store.getRoomById(roomId)!.authorizedProfileIds!.has('lh'), 'auth revoked, host kept')
    const rejoin = store.joinRoom({ roomId, ...player('f') })
    assert(!rejoin.ok && rejoin.code === 'ludo_room_locked', JSON.stringify(rejoin))
  })
  await check('нова покана (ново право) след премахване → сяда отново', () => {
    assert(store.authorizeProfile(roomId, 'f') === true, 'reauthorize')
    assert(store.joinRoom({ roomId, ...player('f') }).ok, 'rejoin after new invite')
  })
  await check('напуснал и върнал се → сяда (правото е за живота на стаята)', () => {
    store.leaveRoom('c-f')
    assert(store.joinRoom({ roomId, ...player('f') }).ok, 'rejoin after leave')
  })
  await check('onRoomRemoved: при изпразване и при старт (finalizeRoomStart), не при напускане на един', () => {
    store.leaveRoom('c-f')
    assert(!removed.includes(roomId), 'not on partial leave')
    store.leaveRoom('c-lh')
    assert(removed.includes(roomId), 'on empty')
    const s = store.createRoom({ ...player('sh'), stake: 1000, playerCount: 2, manualStart: true, locked: true })
    assert(s.ok, 'create')
    store.authorizeProfile(s.room.id, 'sf'); store.joinRoom({ roomId: s.room.id, ...player('sf') })
    store.finalizeRoomStart(s.room.id, 'm1')
    assert(removed.includes(s.room.id) && ready.includes(s.room.id), 'on start')
  })
  await check('парсер: create_ludo_room locked:true се пази, невалиден тип → отказ; invite_to_table — структура', () => {
    const p = parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, manualStart: false, locked: true })) as any
    assert(p?.locked === true, 'locked kept')
    assert(!('locked' in (parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2 })) as any)), 'absent')
    assert(parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, locked: 1 })) === null, 'invalid')
    assert(parseClientMessage(JSON.stringify({ type: 'invite_to_table', gameId: 'ludo', tableId: 't', toProfileIds: [] })) === null, 'empty targets')
    assert(parseClientMessage(JSON.stringify({ type: 'invite_to_table', gameId: 'Ludo!', tableId: 't', toProfileIds: ['a'] })) === null, 'bad gameId')
    assert(parseClientMessage(JSON.stringify({ type: 'respond_table_invite', gameId: 'ludo', inviteId: 'i' })) === null, 'accept required')
    const ok = parseClientMessage(JSON.stringify({ type: 'invite_to_table', gameId: 'ludo', tableId: 't', toProfileIds: ['a', 'a', 'b'], extra: 1 })) as any
    assert(ok?.toProfileIds.join() === 'a,b' && !('extra' in ok), 'dedupe + whitelist')
  })
  void (null as unknown as LudoRoom)
}

console.log('\n[L2] Правото за гледане в записа на мача (ludoMatchRuntime)')
{
  const snapshots: LudoMatchSnapshot[] = []
  const runtime = createLudoMatchRuntime({ onSnapshot: (s) => snapshots.push(s), randomTwoPlayerCreatorColor: () => 'red' })
  const room = (locked: boolean, authorized: string[]): LudoRoom => ({
    id: randomUUID(), stake: 1000, playerCount: 2, manualStart: true, hostProfileId: 'h', createdAt: 1,
    players: [{ connectionId: 'ch', profileId: 'h', displayName: 'h', avatarUrl: null }, { connectionId: 'cg', profileId: 'g', displayName: 'g', avatarUrl: null }],
    ...(locked ? { locked: true, authorizedProfileIds: new Set(authorized) } : {}),
  })
  const lockedSnapshot = runtime.createMatch(room(true, ['h', 'g', 'w']), 'm-locked')
  const openSnapshot = runtime.createMatch(room(false, []), 'm-open')
  await check('мач от заключена стая: roomAccess в snapshot-а и в реда за записа', () => {
    assert(JSON.stringify(lockedSnapshot.roomAccess) === JSON.stringify({ locked: true, authorizedProfileIds: ['h', 'g', 'w'] }), JSON.stringify(lockedSnapshot.roomAccess))
    assert(JSON.parse(buildLudoMatchSnapshotRow(lockedSnapshot).snapshotJson).roomAccess?.authorizedProfileIds?.join() === 'h,g,w', 'row json')
  })
  await check('мач от отключена стая: без полето (записът е като досега)', () => {
    assert(!('roomAccess' in openSnapshot) && !('roomAccess' in JSON.parse(buildLudoMatchSnapshotRow(openSnapshot).snapshotJson)), 'no field')
    assert(runtime.getRoomAccessProfileIds('m-open') === null, 'open')
  })
  await check('getRoomAccessProfileIds = правоимащи + участници', () => {
    assert([...runtime.getRoomAccessProfileIds('m-locked')!].sort().join() === 'g,h,w', JSON.stringify([...runtime.getRoomAccessProfileIds('m-locked')!]))
  })
  const persisted = (snapshot: LudoMatchSnapshot, roomAccess: unknown, drop = false): LudoMatchSnapshot => {
    const copy = JSON.parse(buildLudoMatchSnapshotRow(snapshot).snapshotJson)
    if (drop) delete copy.roomAccess; else copy.roomAccess = roomAccess
    return { ...copy, matchId: `${snapshot.matchId}-${randomUUID()}`, events: [], serverNow: 0 }
  }
  const restored = createLudoMatchRuntime({ onSnapshot: () => {} })
  const restoreAndRead = (snapshot: LudoMatchSnapshot) => { restored.restoreMatch(snapshot); return restored.getRoomAccessProfileIds(snapshot.matchId) }
  await check('рестарт: заключен мач остава заключен със същите права', () => {
    const access = restoreAndRead(persisted(lockedSnapshot, lockedSnapshot.roomAccess))
    assert(access !== null && [...access].sort().join() === 'g,h,w', JSON.stringify(access && [...access]))
  })
  await check('стар запис без полето → без ограничение (досегашното поведение)', () => {
    assert(restoreAndRead(persisted(lockedSnapshot, undefined, true)) === null, 'legacy open')
  })
  for (const [label, bad] of [['низ', 'locked'], ['locked:false', { locked: false, authorizedProfileIds: ['w'] }], ['без списък', { locked: true }],
    ['списък с невалидни стойности', { locked: true, authorizedProfileIds: [1, ''] }], ['null', null], ['масив', []]] as const) {
    await check(`повреден запис (${label}) → остава заключен само за участниците`, () => {
      const access = restoreAndRead(persisted(lockedSnapshot, bad))
      assert(access !== null && [...access].sort().join() === 'g,h', JSON.stringify(access && [...access]))
    })
  }
  runtime.destroy()
  restored.destroy()
}

// ─── Изолиран сървър (същият модел като checkTableChatWebSocket.ts) ─────────

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const srv = createServer()
    srv.once('error', () => resolveFree(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolveFree(true)))
  })
}
async function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr === null || typeof addr === 'string') { reject(new Error('no port')); return }
      const p = addr.port
      srv.close(() => resolveFree(p))
    })
  })
}
async function waitForCondition(label: string, predicate: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(100)
  }
  throw new Error(`Timeout: ${label}`)
}
async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const setCookie = (res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  let json: any = null
  try { json = await res.json() } catch { /* not json */ }
  return { status: res.status, body: json, setCookie }
}

const sourceServerRoot = resolve(process.argv.slice(2).find((a) => a.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd())

async function retryRm(path: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return } catch { /* retry */ }
    await sleep(250)
  }
}
async function createIsolatedServerRoot(originalServerRoot: string) {
  const root = await mkdtemp(join(tmpdir(), 'belot-ludo-locked-ws-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(originalServerRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(originalServerRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(originalServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(originalServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(originalServerRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(originalServerRoot, '..', 'node_modules'), join(root, 'node_modules'), linkType)
  return { serverDir, cleanup: () => retryRm(root) }
}

type RunningServer = { child: ChildProcessByStdio<null, Readable, Readable>; output(): string }
function startServer(serverDir: string, port: number): RunningServer {
  const chunks: string[] = []
  // Без междинния tsx CLI процес: kill() спира самия сървър (нужно за реалния
  // рестарт върху същата база — иначе дъщерният процес държи SQLite файла).
  const child = spawn(process.execPath, ['--import', 'tsx', join('src', 'index.ts')], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => chunks.push(c))
  child.stderr.on('data', (c) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function stopServer(server: RunningServer | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  await new Promise<void>((r) => {
    const t = setTimeout(() => { server.child.kill('SIGKILL'); r() }, 10_000)
    server.child.once('exit', () => { clearTimeout(t); r() })
  })
}
function withDb<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile, { open: true, timeout: 5_000 })
  try { return run(db) } finally { db.close() }
}
function setWalletBalance(profileId: string, amount: number): void {
  withDb((db) => {
    const res = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = ? WHERE profile_id = ?').run(amount, profileId)
    if (Number(res.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(profileId, amount)
  })
}
/** Наблюдението („Гледай“) е VIP функция — сървърът чете vip_status при всяка проверка. */
function grantVip(profileId: string): void {
  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
  withDb((db) => db.prepare(`INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until, updated_at = CURRENT_TIMESTAMP`).run(profileId, until))
}
function revokeVip(profileId: string): void {
  withDb((db) => db.prepare('DELETE FROM vip_status WHERE profile_id = ?').run(profileId))
}
function befriend(a: string, b: string): void {
  const [lower, higher] = [a, b].sort()
  withDb((db) => db.prepare(`INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status, kind)
    VALUES (?, ?, ?, ?, ?, 'accepted', 'friend')`).run(randomUUID(), a, b, lower, higher))
}
function bruteForceVerificationCode(databaseFilePath: string, pendingRegistrationId: string, secret: string): string {
  const db = new DatabaseSync(databaseFilePath, { open: true })
  const row = db.prepare('SELECT code_hash FROM pending_registrations WHERE pending_registration_id = ?').get(pendingRegistrationId) as { code_hash: string } | undefined
  db.close()
  if (!row) throw new Error(`pending_registrations row not found: ${pendingRegistrationId}`)
  for (let candidate = 0; candidate < 1_000_000; candidate++) {
    const code = candidate.toString().padStart(6, '0')
    if (verifyVerificationCode(code, secret, row.code_hash)) return code
  }
  throw new Error('Could not brute-force the verification code')
}

type TestClient = { profileId: string; cookie: string; ws: WebSocket; frames: any[] }
async function registerProfile(port: number, tag: string): Promise<{ cookie: string; profileId: string }> {
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, {
    email: `ludo-locked-${tag}-${runId}@example.test`, password: 'LudoLockedWs1!', displayName: `LLW ${tag}`, gender: 'male', visitorId: randomUUID(),
  })
  const pendingRegistrationId: string | undefined = reg.body?.pendingRegistrationId
  if (!pendingRegistrationId) throw new Error(`Registration failed for ${tag}: ${JSON.stringify(reg.body)}`)
  const code = bruteForceVerificationCode(testDatabaseFile, pendingRegistrationId, TEST_REGISTRATION_SECRET)
  const verifyBody = { pendingRegistrationId, code, rememberMe: true }
  let verified: Awaited<ReturnType<typeof httpJson>>
  try { verified = await httpJson(port, 'POST', '/api/auth/verify-registration-email', null, verifyBody) } catch {
    await sleep(200)
    verified = await httpJson(port, 'POST', '/api/auth/verify-registration-email', null, verifyBody)
  }
  if (verified.status !== 200) throw new Error(`Email verification failed for ${tag}: ${JSON.stringify(verified.body)}`)
  return { cookie: verified.setCookie as string, profileId: verified.body.session.profile.profileId }
}
async function openSocket(port: number, cookie: string): Promise<{ ws: WebSocket; frames: any[] }> {
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: cookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* ignore */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { ws, frames }
}
async function connectClient(port: number, tag: string): Promise<TestClient> {
  const { cookie, profileId } = await registerProfile(port, tag)
  const { ws, frames } = await openSocket(port, cookie)
  return { profileId, cookie, ws, frames }
}
function send(client: TestClient, message: Record<string, unknown>): void { client.ws.send(JSON.stringify(message)) }
async function waitForFrame(client: TestClient, predicate: (frame: any) => boolean, label: string, timeoutMs = 8_000): Promise<any> {
  try { await waitForCondition(label, () => client.frames.some(predicate), timeoutMs) } catch (err) {
    console.error(`[debug] frames for "${label}":`, JSON.stringify(client.frames.slice(-12)))
    throw err
  }
  return client.frames.findLast(predicate)
}
/** Изпраща и чака следващ кадър, отговарящ на условието (само кадри след изпращането). */
async function request(client: TestClient, message: Record<string, unknown>, predicate: (frame: any) => boolean, label: string): Promise<any> {
  const start = client.frames.length
  send(client, message)
  await waitForCondition(label, () => client.frames.slice(start).some(predicate), 8_000).catch((err) => {
    console.error(`[debug] frames for "${label}":`, JSON.stringify(client.frames.slice(start)))
    throw err
  })
  return client.frames.slice(start).find(predicate)
}
const isError = (code: string) => (f: any) => f.type === 'error' && f.code === code
const isInviteError = (code: string) => (f: any) => f.type === 'table_invite_error' && f.code === code

let server: RunningServer | null = null
const isolated = await createIsolatedServerRoot(sourceServerRoot)
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')

let friend2Restarted: TestClient | null = null
try {
  let port = await findFreePort()
  if (!(await isPortFree(port))) throw new Error(`Port ${port} in use`)
  server = startServer(isolated.serverDir, port)
  console.log(`\nWaiting for server on port ${port}...`)
  try {
    await waitForCondition('backend health', async () => {
      try {
        const r = await fetch(`http://localhost:${port}/health`)
        const h = await r.json()
        return r.status === 200 && h.ok === true && h.gameWorkerLifecycle?.state === 'ready'
      } catch { return false }
    }, 30_000)
  } catch (err) {
    console.error(server.output())
    throw err
  }
  console.log('Server ready.\n')

  const stake = withDb((db) => (db.prepare('SELECT stake_amount AS s FROM match_rooms WHERE is_enabled = 1 AND min_level <= 1 ORDER BY stake_amount LIMIT 1').get() as { s: number } | undefined)?.s)
  if (!stake) throw new Error('no enabled stake for level 1')

  const host = await connectClient(port, 'host')
  const friend = await connectClient(port, 'friend')
  let outsider = await connectClient(port, 'out')
  const friend2 = await connectClient(port, 'friend2')
  const openA = await connectClient(port, 'openA')
  const openB = await connectClient(port, 'openB')
  let c1 = await connectClient(port, 'c1')
  const c2 = await connectClient(port, 'c2')
  for (const c of [host, friend, outsider, friend2, openA, openB, c1, c2]) setWalletBalance(c.profileId, 1_000_000)
  befriend(host.profileId, friend.profileId)
  befriend(friend2.profileId, host.profileId)
  befriend(c1.profileId, c2.profileId)

  console.log('[W] Заключена стая през WebSocket')
  let roomId = ''
  await check('[W1] create_ludo_room locked:true → стая (списъкът — без промяна на формата)', async () => {
    const f = await request(host, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: true, locked: true }, (x) => x.type === 'ludo_room_updated', 'room created')
    roomId = f.room.id
    assert(typeof roomId === 'string' && f.room.players.length === 1, JSON.stringify(f))
    // Етап 4: стаята показва само, че е заключена (за „Заключена“ в чакалнята); списъкът с правоимащи не излиза.
    assert(f.room.locked === true && !('authorizedProfileIds' in f.room), 'locked flag only (no auth list leak)')
  })

  await check('[W2] непоканен → ludo_room_locked; директна заявка не заобикаля', async () => {
    const f = await request(outsider, { type: 'join_ludo_room', ludoRoomId: roomId }, isError('ludo_room_locked'), 'locked join')
    assert(f.message === 'Масата е заключена — нужна е покана.', f.message)
  })

  let inviteId = ''
  await check('[W3] покана: приятели — изпратени; не приятел — not_friend', async () => {
    const result = await request(host, { type: 'invite_to_table', gameId: 'ludo', tableId: roomId, toProfileIds: [friend.profileId, outsider.profileId, friend2.profileId] }, (x) => x.type === 'table_invite_result', 'invite result')
    assert(result.sent.length === 2 && result.sent.map((s: any) => s.toProfileId).sort().join() === [friend.profileId, friend2.profileId].sort().join(), JSON.stringify(result))
    assert(result.rejected.length === 1 && result.rejected[0].code === 'not_friend', JSON.stringify(result))
    const received = await waitForFrame(friend, (x) => x.type === 'table_invite_received', 'invite received')
    assert(received.gameId === 'ludo' && received.tableId === roomId && received.fromProfileId === host.profileId, JSON.stringify(received))
    inviteId = received.inviteId
    assert(!outsider.frames.some((x) => x.type === 'table_invite_received'), 'outsider got no invite')
    // friend2 приема, но НЕ сяда — правоимащ зрител на бъдещия мач.
    const invite2 = await waitForFrame(friend2, (x) => x.type === 'table_invite_received', 'invite2 received')
    await request(friend2, { type: 'respond_table_invite', gameId: 'ludo', inviteId: invite2.inviteId, accept: true }, (x) => x.type === 'table_invite_accept_confirmed', 'friend2 accepts')
  })

  await check('[W4] покана за чужда маса (tableId на друга стая) → not_seated', async () => {
    await request(friend2, { type: 'invite_to_table', gameId: 'ludo', tableId: roomId, toProfileIds: [host.profileId] }, isInviteError('not_seated'), 'foreign table')
  })

  await check('[W5] чужд профил използва поканата → invite_not_found; с gameId svara/belot → invite_not_found/unsupported_game', async () => {
    await request(outsider, { type: 'respond_table_invite', gameId: 'ludo', inviteId, accept: true }, isInviteError('invite_not_found'), 'foreign accept')
    await request(friend, { type: 'respond_table_invite', gameId: 'svara', inviteId, accept: true }, isInviteError('invite_not_found'), 'other game')
    await request(friend, { type: 'respond_table_invite', gameId: 'belot', inviteId, accept: true }, isInviteError('unsupported_game'), 'belot not registered')
    await request(outsider, { type: 'join_ludo_room', ludoRoomId: roomId }, isError('ludo_room_locked'), 'still locked for outsider')
  })

  await check('[W5b] reconnect на непоканения (нова WS връзка, свободно място) не заобикаля заключването', async () => {
    outsider.ws.close()
    const reopened = await openSocket(port, outsider.cookie)
    outsider = { ...outsider, ws: reopened.ws, frames: reopened.frames }
    await request(outsider, { type: 'request_ludo_rooms_list' }, (x) => x.type === 'ludo_rooms_list', 'list after reconnect')
    await request(outsider, { type: 'join_ludo_room', ludoRoomId: roomId }, isError('ludo_room_locked'), 'after reconnect')
  })

  await check('[W6] приемане → потвърждение и известие; после сядане', async () => {
    await request(friend, { type: 'respond_table_invite', gameId: 'ludo', inviteId, accept: true }, (x) => x.type === 'table_invite_accept_confirmed' && x.tableId === roomId, 'accept')
    await waitForFrame(host, (x) => x.type === 'table_invite_accepted' && x.inviteId === inviteId, 'host notified')
    const f = await request(friend, { type: 'join_ludo_room', ludoRoomId: roomId }, (x) => x.type === 'ludo_room_updated' && x.room.players.length === 2, 'friend joins')
    assert(f.room.players.some((p: any) => p.profileId === friend.profileId), 'seated')
  })

  await check('[W7] повторно приемане → invite_not_found', async () => {
    await request(friend, { type: 'respond_table_invite', gameId: 'ludo', inviteId, accept: true }, isInviteError('invite_not_found'), 'second accept')
  })

  await check('[W7b] премахнат от домакина → директна заявка за сядане: ludo_room_locked', async () => {
    send(host, { type: 'kick_from_ludo_room', profileId: friend.profileId })
    await waitForFrame(friend, (x) => x.type === 'ludo_room_kicked' && x.ludoRoomId === roomId, 'kicked')
    await request(friend, { type: 'join_ludo_room', ludoRoomId: roomId }, isError('ludo_room_locked'), 'rejoin after kick')
  })

  await check('[W7c] нова покана след премахването → приемане → сяда отново', async () => {
    const before = friend.frames.length
    await request(host, { type: 'invite_to_table', gameId: 'ludo', tableId: roomId, toProfileIds: [friend.profileId] }, (x) => x.type === 'table_invite_result' && x.sent.length === 1, 'reinvite')
    await waitForCondition('reinvite received', () => friend.frames.slice(before).some((x) => x.type === 'table_invite_received'), 8_000)
    const again = friend.frames.slice(before).find((x) => x.type === 'table_invite_received')
    await request(friend, { type: 'respond_table_invite', gameId: 'ludo', inviteId: again.inviteId, accept: true }, (x) => x.type === 'table_invite_accept_confirmed', 'accept again')
    await request(friend, { type: 'join_ludo_room', ludoRoomId: roomId }, (x) => x.type === 'ludo_room_updated' && x.room.players.length === 2, 'rejoin with new invite')
  })

  await check('[W9] покана при пълна маса → table_full', async () => {
    const r = await request(host, { type: 'invite_to_table', gameId: 'ludo', tableId: roomId, toProfileIds: [friend.profileId] }, (x) => x.type === 'table_invite_error' || x.type === 'table_invite_result', 'full table')
    assert(r.type === 'table_invite_error' && r.code === 'table_full', JSON.stringify(r))
  })

  let lockedMatchId = ''
  await check('[W10] ръчен старт на заключената стая → мач', async () => {
    send(host, { type: 'start_ludo_room' })
    const state = await waitForFrame(friend, (x) => x.type === 'ludo_game_state', 'match started', 12_000)
    lockedMatchId = state.snapshot.matchId
    assert(typeof lockedMatchId === 'string', 'matchId')
  })

  await check('[W11] „Гледай“ мач от заключена стая: външен VIP → ludo_match_watch_locked, без абонамент', async () => {
    grantVip(outsider.profileId)
    const f = await request(outsider, { type: 'watch_ludo_match', matchId: lockedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch locked')
    assert(f.type === 'error' && f.code === 'ludo_match_watch_locked', JSON.stringify(f))
    await sleep(300)
    assert(!outsider.frames.some((x) => x.type === 'ludo_spectator_game_state'), 'no spectator snapshot')
    assert(!host.frames.some((x) => x.type === 'ludo_match_spectators' && x.spectators?.some?.((s: any) => s.profileId === outsider.profileId)), 'not listed as spectator')
  })

  await check('[W11v] правоимащ зрител БЕЗ VIP → ludo_match_watch_vip_required, без абонамент', async () => {
    const f = await request(friend2, { type: 'watch_ludo_match', matchId: lockedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch authorized no vip')
    assert(f.type === 'error' && f.code === 'ludo_match_watch_vip_required', JSON.stringify(f))
    await sleep(300)
    assert(!friend2.frames.some((x) => x.type === 'ludo_spectator_game_state'), 'no spectator snapshot without VIP')
  })

  await check('[W11b] правоимащ VIP зрител (приел покана, не седнал) → гледа; roomAccess не стига до клиента', async () => {
    grantVip(friend2.profileId)
    const f = await request(friend2, { type: 'watch_ludo_match', matchId: lockedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch authorized')
    assert(f.type === 'ludo_spectator_game_state', JSON.stringify(f))
    assert(!('roomAccess' in f.snapshot), 'spectator snapshot leak')
    const participantFrames = friend.frames.filter((x) => (x.type === 'ludo_game_state' || x.type === 'ludo_game_started') && x.snapshot)
    assert(participantFrames.length > 0 && participantFrames.every((x) => !('roomAccess' in x.snapshot)), 'participant snapshot leak')
  })

  await check('[W11c] записът на активния мач съдържа правата (създател + приелите)', () => {
    const row = withDb((db) => db.prepare('SELECT snapshot_json AS j FROM active_ludo_match_snapshots WHERE match_id = ?').get(lockedMatchId) as { j: string } | undefined)
    const access = row ? JSON.parse(row.j).roomAccess : undefined
    assert(access?.locked === true && [host.profileId, friend.profileId, friend2.profileId].every((id) => access.authorizedProfileIds.includes(id)), JSON.stringify(access))
  })

  let openMatchId = ''
  await check('[W12] отключена стая: всеки сяда, авто старт (без промяна)', async () => {
    const created = await request(openA, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: false }, (x) => x.type === 'ludo_room_updated', 'open room')
    send(openB, { type: 'join_ludo_room', ludoRoomId: created.room.id })
    const state = await waitForFrame(openB, (x) => x.type === 'ludo_game_state', 'open match', 12_000)
    openMatchId = state.snapshot.matchId
  })

  await check('[W13] „Гледай“ мач от отключена стая (VIP) — както досега', async () => {
    await request(outsider, { type: 'watch_ludo_match', matchId: openMatchId }, (x) => x.type === 'ludo_spectator_game_state', 'watch open')
  })

  await check('[W13v] отнет VIP по време на наблюдение → ludo_spectator_ended vip_required (периодичната проверка)', async () => {
    revokeVip(outsider.profileId)
    const ended = await waitForFrame(outsider, (x) => x.type === 'ludo_spectator_ended' && x.matchId === openMatchId, 'spectator ended on VIP loss', 25_000)
    assert(ended.reason === 'vip_required', JSON.stringify(ended))
    await waitForFrame(openA, (x) => x.type === 'ludo_match_spectators' && !(x.spectators ?? []).some((s: any) => s.profileId === outsider.profileId), 'participants see spectator removed', 8_000)
  })

  await check('[W13w] без VIP директно watch_ludo_match → ludo_match_watch_vip_required', async () => {
    const f = await request(outsider, { type: 'watch_ludo_match', matchId: openMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch open no vip')
    assert(f.type === 'error' && f.code === 'ludo_match_watch_vip_required', JSON.stringify(f))
    grantVip(outsider.profileId) // за проверките след рестарта
  })

  await check('[W14] покана към отключена стая → table_not_locked', async () => {
    const created = await request(friend2, { type: 'create_ludo_room', stake, playerCount: 4, manualStart: true }, (x) => x.type === 'ludo_room_updated', 'open room 2')
    await request(friend2, { type: 'invite_to_table', gameId: 'ludo', tableId: created.room.id, toProfileIds: [host.profileId] }, isInviteError('table_not_locked'), 'open invite')
    send(friend2, { type: 'leave_ludo_room' })
    await waitForFrame(friend2, (x) => x.type === 'ludo_room_left', 'left open room 2')
  })

  await check('[W15] домакинът напуска заключената чакаща стая → висящата покана се отменя', async () => {
    const created = await request(friend2, { type: 'create_ludo_room', stake, playerCount: 4, manualStart: true, locked: true }, (x) => x.type === 'ludo_room_updated', 'locked room 2')
    const before = host.frames.length
    await request(friend2, { type: 'invite_to_table', gameId: 'ludo', tableId: created.room.id, toProfileIds: [host.profileId] }, (x) => x.type === 'table_invite_result' && x.sent.length === 1, 'invite host')
    const received = await waitForFrame(host, (x) => x.type === 'table_invite_received' && x.tableId === created.room.id, 'host got invite')
    send(friend2, { type: 'leave_ludo_room' })
    await waitForFrame(host, (x) => x.type === 'table_invite_cancelled' && x.inviteId === received.inviteId, 'cancelled on room removal')
    await request(host, { type: 'respond_table_invite', gameId: 'ludo', inviteId: received.inviteId, accept: true }, isInviteError('invite_not_found'), 'accept after cancel')
    void before
  })

  // ─── Реален рестарт: заключеният мач остава заключен; стар/повреден запис; забраната на Белот не важи ───
  let corruptedMatchId = ''
  await check('[R0] втори заключен мач (c1+c2) — записът му ще бъде повреден преди рестарта', async () => {
    const created = await request(c1, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: false, locked: true }, (x) => x.type === 'ludo_room_updated', 'c1 locked room')
    await request(c1, { type: 'invite_to_table', gameId: 'ludo', tableId: created.room.id, toProfileIds: [c2.profileId] }, (x) => x.type === 'table_invite_result' && x.sent.length === 1, 'c1 invites c2')
    const inv = await waitForFrame(c2, (x) => x.type === 'table_invite_received', 'c2 invite')
    await request(c2, { type: 'respond_table_invite', gameId: 'ludo', inviteId: inv.inviteId, accept: true }, (x) => x.type === 'table_invite_accept_confirmed', 'c2 accepts')
    send(c2, { type: 'join_ludo_room', ludoRoomId: created.room.id })
    const state = await waitForFrame(c2, (x) => x.type === 'ludo_game_state' || x.type === 'ludo_game_started', 'c match', 12_000)
    corruptedMatchId = state.snapshot.matchId
    assert(typeof corruptedMatchId === 'string', 'match id')
  })

  await check('[R1] записът на отключения мач е в стария формат (без полето)', () => {
    const legacyRow = withDb((db) => db.prepare('SELECT snapshot_json AS j FROM active_ludo_match_snapshots WHERE match_id = ?').get(openMatchId) as { j: string })
    assert(!('roomAccess' in JSON.parse(legacyRow.j)), 'open match row has no field (old format)')
  })

  await check('[R2] реален рестарт; докато сървърът е спрян: повреден roomAccess на втория мач, забрана outsider↔friend2 и включен флаг', async () => {
    await stopServer(server)
    withDb((db) => {
      const row = db.prepare('SELECT snapshot_json AS j FROM active_ludo_match_snapshots WHERE match_id = ?').get(corruptedMatchId) as { j: string }
      const json = JSON.parse(row.j)
      json.roomAccess = { locked: 'yes', authorizedProfileIds: 'everyone' }
      db.prepare('UPDATE active_ludo_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(JSON.stringify(json), corruptedMatchId)
      const accounts = [outsider.profileId, friend2.profileId].map((id) => (db.prepare('SELECT account_id AS a FROM profiles WHERE profile_id = ?').get(id) as { a: string }).a)
      const [low, high] = accounts[0]! < accounts[1]! ? [{ a: accounts[0]!, p: outsider.profileId }, { a: accounts[1]!, p: friend2.profileId }] : [{ a: accounts[1]!, p: friend2.profileId }, { a: accounts[0]!, p: outsider.profileId }]
      const nowIso = new Date().toISOString()
      db.prepare(`INSERT INTO co_play_restrictions (restriction_id, account_low_id, account_high_id, game_scope, selected_profile_low_id, selected_profile_high_id,
        selected_profile_low_name_snapshot, selected_profile_high_name_snapshot, reason, duration_days, created_at, created_by_profile_id, expires_at, activated_at)
        VALUES (?, ?, ?, 'belot', ?, ?, 'low', 'high', 'Етап 3А тест', NULL, ?, NULL, NULL, ?)`).run(randomUUID(), low.a, high.a, low.p, high.p, nowIso, nowIso)
      db.prepare(`UPDATE co_play_restriction_settings SET setting_value = '1' WHERE setting_key = 'co_play_restrictions_enabled'`).run()
    })
    port = await findFreePort()
    server = startServer(isolated.serverDir, port)
    await waitForCondition('backend health after restart', async () => {
      try {
        const r = await fetch(`http://localhost:${port}/health`)
        const h = await r.json()
        return r.status === 200 && h.ok === true && h.gameWorkerLifecycle?.state === 'ready'
      } catch { return false }
    }, 30_000)
    for (const client of [outsider, friend2, c1]) client.ws.close()
    const reopen = async (client: TestClient): Promise<TestClient> => { const s = await openSocket(port, client.cookie); return { ...client, ws: s.ws, frames: s.frames } }
    outsider = await reopen(outsider)
    friend2Restarted = await reopen(friend2)
    c1 = await reopen(c1)
  })

  await check('[R3] след рестарт: заключеният мач НЕ е публичен — външен → ludo_match_watch_locked', async () => {
    const f = await request(outsider, { type: 'watch_ludo_match', matchId: lockedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch locked after restart')
    assert(f.type === 'error' && f.code === 'ludo_match_watch_locked', JSON.stringify(f))
  })

  await check('[R4] след рестарт: правоимащ зрител (приел покана) → гледа', async () => {
    const f = await request(friend2Restarted!, { type: 'watch_ludo_match', matchId: lockedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch authorized after restart')
    assert(f.type === 'ludo_spectator_game_state' && !('roomAccess' in f.snapshot), JSON.stringify(f).slice(0, 300))
  })

  await check('[R5] след рестарт: стар запис без полето (отключен мач) → гледа се както досега', async () => {
    await request(outsider, { type: 'watch_ludo_match', matchId: openMatchId }, (x) => x.type === 'ludo_spectator_game_state', 'watch open after restart')
  })

  await check('[R6] след рестарт: повреден запис НЕ отваря мача — външен и неупълномощен → отказ; участник → гледа', async () => {
    grantVip(c1.profileId) // наблюдението е VIP функция — тук се проверява само повреденият запис
    const out = await request(outsider, { type: 'watch_ludo_match', matchId: corruptedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch corrupted outsider')
    assert(out.type === 'error' && out.code === 'ludo_match_watch_locked', JSON.stringify(out))
    const f2 = await request(friend2Restarted!, { type: 'watch_ludo_match', matchId: corruptedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch corrupted friend2')
    assert(f2.type === 'error' && f2.code === 'ludo_match_watch_locked', JSON.stringify(f2))
    const own = await request(c1, { type: 'watch_ludo_match', matchId: corruptedMatchId }, (x) => x.type === 'error' || x.type === 'ludo_spectator_game_state', 'watch corrupted participant')
    assert(own.type === 'ludo_spectator_game_state', JSON.stringify(own).slice(0, 300))
  })

  await check('[R7] реална, включена забрана на Белот НЕ важи в Човече: отключена стая → сяда', async () => {
    send(friend2Restarted!, { type: 'unwatch_ludo_match', matchId: lockedMatchId })
    const created = await request(friend2Restarted!, { type: 'create_ludo_room', stake, playerCount: 4, manualStart: true }, (x) => x.type === 'ludo_room_updated', 'friend2 open room')
    const f = await request(outsider, { type: 'join_ludo_room', ludoRoomId: created.room.id }, (x) => x.type === 'error' || (x.type === 'ludo_room_updated' && x.room.players.length === 2), 'join despite belot restriction')
    assert(f.type === 'ludo_room_updated' && f.room.players.some((p: any) => p.profileId === outsider.profileId), JSON.stringify(f))
    send(outsider, { type: 'leave_ludo_room' })
    await waitForFrame(outsider, (x) => x.type === 'ludo_room_left', 'outsider left')
    send(friend2Restarted!, { type: 'leave_ludo_room' })
    await waitForFrame(friend2Restarted!, (x) => x.type === 'ludo_room_left', 'friend2 left')
  })

  await check('[R8] забраната на Белот НЕ важи и при покана, приемане и сядане на заключена стая', async () => {
    befriend(friend2.profileId, outsider.profileId)
    const created = await request(friend2Restarted!, { type: 'create_ludo_room', stake, playerCount: 4, manualStart: true, locked: true }, (x) => x.type === 'ludo_room_updated', 'friend2 locked room')
    const r = await request(friend2Restarted!, { type: 'invite_to_table', gameId: 'ludo', tableId: created.room.id, toProfileIds: [outsider.profileId] }, (x) => x.type === 'table_invite_result', 'invite despite belot restriction')
    assert(r.sent.length === 1 && r.rejected.length === 0, JSON.stringify(r))
    const inv = await waitForFrame(outsider, (x) => x.type === 'table_invite_received' && x.tableId === created.room.id, 'outsider invite')
    await request(outsider, { type: 'respond_table_invite', gameId: 'ludo', inviteId: inv.inviteId, accept: true }, (x) => x.type === 'table_invite_accept_confirmed', 'accept despite restriction')
    await request(outsider, { type: 'join_ludo_room', ludoRoomId: created.room.id }, (x) => x.type === 'ludo_room_updated' && x.room.players.length === 2, 'join locked despite restriction')
    send(outsider, { type: 'leave_ludo_room' })
    send(friend2Restarted!, { type: 'leave_ludo_room' })
  })

  await check('[R9] забраната е реално активна в системата на Белот (контролна проверка на теста)', () => {
    const active = withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM co_play_restrictions WHERE ended_at IS NULL AND activated_at IS NOT NULL').get() as { n: number }).n)
    const enabled = withDb((db) => (db.prepare("SELECT setting_value AS v FROM co_play_restriction_settings WHERE setting_key = 'co_play_restrictions_enabled'").get() as { v: string }).v)
    assert(active === 1 && enabled === '1', JSON.stringify({ active, enabled }))
  })

  await check('[W16] невалидни кадри → общият отказ на протокола (без промяна на състоянието)', async () => {
    await request(outsider, { type: 'invite_to_table', gameId: 'ludo', tableId: roomId, toProfileIds: 'x' }, (x) => x.type === 'error' && x.message === 'Invalid message payload.', 'bad frame')
  })

  await check('[W17] сървърът не е логнал грешки на поканите', () => {
    assert(!server!.output().includes('[table-invites] failed'), 'table-invites errors in log')
  })
} finally {
  await stopServer(server)
  await isolated.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

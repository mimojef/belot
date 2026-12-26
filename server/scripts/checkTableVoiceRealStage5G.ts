/**
 * checkTableVoiceRealStage5G — Етап 5Г на Домино: PRODUCTION свързването на гласа върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база, реални HTTP регистрации и WebSocket клиенти, реалната гласова услуга
 * + локален fake LiveKit). Шевът за платени мачове НЕ се подава никъде (както в production): доказва се, че преградата остава затворена ПРЕДИ гласовата резервация и че гласът на другите игри не е засегнат.
 *
 *  [R1] сървърът стартира с регистриран адаптер „domino“ в общата гласова услуга; общият boot приключва; няма грешки на комуникационния слой
 *  [R2] администратор и VIP със достъп: създаване на маса с глас → domino_paid_matches_unavailable; НИТО ЕДИН ред в гласовите таблици за „domino“, нито един LiveKit CreateRoom; невалиден voiceEnabled → типизиран отказ
 *  [R3] профил без роля: същият отказ domino_not_available за всяко съобщение с глас; нищо не се резервира
 *  [R4] гласът на другите игри е непроменен: Белот с глас работи (ред game_id belot), разбивката по игра няма „domino“, смяната на „VIP ограничения за общуване“ стига и до връзка с достъп до Домино
 *  [R5] нищо не е публично: опцията за гласова маса и административният изглед не споменават Домино
 *
 * Пускане: npm run check:domino-voice-real-stage5g (от папка server; ~1 мин — студено стартиране на реалния сървър).
 */
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, rmdir, symlink } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { TEST_REGISTRATION_SECRET, configureDirectRegistrationForTest, prepareDirectRegistration } from './fixtures/directRegistrationTestEnv.js'

const API_KEY = `APIdom${randomUUID().slice(0, 8)}`
const API_SECRET = randomUUID() + randomUUID()
const NAMESPACE = 'domv'
const PASSWORD = 'DominoVoice1!'
const sourceServerRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let testDatabaseFile = ''

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolveFree(port)) })
  })
}
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (predicate()) return; await sleep(50) }
  throw new Error(`timeout: ${label}`)
}

// ─── Fake LiveKit ───────────────────────────────────────────────────────────
const fakeRooms = new Map<string, Set<string>>()
const fakeCalls: string[] = []
function verifyAdmin(header: string | undefined): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false
  const [h, p, sig] = header.slice(7).split('.')
  if (h === undefined || p === undefined || sig === undefined) return false
  return createHmac('sha256', API_SECRET).update(`${h}.${p}`).digest('base64url') === sig
}
const fakeServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = ''
  req.on('data', (c: Buffer) => { raw += c.toString('utf8') })
  req.on('end', () => {
    const reply = (status: number, payload: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    if (!verifyAdmin(req.headers.authorization)) return reply(401, { code: 'unauthenticated', msg: 'bad' })
    const method = (req.url ?? '').split('/').pop() ?? ''
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>
    const room = String(body.room ?? body.name ?? '')
    fakeCalls.push(`${method}:${room}`)
    switch (method) {
      case 'CreateRoom': if (!fakeRooms.has(room)) fakeRooms.set(room, new Set()); return reply(200, { name: room, sid: 'RM_x', maxParticipants: body.maxParticipants })
      case 'DeleteRoom': return fakeRooms.delete(room) ? reply(200, {}) : reply(404, { code: 'not_found', msg: 'nf' })
      case 'ListRooms': return reply(200, { rooms: [...fakeRooms.keys()].map((name) => ({ name, sid: 'RM_x' })) })
      case 'UpdateParticipant':
      case 'RemoveParticipant': {
        const participants = fakeRooms.get(room)
        if (participants === undefined || !participants.has(String(body.identity))) return reply(404, { code: 'not_found', msg: 'nf' })
        if (method === 'RemoveParticipant') participants.delete(String(body.identity))
        return reply(200, method === 'UpdateParticipant' ? { identity: body.identity, permission: body.permission } : {})
      }
      default: return reply(404, { code: 'bad_route', msg: 'nf' })
    }
  })
})

// ─── Изолиран сървър ────────────────────────────────────────────────────────
type Isolated = { root: string; serverDir: string; junctions: string[] }
async function createIsolatedServerRoot(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'domino-voice-real-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  for (const folder of ['src', 'dist']) await cp(join(sourceServerRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const serverModules = join(serverDir, 'node_modules')
  const rootModules = join(root, 'node_modules')
  await symlink(join(sourceServerRoot, 'node_modules'), serverModules, linkType)
  await symlink(join(sourceServerRoot, '..', 'node_modules'), rootModules, linkType)
  return { root, serverDir, junctions: [serverModules, rootModules] }
}
async function cleanupIsolated(isolated: Isolated): Promise<void> {
  for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 4; attempt += 1) { try { await rm(isolated.root, { recursive: true, force: true }); return } catch { await sleep(250) } }
}
type RunningServer = { child: ReturnType<typeof spawn>; output: () => string }
function startServer(serverDir: string, port: number, fakePort: number): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET,
      LIVEKIT_API_URL: `http://127.0.0.1:${fakePort}`,
      LIVEKIT_WS_URL: `ws://127.0.0.1:${fakePort}`,
      LIVEKIT_API_KEY: API_KEY,
      LIVEKIT_API_SECRET: API_SECRET,
      VOICE_ROOM_NAMESPACE: NAMESPACE,
      VOICE_CHAT_ENABLED: '',
      DOMINO_TEST_ENABLED: '1',
      BELOT_GAME_WORKER_COUNT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c)); child.stderr.on('data', (c: string) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function stopServer(server: RunningServer | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  await new Promise<void>((r) => { const t = setTimeout(() => { server.child.kill('SIGKILL'); r() }, 10_000); server.child.once('exit', () => { clearTimeout(t); r() }) })
}
function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile)
  try { db.exec('PRAGMA busy_timeout = 5000;'); return fn(db) } finally { db.close() }
}
async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null; text: string }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  const setCookie = (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  return { status: res.status, body: parsed, setCookie, text }
}
type Client = { tag: string; profileId: string; cookie: string; ws: WebSocket; frames: any[] }
async function connect(port: number, tag: string): Promise<Client> {
  const email = `dv-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Dv${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  if (login.setCookie === null) throw new Error(`login ${tag}: ${login.status}`)
  const me = await httpJson(port, 'GET', '/api/auth/me', login.setCookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error(`profileId ${tag}`)
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: login.setCookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { tag, profileId, cookie: login.setCookie, ws, frames }
}
const send = (client: Client, message: Record<string, unknown>): void => client.ws.send(JSON.stringify(message))
async function ask(client: Client, message: Record<string, unknown>, types: string[]): Promise<any> {
  const from = client.frames.length
  send(client, message)
  await waitFor(`reply to ${String(message.type)}`, () => client.frames.slice(from).some((f) => types.includes(f.type)), 15_000)
  return client.frames.slice(from).find((f) => types.includes(f.type))
}
const voiceRows = (game?: string): number => withDb((db) => (game === undefined
  ? (db.prepare('SELECT COUNT(*) AS n FROM voice_tables').get() as { n: number })
  : (db.prepare('SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = ?').get(game) as { n: number })).n)
const DOMINO_CREATE = { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: true }

console.log('\ncheckTableVoiceRealStage5G\n')

let server: RunningServer | null = null
await new Promise<void>((r) => fakeServer.listen(0, '127.0.0.1', () => r()))
const fakePort = (fakeServer.address() as AddressInfo).port
const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
const clients: Client[] = []

try {
  const port = await findFreePort()
  server = startServer(isolated.serverDir, port, fakePort)
  try { await waitFor('server ready', () => server!.output().includes('server is running'), 120_000) } catch (error) { console.error(server.output().slice(-3000)); throw error }
  configureDirectRegistrationForTest(testDatabaseFile)

  const admin = await connect(port, 'admin')
  const staff = await connect(port, 'staff')
  const plain = await connect(port, 'plain')
  clients.push(admin, staff, plain)
  withDb((db) => {
    const role = (client: Client, value: string): void => { db.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run(value, client.profileId) }
    role(admin, 'admin'); role(staff, 'marketing')
    for (const client of [admin, staff, plain]) {
      const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(client.profileId)
      if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(client.profileId)
    }
    for (const client of [admin, staff]) db.prepare(`INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, '2031-01-01T00:00:00.000Z', CURRENT_TIMESTAMP)`).run(client.profileId)
  })
  // Сесията е заредена преди ролята: ново влизане, за да се види ролята (както в production при смяна на роля).
  for (const client of [admin, staff]) { client.ws.close(); await sleep(50) }
  clients.length = 0
  const adminSession = await reconnect(port, admin)
  const staffSession = await reconnect(port, staff)
  const plainSession = plain
  clients.push(adminSession, staffSession, plainSession)

  const mode = await httpJson(port, 'POST', '/api/admin/voice-chat/mode', adminSession.cookie, { mode: 'public', confirm: true })
  assert(mode.status === 200, `voice mode ${mode.status} ${mode.text.slice(0, 200)}`)

  await check('[R1] сървърът стартира с адаптера „domino“ в общата гласова услуга; общият boot приключва; няма грешки на комуникационния слой', () => {
    const output = server!.output()
    assert(/\[voice-chat\] boot reconcile/.test(output), 'the shared voice boot ran')
    assert(!/\[domino-communication\] failed|\[domino-lobby\] failed/.test(output), `no domino communication error: ${output.slice(-500)}`)
    assert(server!.child.exitCode === null, 'the server is still running')
  })

  await check('[R2] администратор и VIP със достъп: създаване на маса с глас → domino_paid_matches_unavailable; нито един ред за „domino“ и нито един LiveKit CreateRoom; невалиден voiceEnabled → типизиран отказ', async () => {
    const rowsBefore = voiceRows()
    const createCallsBefore = fakeCalls.filter((call) => call.startsWith('CreateRoom')).length
    for (const [name, client] of [['admin', adminSession], ['staff', staffSession]] as const) {
      for (const entryFee of [5000, 10_000]) {
        const reply = await ask(client, { ...DOMINO_CREATE, entryFee, requestId: 'v1' }, ['domino_room_updated', 'domino_error', 'cross_game_commitment_blocked'])
        assert(reply.type === 'domino_error' && reply.code === 'domino_paid_matches_unavailable' && reply.requestId === 'v1', `${name} entry ${entryFee}: ${JSON.stringify(reply)}`)
        assert(reply.voiceTableId === undefined && reply.voiceCode === undefined, `${name}: no voice details on the gate refusal`)
      }
    }
    assert(voiceRows('domino') === 0, 'no voice row for Domino')
    assert(voiceRows() === rowsBefore, 'no voice row at all')
    await sleep(300)
    assert(fakeCalls.filter((call) => call.startsWith('CreateRoom')).length === createCallsBefore, 'no LiveKit CreateRoom')
    const invalid = await ask(adminSession, { ...DOMINO_CREATE, voiceEnabled: 'yes', requestId: 'v2' }, ['domino_room_updated', 'domino_error'])
    assert(invalid.code === 'invalid_voice_enabled' && invalid.field === 'voiceEnabled', JSON.stringify(invalid))
    const list = await ask(adminSession, { type: 'request_domino_rooms_list' }, ['domino_rooms_list'])
    assert(Array.isArray(list.rooms) && list.rooms.length === 0 && list.ownRoomId === null, 'still no table')
  })

  await check('[R3] профил без роля: същият отказ domino_not_available за всяко съобщение с глас; нищо не се резервира', async () => {
    const rowsBefore = voiceRows()
    for (const message of [DOMINO_CREATE, { ...DOMINO_CREATE, voiceEnabled: false }, { type: 'join_domino_room', roomId: 'x' }, { type: 'request_domino_rooms_list' }]) {
      const reply = await ask(plain, { ...message, requestId: 'p1' }, ['domino_room_updated', 'domino_error', 'domino_rooms_list'])
      assert(reply.type === 'domino_error' && reply.code === 'domino_not_available', JSON.stringify(reply))
    }
    assert(voiceRows() === rowsBefore, 'nothing reserved')
  })

  await check('[R4] гласът на другите игри е непроменен: Белот с глас работи; разбивката по игра няма „domino“; смяната на „VIP ограничения за общуване“ стига до връзка с достъп до Домино', async () => {
    const created = await ask(staffSession, { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: true }, ['private_room_updated', 'error'])
    assert(created.type === 'private_room_updated' && typeof created.room.voiceTableId === 'string', `Belot voice room: ${JSON.stringify(created).slice(0, 300)}`)
    assert(withDb((db) => (db.prepare('SELECT game_id AS g FROM voice_tables WHERE voice_table_id = ?').get(created.room.voiceTableId) as { g: string }).g) === 'belot', 'game_id belot')
    const snapshot = await httpJson(port, 'GET', '/api/admin/voice-chat', adminSession.cookie)
    assert(snapshot.status === 200, `admin snapshot ${snapshot.status}`)
    const byGame = snapshot.body?.activeVoiceTablesByGame as Record<string, number> | undefined
    assert(byGame !== undefined && byGame.belot === 1 && byGame.domino === undefined, JSON.stringify(byGame))
    // Политиката: връзка с достъп до Домино (персоналът) получава известието като всяка друга.
    const from = staffSession.frames.length
    const open = await httpJson(port, 'PATCH', '/api/admin/settings', adminSession.cookie, { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null })
    assert(open.status === 200, `PATCH ${open.status} ${open.text.slice(0, 200)}`)
    await waitFor('policy notice', () => staffSession.frames.slice(from).some((f) => f.type === 'vip_communication_policy_updated' && f.open === true), 15_000)
    const restore = await httpJson(port, 'PATCH', '/api/admin/settings', adminSession.cookie, { vipCommunicationRestrictionsEnabled: true })
    assert(restore.status === 200, 'restore')
    await waitFor('restore notice', () => staffSession.frames.slice(from).some((f) => f.type === 'vip_communication_policy_updated' && f.open === false), 15_000)
    assert(server!.child.exitCode === null && !/\[domino-communication\] failed/.test(server!.output()), 'the server is healthy')
  })

  await check('[R5] нищо не е публично: опцията за гласова маса и административният изглед не споменават Домино', async () => {
    const option = await httpJson(port, 'GET', '/api/voice/create-option', plain.cookie)
    assert(option.status === 200 && !/domino/i.test(option.text), `create-option: ${option.text.slice(0, 200)}`)
    const rooms = await httpJson(port, 'GET', '/api/rooms', null)
    assert(!/domino/i.test(rooms.text), '/api/rooms')
    const me = await httpJson(port, 'GET', '/api/auth/me', plain.cookie)
    // Етап 7А: само затвореният UI сигнал dominoTestAccess (за профил без роля — false); нищо друго за Домино.
    // Етап 9Б: допустими са и двата брояча на профила в общата статистика по игри (точно две числа, без други данни).
    assert(!/domino/i.test(me.text.replace('"dominoTestAccess":false', '').replace(/"domino":\{"completedGamesCount":\d+,"wonGamesCount":\d+\}/g, '')), '/api/auth/me')
    assert(me.text.includes('"dominoTestAccess":false'), 'a profile without a role gets the closed-access signal false')
    const snapshot = await httpJson(port, 'GET', '/api/admin/voice-chat', adminSession.cookie)
    assert(!/domino/i.test(snapshot.text), 'the admin voice view has no Domino rows (there are no Domino voice tables)')
  })
} catch (error) {
  failed += 1
  console.error('  FAIL  setup:', error instanceof Error ? error.message : String(error))
  if (server) console.error(server.output().slice(-2500))
} finally {
  for (const client of clients) { try { client.ws.close() } catch { /* затворен */ } }
  await stopServer(server)
  await new Promise<void>((r) => fakeServer.close(() => r()))
  await cleanupIsolated(isolated)
}

/** Нова сесия след смяна на ролята (сървърът чете ролята при вход). */
async function reconnect(port: number, client: Client): Promise<Client> {
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: client.cookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { ...client, ws, frames }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

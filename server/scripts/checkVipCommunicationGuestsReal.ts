/**
 * checkVipCommunicationGuestsReal.ts — „VIP ограничения за общуване“ ИЗКЛЮЧЕНИ: гостите и временните профили НЕ получават
 * достъп за писане и говорене. РЕАЛЕН сървърен процес (изолирано копие, реална SQLite, реални HTTP/WS) + fake LiveKit
 * (като checkVoiceChatWebSocketIntegration). Допълва checkVipCommunicationRestrictionsReal (там — регистрираните).
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/checkVipCommunicationGuestsReal.ts   (от server/)
 *
 * Два вида „гост“ в кода:
 *   * анонимен гост — връзка без профил (profileId === null), вкл. в пробна игра (join_guest_trial);
 *   * временен профил (profiles.is_temporary = 1) със сесия — проверката isTemporaryProfile.
 *
 * [G1] контрола: регистриран non-VIP на гласова маса при отворено общуване говори (presence + токен с publish)
 * [G2] временен профил на СЪЩАТА маса: слуша, но НЕ говори (canSpeak=false, токен без publish); /api/vip/status -> closed
 * [G3] временен профил: публикация, отговор и нова тема -> guest_not_allowed (дори при отворено общуване)
 * [G4] анонимен гост: публикация, отговор, нова тема -> not_authenticated; presence -> not_authenticated; токен 401; статус 401
 * [G5] анонимен гост в пробна игра: същото (профилът остава null)
 *
 * Създаване на гласова маса (Белот, „Свара“, „Не се сърди човече“) от обикновен профил:
 * [V0] ВКЛ. (по подразбиране): опцията е заключена (vip_required) за обикновен профил, отключена за VIP; създаване с глас -> отказ
 * [V1] ИЗКЛ.: опцията е като за VIP (видима, отключена, без причина); временен профил и анонимен — не; HTTP 401 без сесия
 * [V2] ИЗКЛ.: Белот — обикновен профил създава маса с глас; говори, но трайно право/VIP няма
 * [V3] ИЗКЛ.: „Свара“ — обикновен профил създава маса с глас
 * [V4] ИЗКЛ.: „Човече“ — обикновен профил създава стая с глас
 * [V5] ИЗКЛ.: временен профил и анонимен гост не могат да създават гласова маса
 * [V6] ИЗКЛ.: лимитът на гласовите маси (LiveKit слотове) важи — отказ voice_chat_capacity_reached
 * [V7] възстановяване: WS известие; опцията се заключва; нови маси се отказват и в трите игри; създадените продължават;
 *      създателят слуша (без право за говорене), без VIP и без трайно право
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

const API_KEY = `APIgst${randomUUID().slice(0, 8)}`
const API_SECRET = randomUUID() + randomUUID()
const NAMESPACE = 'gstit'
const PASSWORD = 'GuestVoiceCheck1!'
const sourceServerRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let testDatabaseFile = ''

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolveFree(port))
    })
  })
}
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(50)
  }
  throw new Error(`timeout: ${label}`)
}

// ─── Fake LiveKit ───────────────────────────────────────────────────────────────────────────────────────────────────
const fakeRooms = new Map<string, Set<string>>()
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
    const reply = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (!verifyAdmin(req.headers.authorization)) return reply(401, { code: 'unauthenticated', msg: 'bad' })
    const method = (req.url ?? '').split('/').pop() ?? ''
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>
    const room = String(body.room ?? body.name ?? '')
    switch (method) {
      case 'CreateRoom':
        if (!fakeRooms.has(room)) fakeRooms.set(room, new Set())
        return reply(200, { name: room, sid: 'RM_x', maxParticipants: body.maxParticipants })
      case 'DeleteRoom':
        return fakeRooms.delete(room) ? reply(200, {}) : reply(404, { code: 'not_found', msg: 'nf' })
      case 'ListRooms':
        return reply(200, { rooms: [...fakeRooms.keys()].map((name) => ({ name, sid: 'RM_x' })) })
      case 'UpdateParticipant':
      case 'RemoveParticipant': {
        const participants = fakeRooms.get(room)
        if (participants === undefined || !participants.has(String(body.identity))) return reply(404, { code: 'not_found', msg: 'nf' })
        if (method === 'RemoveParticipant') participants.delete(String(body.identity))
        return reply(200, method === 'UpdateParticipant' ? { identity: body.identity, permission: body.permission } : {})
      }
      default:
        return reply(404, { code: 'bad_route', msg: 'nf' })
    }
  })
})

// ─── Изолиран сървър ────────────────────────────────────────────────────────────────────────────────────────────────
type Isolated = { root: string; serverDir: string; junctions: string[] }
async function createIsolatedServerRoot(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'belot-vip-guests-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(sourceServerRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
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
  // Първо САМО връзките (rmdir на junction маха връзката, не целта), после копието.
  for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try { await rm(isolated.root, { recursive: true, force: true }); return } catch { await sleep(250) }
  }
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
      // „Свара“ (както в production): функцията и платените маси са включени — иначе create_svara_table връща feature_disabled.
      SVARA_TEST_ENABLED: '1',
      SVARA_PAID_MATCHES_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c))
  child.stderr.on('data', (c: string) => chunks.push(c))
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
function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile)
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    return fn(db)
  } finally {
    db.close()
  }
}
async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let parsed: any = null
  try { parsed = await res.json() } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  const setCookie = (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  return { status: res.status, body: parsed, setCookie }
}

type Client = { tag: string; profileId: string; cookie: string | null; ws: WebSocket; frames: any[]; instance: string }
async function openWs(port: number, cookie: string | null): Promise<{ ws: WebSocket; frames: any[] }> {
  const ws = new WebSocket(`ws://localhost:${port}/ws`, cookie === null ? undefined : { headers: { Cookie: cookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { ws, frames }
}
async function connect(port: number, tag: string): Promise<Client> {
  const email = `gst-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Gst${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  if (login.setCookie === null) throw new Error(`login ${tag}: ${login.status}`)
  const me = await httpJson(port, 'GET', '/api/auth/me', login.setCookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error(`profileId ${tag}`)
  const { ws, frames } = await openWs(port, login.setCookie)
  return { tag, profileId, cookie: login.setCookie, ws, frames, instance: `inst_${tag}_${randomUUID().replace(/-/g, '')}`.slice(0, 48) }
}
const send = (client: Client, message: Record<string, unknown>): void => client.ws.send(JSON.stringify(message))
async function frameAfter(client: Client, from: number, predicate: (frame: any) => boolean, label: string, timeoutMs = 10_000): Promise<any> {
  await waitFor(label, () => client.frames.slice(from).some(predicate), timeoutMs)
  return client.frames.slice(from).find(predicate)
}
async function presence(client: Client, voiceTableId: string): Promise<any> {
  const from = client.frames.length
  send(client, { type: 'voice_presence', voiceTableId, clientInstanceId: client.instance, onTableScreen: true })
  return frameAfter(client, from, (f) => f.type === 'voice_presence_result' && f.voiceTableId === voiceTableId, `presence ${client.tag}`)
}
function decodeVideo(token: string): Record<string, unknown> {
  const payload = JSON.parse(Buffer.from(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
  return payload.video as Record<string, unknown>
}
async function voiceTokenReady(port: number, client: Client, voiceTableId: string): Promise<{ status: number; body: any }> {
  let last = { status: 0, body: null as any }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    last = await httpJson(port, 'POST', '/api/voice/token', client.cookie, { voiceTableId, clientInstanceId: client.instance })
    if (last.status !== 503) return last
    await sleep(150)
  }
  return last
}

/** Опит за писане през WS; връща кода на отказа (или 'ok'). */
async function tryWrite(client: Client, kind: 'message' | 'reply' | 'topic'): Promise<string> {
  const requestId = `${kind}-${randomUUID().slice(0, 8)}`
  const from = client.frames.length
  if (kind === 'message') send(client, { type: 'send_topic_message', topicId: 'topic-lafche', body: `гост ${requestId}`, requestId })
  else if (kind === 'reply') send(client, { type: 'send_topic_reply', topicId: 'topic-general', parentMessageId: 'no-such-root', body: `гост ${requestId}`, requestId })
  else send(client, { type: 'create_topic', title: `Тема на гост ${requestId}`, requestId })
  const frame = await frameAfter(
    client,
    from,
    (f) => f.requestId === requestId && ['topic_message', 'topic_message_error', 'topic_reply', 'topic_reply_error', 'topic_created', 'topic_create_error'].includes(f.type),
    `${client.tag} ${kind}`,
  )
  return frame.type.endsWith('_error') ? String(frame.code) : 'ok'
}

async function fundWallet(client: Client): Promise<void> {
  withDb((db) => {
    const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(client.profileId)
    if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(client.profileId)
  })
}
/** voiceTableId от кадрите след индекс `from` (private_room_updated / svara_table_updated / ludo_room_updated…). */
function voiceTableIdIn(client: Client, from: number): string | null {
  for (const frame of client.frames.slice(from)) {
    const match = JSON.stringify(frame).match(/"voiceTableId":"([0-9a-f-]{36})"/)
    if (match) return match[1]!
  }
  return null
}
type CreateOutcome = { voiceTableId: string | null; errors: any[] }
async function createWithVoice(client: Client, game: 'belot' | 'svara' | 'ludo'): Promise<CreateOutcome> {
  const from = client.frames.length
  if (game === 'belot') send(client, { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: true })
  else if (game === 'svara') send(client, { type: 'create_svara_table', requestId: `sv-${randomUUID().slice(0, 8)}`, capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual', voiceEnabled: true })
  else send(client, { type: 'create_ludo_room', stake: 5000, playerCount: 2, manualStart: true, voiceEnabled: true })
  const isError = (f: any): boolean => /error/.test(String(f.type)) || typeof f.code === 'string'
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const id = voiceTableIdIn(client, from)
    if (id !== null) return { voiceTableId: id, errors: [] }
    const errors = client.frames.slice(from).filter(isError)
    if (errors.length > 0) { await sleep(300); return { voiceTableId: voiceTableIdIn(client, from), errors } }
    await sleep(50)
  }
  return { voiceTableId: voiceTableIdIn(client, from), errors: client.frames.slice(from).filter(isError) }
}
const createOption = (port: number, client: Client | null) => httpJson(port, 'GET', '/api/voice/create-option', client?.cookie ?? null)
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

console.log('\ncheckVipCommunicationGuestsReal\n')

let server: RunningServer | null = null
await new Promise<void>((r) => fakeServer.listen(0, '127.0.0.1', () => r()))
const fakePort = (fakeServer.address() as AddressInfo).port
const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
const clients: Client[] = []
const anonymous: Array<{ ws: WebSocket; frames: any[] }> = []

try {
  const port = await findFreePort()
  server = startServer(isolated.serverDir, port, fakePort)
  try {
    await waitFor('server ready', () => server!.output().includes('server is running'), 90_000)
  } catch (error) {
    console.error(server.output().slice(-3000))
    throw error
  }
  configureDirectRegistrationForTest(testDatabaseFile)

  const admin = await connect(port, 'owner')
  const host = await connect(port, 'host')
  const plain = await connect(port, 'plain')
  const temp = await connect(port, 'temp')
  clients.push(admin, host, plain, temp)
  withDb((db) => {
    db.prepare(`UPDATE accounts SET role = 'admin' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)`).run(admin.profileId)
    for (const client of [host, plain, temp]) {
      const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(client.profileId)
      if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(client.profileId)
    }
    db.prepare(`INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, '2031-01-01T00:00:00.000Z', CURRENT_TIMESTAMP)`).run(host.profileId)
  })

  // Гласов режим „public“, гласова маса на VIP домакина, двама non-VIP сядат; после — общуването се ОТВАРЯ.
  const mode = await httpJson(port, 'POST', '/api/admin/voice-chat/mode', admin.cookie, { mode: 'public', confirm: true })
  assert(mode.status === 200, `voice mode ${mode.status}`)
  const hostFrom = host.frames.length
  send(host, { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: true })
  const created = await frameAfter(host, hostFrom, (f) => f.type === 'private_room_updated', 'create room')
  const voiceTableId: string = created.room.voiceTableId
  const privateRoomId: string = created.room.id
  assert(typeof voiceTableId === 'string' && voiceTableId.length > 0, 'има voiceTableId')
  for (const [client, slotIndex] of [[plain, 0], [temp, 1]] as Array<[Client, number]>) {
    const from = client.frames.length
    send(client, { type: 'join_private_room', privateRoomId, team: 'B', slotIndex })
    await frameAfter(client, from, (f) => f.type === 'private_room_updated' && f.room.id === privateRoomId, `join ${client.tag}`)
  }
  assert((await httpJson(port, 'PATCH', '/api/admin/settings', admin.cookie, { svaraPublicAccessEnabled: true })).status === 200, '„Свара“ е достъпна за всички (за теста)')

  await check('[V0] ВКЛ. (по подразбиране): опцията „Гласов чат“ е заключена за обикновен профил и отключена за VIP; създаване с глас -> отказ', async () => {
    const plainOption = await createOption(port, plain)
    assert(plainOption.status === 200 && sameJson({ v: plainOption.body.visible, c: plainOption.body.canCreate, r: plainOption.body.reason }, { v: true, c: false, r: 'vip_required' }), JSON.stringify(plainOption.body))
    const vipOption = await createOption(port, host)
    assert(vipOption.body.visible === true && vipOption.body.canCreate === true && vipOption.body.reason === null, JSON.stringify(vipOption.body))
    const user = await connect(port, 'v0')
    clients.push(user)
    await fundWallet(user)
    const outcome = await createWithVoice(user, 'belot')
    assert(outcome.voiceTableId === null && outcome.errors.some((e) => e.code === 'voice_chat_vip_required'), JSON.stringify({ id: outcome.voiceTableId, errors: outcome.errors }))
  })

  const open = await httpJson(port, 'PATCH', '/api/admin/settings', admin.cookie, { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null })
  assert(open.status === 200 && open.body.settings.vipCommunicationRestrictionsEnabled === false, `PATCH ${open.status} ${JSON.stringify(open.body)}`)

  await check('[G1] контрола: регистриран non-VIP при отворено общуване говори на гласовата маса (presence + токен с publish)', async () => {
    const ack = await presence(plain, voiceTableId)
    assert(ack.ok === true && ack.speak.canSpeak === true, JSON.stringify(ack))
    const result = await voiceTokenReady(port, plain, voiceTableId)
    assert(result.status === 200, `token ${result.status}`)
    assert(decodeVideo(result.body.token).canPublish === true, 'токен с publish')
    const status = await httpJson(port, 'GET', '/api/vip/status', plain.cookie)
    assert(status.body.communicationOpen === true && status.body.status.isActive === false, JSON.stringify(status.body))
  })

  await check('[G2] временен профил (is_temporary=1) на СЪЩАТА маса: слуша, но НЕ говори; токен без publish; статусът е „затворено“', async () => {
    withDb((db) => { db.prepare('UPDATE profiles SET is_temporary = 1 WHERE profile_id = ?').run(temp.profileId) })
    const ack = await presence(temp, voiceTableId)
    assert(ack.ok === true && ack.speak.canSpeak === false && ack.speak.blockedReason === 'vip_required', JSON.stringify(ack))
    const result = await voiceTokenReady(port, temp, voiceTableId)
    assert(result.status === 200, `token ${result.status} ${JSON.stringify(result.body?.code)}`)
    const video = decodeVideo(result.body.token)
    assert(video.canPublish === false && video.canSubscribe === true, `grants ${JSON.stringify(video)}`)
    const upgrade = await httpJson(port, 'POST', '/api/voice/speak-access', temp.cookie, { voiceTableId, clientInstanceId: temp.instance })
    assert(!(upgrade.body?.canSpeak === true), `speak-access не бива да разрешава: ${upgrade.status} ${JSON.stringify(upgrade.body)}`)
    const status = await httpJson(port, 'GET', '/api/vip/status', temp.cookie)
    assert(status.body.communicationOpen === false && status.body.status.isActive === false, JSON.stringify(status.body))
  })

  await check('[G3] временен профил: публикация, отговор и нова тема -> guest_not_allowed (общуването е отворено)', async () => {
    assert((await tryWrite(temp, 'message')) === 'guest_not_allowed', 'публикация')
    assert((await tryWrite(temp, 'reply')) === 'guest_not_allowed', 'отговор')
    assert((await tryWrite(temp, 'topic')) === 'guest_not_allowed', 'нова тема')
  })

  await check('[G4] анонимен гост: писане -> not_authenticated; presence -> not_authenticated; токен 401; /api/vip/status 401', async () => {
    const anon = await openWs(port, null)
    anonymous.push(anon)
    const guest: Client = { tag: 'anon', profileId: '', cookie: null, ws: anon.ws, frames: anon.frames, instance: `inst_anon_${randomUUID().replace(/-/g, '')}`.slice(0, 48) }
    assert((await tryWrite(guest, 'message')) === 'not_authenticated', 'публикация')
    assert((await tryWrite(guest, 'reply')) === 'not_authenticated', 'отговор')
    assert((await tryWrite(guest, 'topic')) === 'not_authenticated', 'нова тема')
    const from = guest.frames.length
    send(guest, { type: 'voice_presence', voiceTableId, clientInstanceId: guest.instance, onTableScreen: true })
    const ack = await frameAfter(guest, from, (f) => f.type === 'voice_presence_result', 'presence anon')
    assert(ack.ok === false && ack.code === 'not_authenticated', JSON.stringify(ack))
    const token = await httpJson(port, 'POST', '/api/voice/token', null, { voiceTableId, clientInstanceId: guest.instance })
    assert(token.status === 401 && token.body?.token === undefined, `token ${token.status}`)
    const status = await httpJson(port, 'GET', '/api/vip/status', null)
    assert(status.status === 401, `status ${status.status}`)
  })

  await check('[G5] анонимен гост в пробна игра (join_guest_trial): профилът остава null — писане и глас отказани', async () => {
    // Истинска гостова сесия: бисквитката belot_guest_id се издава от /api/guest/trial-status (както в браузъра).
    const trialStatus = await httpJson(port, 'GET', '/api/guest/trial-status', null)
    assert(trialStatus.status === 200 && trialStatus.setCookie !== null && trialStatus.setCookie.startsWith('belot_guest_id='), `trial-status ${trialStatus.status}`)
    const anon = await openWs(port, trialStatus.setCookie)
    anonymous.push(anon)
    const guest: Client = { tag: 'trial', profileId: '', cookie: null, ws: anon.ws, frames: anon.frames, instance: `inst_trial_${randomUUID().replace(/-/g, '')}`.slice(0, 48) }
    const from = guest.frames.length
    send(guest, { type: 'join_guest_trial', stake: 5000 })
    await frameAfter(guest, from, (f) => f.type === 'match_found' || f.type === 'guest_trial_error', 'пробна игра', 15_000)
    assert(guest.frames.slice(from).some((f) => f.type === 'match_found'), `пробната игра не стартира: ${JSON.stringify(guest.frames.slice(from).map((f) => f.type))}`)
    assert((await tryWrite(guest, 'message')) === 'not_authenticated', 'публикация в игра')
    assert((await tryWrite(guest, 'topic')) === 'not_authenticated', 'нова тема в игра')
    const voiceFrom = guest.frames.length
    send(guest, { type: 'voice_presence', voiceTableId, clientInstanceId: guest.instance, onTableScreen: true })
    const ack = await frameAfter(guest, voiceFrom, (f) => f.type === 'voice_presence_result', 'presence trial')
    assert(ack.ok === false && ack.code === 'not_authenticated', JSON.stringify(ack))
  })

  // ═══ Създаване на гласова маса при ИЗКЛЮЧЕНИ ограничения ═══════════════════════════════════════════════════════════
  const creators: Record<'belot' | 'svara' | 'ludo', { client: Client; voiceTableId: string } | null> = { belot: null, svara: null, ludo: null }

  await check('[V1] ИЗКЛ.: опцията е като за VIP (видима, отключена, без причина); временен профил и анонимен — не; без сесия 401', async () => {
    const vipOption = await createOption(port, host)
    const plainOption = await createOption(port, plain)
    assert(plainOption.status === 200 && sameJson(plainOption.body, vipOption.body), `обикновен: ${JSON.stringify(plainOption.body)} / VIP: ${JSON.stringify(vipOption.body)}`)
    assert(plainOption.body.visible === true && plainOption.body.canCreate === true && plainOption.body.reason === null, 'отключена, без причина (няма текст „VIP привилегия“)')
    const tempOption = await createOption(port, temp)
    assert(tempOption.body.visible === true && tempOption.body.canCreate === false && tempOption.body.reason === 'vip_required', `временен профил: ${JSON.stringify(tempOption.body)}`)
    const anonymousOption = await createOption(port, null)
    assert(anonymousOption.status === 401, `без сесия: ${anonymousOption.status}`)
  })

  await check('[V2] ИЗКЛ.: Белот — обикновен профил създава маса с глас; говори, но няма VIP и трайно право', async () => {
    const creator = await connect(port, 'v2belot')
    clients.push(creator)
    await fundWallet(creator)
    const outcome = await createWithVoice(creator, 'belot')
    assert(outcome.voiceTableId !== null, `няма гласова маса: ${JSON.stringify(outcome.errors)}`)
    creators.belot = { client: creator, voiceTableId: outcome.voiceTableId! }
    const ack = await presence(creator, outcome.voiceTableId!)
    assert(ack.ok === true && ack.speak.canSpeak === true, JSON.stringify(ack))
    const token = await voiceTokenReady(port, creator, outcome.voiceTableId!)
    assert(token.status === 200 && decodeVideo(token.body.token).canPublish === true, 'говори, докато е отворено')
    const vipRows = withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(creator.profileId) as { c: number }).c)
    assert(vipRows === 0, 'без VIP статус')
    const entitled = withDb((db) => db.prepare('SELECT speaking_entitled_at AS at FROM voice_table_memberships WHERE voice_table_id = ? AND profile_id = ?').get(outcome.voiceTableId!, creator.profileId) as { at: string | null } | undefined)
    assert(entitled !== undefined && entitled.at === null, 'без трайно право за говорене')
  })

  await check('[V3] ИЗКЛ.: „Свара“ — обикновен профил създава маса с глас', async () => {
    const creator = await connect(port, 'v3svara')
    clients.push(creator)
    await fundWallet(creator)
    const outcome = await createWithVoice(creator, 'svara')
    assert(outcome.voiceTableId !== null, `няма гласова маса: ${JSON.stringify(outcome.errors).slice(0, 400)}`)
    creators.svara = { client: creator, voiceTableId: outcome.voiceTableId! }
    assert(withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(creator.profileId) as { c: number }).c) === 0, 'без VIP статус')
  })

  await check('[V4] ИЗКЛ.: „Не се сърди човече“ — обикновен профил създава стая с глас', async () => {
    const creator = await connect(port, 'v4ludo')
    clients.push(creator)
    await fundWallet(creator)
    const outcome = await createWithVoice(creator, 'ludo')
    assert(outcome.voiceTableId !== null, `няма гласова маса: ${JSON.stringify(outcome.errors).slice(0, 400)}`)
    creators.ludo = { client: creator, voiceTableId: outcome.voiceTableId! }
    assert(withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(creator.profileId) as { c: number }).c) === 0, 'без VIP статус')
  })

  await check('[V5] ИЗКЛ.: временен профил и анонимен гост не могат да създават гласова маса', async () => {
    const tempCreator = await connect(port, 'v5temp')
    clients.push(tempCreator)
    await fundWallet(tempCreator)
    withDb((db) => { db.prepare('UPDATE profiles SET is_temporary = 1 WHERE profile_id = ?').run(tempCreator.profileId) })
    const outcome = await createWithVoice(tempCreator, 'belot')
    assert(outcome.voiceTableId === null && outcome.errors.some((e) => e.code === 'voice_chat_vip_required'), `временен профил: ${JSON.stringify(outcome.errors).slice(0, 300)}`)
    const anon = await openWs(port, null)
    anonymous.push(anon)
    const guest: Client = { tag: 'v5anon', profileId: '', cookie: null, ws: anon.ws, frames: anon.frames, instance: 'inst_v5anon' }
    const anonymousOutcome = await createWithVoice(guest, 'belot')
    assert(anonymousOutcome.voiceTableId === null, 'анонимен гост без маса')
  })

  await check('[V6] ИЗКЛ.: лимитът на гласовите маси (LiveKit слотове) важи и за обикновените профили', async () => {
    const active = withDb((db) => (db.prepare("SELECT COUNT(*) AS c FROM voice_tables WHERE status = 'active'").get() as { c: number }).c)
    const limit = await httpJson(port, 'POST', '/api/admin/voice-chat/limit', admin.cookie, { maxTables: active })
    assert(limit.status === 200, `лимит ${active}: ${limit.status} ${JSON.stringify(limit.body)}`)
    const capped = await connect(port, 'v6cap')
    clients.push(capped)
    await fundWallet(capped)
    const outcome = await createWithVoice(capped, 'belot')
    assert(outcome.voiceTableId === null && outcome.errors.some((e) => e.code === 'voice_chat_capacity_reached'), `очаквах capacity_reached: ${JSON.stringify(outcome.errors).slice(0, 300)}`)
    assert((await httpJson(port, 'POST', '/api/admin/voice-chat/limit', admin.cookie, { maxTables: 50 })).status === 200, 'лимитът е върнат')
  })

  await check('[V7] ВКЛ. отново: известие; опцията се заключва; нови маси се отказват в трите игри; създадените продължават; създателят слуша, без VIP и трайно право', async () => {
    const watcher = creators.belot!.client
    const from = watcher.frames.length
    const restore = await httpJson(port, 'PATCH', '/api/admin/settings', admin.cookie, { vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null })
    assert(restore.status === 200 && restore.body.settings.vipCommunicationRestrictionsEnabled === true, `PATCH ${restore.status}`)
    await frameAfter(watcher, from, (f) => f.type === 'vip_communication_policy_updated' && f.open === false, 'известие за възстановяването')
    const plainOption = await createOption(port, plain)
    assert(plainOption.body.visible === true && plainOption.body.canCreate === false && plainOption.body.reason === 'vip_required', `заключена: ${JSON.stringify(plainOption.body)}`)
    assert((await createOption(port, host)).body.canCreate === true, 'VIP остава с право')
    // Нови маси от профили без VIP — отказ във всички игри.
    for (const game of ['belot', 'svara', 'ludo'] as const) {
      const user = await connect(port, `v7${game}`)
      clients.push(user)
      await fundWallet(user)
      const outcome = await createWithVoice(user, game)
      assert(outcome.voiceTableId === null, `${game}: гласова маса не бива да се създава`)
      if (game === 'belot') assert(outcome.errors.some((e) => e.code === 'voice_chat_vip_required'), `belot: ${JSON.stringify(outcome.errors).slice(0, 300)}`)
      else assert(outcome.errors.length > 0, `${game}: очаквах изричен отказ от сървъра`)
    }
    // Вече създадените маси продължават.
    for (const game of ['belot', 'svara', 'ludo'] as const) {
      const created = creators[game]!
      const row = withDb((db) => db.prepare('SELECT status FROM voice_tables WHERE voice_table_id = ?').get(created.voiceTableId) as { status: string } | undefined)
      assert(row?.status === 'active', `${game}: масата не е прекратена`)
      assert(withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(created.client.profileId) as { c: number }).c) === 0, `${game}: без VIP статус`)
    }
    // Създателят в Белот: остава на масата, слуша, без право за говорене; без трайно право.
    const creator = creators.belot!
    const ack = await presence(creator.client, creator.voiceTableId)
    assert(ack.ok === true && ack.speak.canSpeak === false && ack.speak.blockedReason === 'vip_required', JSON.stringify(ack))
    const token = await voiceTokenReady(port, creator.client, creator.voiceTableId)
    assert(token.status === 200 && decodeVideo(token.body.token).canPublish === false && decodeVideo(token.body.token).canSubscribe === true, 'слуша без publish')
    const entitled = withDb((db) => db.prepare('SELECT speaking_entitled_at AS at FROM voice_table_memberships WHERE voice_table_id = ? AND profile_id = ?').get(creator.voiceTableId, creator.client.profileId) as { at: string | null } | undefined)
    assert(entitled !== undefined && entitled.at === null, 'без трайно право за говорене и след възстановяването')
  })
} catch (error) {
  failed += 1
  console.error('  Неочаквана грешка в теста:', error)
  if (server) console.error('  --- край на изхода на сървъра ---\n' + server.output().slice(-2500))
} finally {
  for (const client of clients) { try { client.ws.terminate() } catch { /* вече затворен */ } }
  for (const anon of anonymous) { try { anon.ws.terminate() } catch { /* вече затворен */ } }
  await stopServer(server)
  await new Promise<void>((r) => fakeServer.close(() => r()))
  await cleanupIsolated(isolated)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

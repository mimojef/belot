/**
 * checkTableLobbyRealStage5V — Етап 5В на Домино: PRODUCTION свързването върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база, реални HTTP регистрации и WebSocket клиенти).
 * Шевът за платени мачове НЕ се подава никъде (както в production) — доказва се, че преградата остава затворена и Домино не се появява публично.
 *
 * Сървър 1 (DOMINO_TEST_ENABLED=1):
 *  [A1] потребител без роля: всяко съобщение на лобито → един и същ отказ domino_not_available; нищо не се създава
 *  [A2] администратор: списъкът работи (празен); създаване → domino_paid_matches_unavailable (преградата е затворена); типизирани откази за невалидни заявки и форма
 *  [A3] общите услуги за gameId 'domino' без маса: чат → not_member, покана → not_seated, състояние на поканите → празно
 *  [A4] нищо не е публично: GET /api/rooms, GET /api/auth/me и първите кадри на връзката не споменават Домино; другите получатели не получават известие; никакъв списък без заявка
 *  [A5] другите игри не са засегнати (списъци на Човече и частни маси на Белот); затварянето на връзки не руши сървъра
 * Сървър 2 (флагът изключен):
 *  [B1] и администраторът получава ТОЧНО същия отказ като потребител без роля (флагът е първи; не се разкрива причината)
 *
 * Пускане: npm run check:domino-lobby-real-stage5v (от папка server; ~2 мин — две студени стартирания на реалния сървър).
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
console.log('\nDomino lobby — real server (production wiring, gate closed)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-domino-lobby-real-'))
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
async function start(env: Record<string, string>) {
  exitCode = 'running'
  out = ''
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-lobby-real-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
  })
  child.stdout!.on('data', (c) => { out += c.toString() })
  child.stderr!.on('data', (c) => { out += c.toString() })
  child.once('exit', (code) => { exitCode = code })
  for (let attempt = 0; attempt < 1200; attempt++) {
    if (exitCode !== 'running') throw new Error(`server exited: ${out.slice(-3000)}`)
    try { const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return } catch { /* още не слуша */ }
    await sleep(100)
  }
  throw new Error(`startup timeout: ${out.slice(-3000)}`)
}
async function kill() {
  if (!child || exitCode !== 'running') return
  const c = child; const exited = new Promise<void>((done) => c.once('exit', () => done()))
  c.kill('SIGKILL'); await exited
}
type Client = { profileId: string; ws: WebSocket; frames: any[]; closed: boolean }
type User = { cookie: string; profileId: string; email: string }
async function connect(u: User): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const c: Client = { profileId: u.profileId, ws, frames: [], closed: false }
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
/** Праща съобщение и връща първия отговор от посочените типове. */
async function ask(c: Client, message: unknown, types: string[]): Promise<any> {
  const from = c.frames.length
  send(c, message)
  return until(`reply to ${(message as { type: string }).type}`, () => c.frames.slice(from).find((f) => types.includes(f.type)))
}
async function register(role: string): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `dom-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `DM${randomUUID().slice(0, 8)}`, password: 'DominoLobby1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
const DENIAL = { type: 'domino_error', code: 'domino_not_available', message: 'Домино не е достъпно за този профил.' }
const CREATE = { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15 }
const DOMINO_MESSAGES = (roomId = 'room-1'): unknown[] => [
  { type: 'request_domino_rooms_list' }, CREATE, { type: 'join_domino_room', roomId }, { type: 'leave_domino_room', roomId }, { type: 'start_domino_room', roomId },
  { type: 'remove_domino_room_player', roomId, targetProfileId: 'someone' },
]
const stripRequest = (frame: any) => ({ type: frame.type, code: frame.code, message: frame.message })

try {
  // ═══ Сървър 1: флагът е включен ═══
  await start({ DOMINO_TEST_ENABLED: '1' })
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const pid = child!.pid
  const plainUser = await register('user')
  const adminUser = await register('admin')
  const staffUser = await register('marketing')
  const plain = await connect(plainUser)
  const admin = await connect(adminUser)
  const staff = await connect(staffUser)
  let plainDenials: unknown[] = []

  await check('[A1] профил без роля: всяко съобщение на лобито → един и същ отказ domino_not_available; нищо не се създава', async () => {
    for (const message of DOMINO_MESSAGES()) {
      const reply = await ask(plain, { ...(message as object), requestId: 'r1' }, ['domino_error', 'domino_rooms_list', 'domino_room_updated', 'domino_room_left'])
      assert.deepEqual(stripRequest(reply), DENIAL, `denied: ${(message as { type: string }).type}`)
      assert.equal(reply.requestId, 'r1')
      plainDenials.push(stripRequest(reply))
    }
    const stray = plain.frames.filter((f) => ['domino_rooms_list', 'domino_room_updated', 'domino_room_left'].includes(f.type))
    assert.deepEqual(stray, [], 'no list or room frame for a profile without access')
  })

  await check('[A2] администратор: празен списък; създаване → domino_paid_matches_unavailable (преградата е затворена в production); типизирани откази', async () => {
    const list = await ask(admin, { type: 'request_domino_rooms_list', requestId: 'l1' }, ['domino_rooms_list', 'domino_error'])
    assert.deepEqual([list.type, list.rooms, list.ownRoomId, list.requestId], ['domino_rooms_list', [], null, 'l1'])
    for (const entryFee of [5000, 10_000, 100, 1_000_000]) {
      const reply = await ask(admin, { ...CREATE, entryFee, requestId: 'c1' }, ['domino_room_updated', 'domino_error', 'cross_game_commitment_blocked'])
      assert.deepEqual([reply.type, reply.code, reply.requestId], ['domino_error', 'domino_paid_matches_unavailable', 'c1'], `entry ${entryFee}`)
      assert.equal(reply.message, 'Игра на Домино с вход все още не е достъпна.')
    }
    // Невалидна заявка: общият парсер на 5А отказва с точен код и поле (преди преградата); липсващ срок — отказ (няма маси без краен срок).
    const noDeadline: any = { ...CREATE }; delete noDeadline.waitMinutes
    for (const [message, code, field] of [[{ ...CREATE, capacity: 3 }, 'invalid_capacity', 'capacity'], [noDeadline, 'invalid_wait_minutes', 'waitMinutes'], [{ ...CREATE, teams: true }, 'unknown_field', 'teams'], [{ ...CREATE, startMode: 'random' }, 'invalid_start_mode', 'startMode']] as const) {
      const reply = await ask(admin, message, ['domino_error', 'domino_room_updated'])
      assert.deepEqual([reply.type, reply.code, reply.field], ['domino_error', code, field])
    }
    // Познат тип с грешна форма → типизиран отказ (със записаното requestId).
    for (const raw of ['{"type":"join_domino_room","requestId":"bad"}', '{"type":"start_domino_room","roomId":5,"requestId":"bad"}']) {
      const from = admin.frames.length
      admin.ws.send(raw)
      const reply = await until('typed refusal', () => admin.frames.slice(from).find((f) => f.type === 'domino_error'))
      assert.deepEqual([reply.code, reply.requestId], ['invalid_input', 'bad'], raw)
    }
    // Командите към липсваща маса не засягат нищо.
    const missing = await ask(admin, { type: 'join_domino_room', roomId: 'room-1' }, ['domino_error', 'domino_room_updated'])
    assert.equal(missing.code, 'domino_room_not_found')
    const after = await ask(admin, { type: 'request_domino_rooms_list' }, ['domino_rooms_list'])
    assert.deepEqual(after.rooms, [])
  })

  await check('[A3] общите услуги за gameId domino без маса: чат → not_member, покана → not_seated, състояние на поканите → празно', async () => {
    const chat = await ask(admin, { type: 'subscribe_table_chat', gameId: 'domino', tableId: 'room-1' }, ['table_chat_error', 'table_chat_history'])
    assert.deepEqual([chat.type, chat.code], ['table_chat_error', 'not_member'])
    const send2 = await ask(admin, { type: 'send_table_chat_message', gameId: 'domino', tableId: 'room-1', body: 'hi' }, ['table_chat_error', 'table_chat_message'])
    assert.equal(send2.code, 'not_member')
    const invite = await ask(admin, { type: 'invite_to_table', gameId: 'domino', tableId: 'room-1', toProfileIds: [staffUser.profileId] }, ['table_invite_error', 'table_invite_result'])
    assert.deepEqual([invite.type, invite.code], ['table_invite_error', 'not_seated'])
    const state = await ask(admin, { type: 'request_table_invite_state', gameId: 'domino' }, ['table_invite_state'])
    assert.deepEqual([state.tableId, state.outgoing, state.authorizedTableIds, state.incoming], [null, [], [], []])
    // Профил без достъп: състоянието на поканите е празно (не разкрива нищо), а покана за gameId 'domino' не минава.
    const plainState = await ask(plain, { type: 'request_table_invite_state', gameId: 'domino' }, ['table_invite_state'])
    assert.deepEqual([plainState.authorizedTableIds, plainState.incoming], [[], []])
    const plainInvite = await ask(plain, { type: 'invite_to_table', gameId: 'domino', tableId: 'room-1', toProfileIds: [adminUser.profileId] }, ['table_invite_error', 'table_invite_result'])
    assert.equal(plainInvite.code, 'not_seated')
  })

  await check('[A4] нищо не е публично: HTTP отговори и първите кадри не споменават Домино; никакво известие или списък без заявка', async () => {
    const rooms = await fetch(`http://127.0.0.1:${port}/api/rooms`).then((r) => r.text())
    assert.ok(!/domino/i.test(rooms), '/api/rooms must not mention Domino')
    const me = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { Cookie: adminUser.cookie } }).then((r) => r.text())
    // Етап 7А: единственото допустимо споменаване е затвореният UI сигнал dominoTestAccess (флаг + роля; булева стойност) — за да се покаже картата в „Игри“ само на допустими профили.
    // Етап 9Б: втората допустима форма е броячът на профила в общата статистика по игри — ТОЧНО два неотрицателни брояча (без мачове, маси, имена); като при Белот/Свара/Човече.
    const withoutStatsCounters = (text: string): string => text.replace(/"domino":\{"completedGamesCount":\d+,"wonGamesCount":\d+\}/g, '')
    assert.ok(!/domino/i.test(withoutStatsCounters(me.replace(/"dominoTestAccess":(true|false)/, ''))), '/api/auth/me must not mention Domino except the closed-access UI signal and the profile statistics counters')
    const meBody = JSON.parse(me)
    assert.equal(meBody.session.dominoTestAccess, true, 'the administrator gets the closed-access signal (flag on + allowed role)')
    assert.ok(JSON.stringify(meBody).includes('svaraTestAccess'), 'control: the session payload is the real one (it carries the Svara signal)')
    // Първите кадри след свързване (преди каквато и да е заявка на Домино) не споменават играта — за всеки получател.
    for (const [name, client] of [['plain', plain], ['admin', admin], ['staff', staff]] as const) {
      const first = JSON.stringify(client.frames.filter((f) => !String(f.type).startsWith('domino_') && !String(f.type).startsWith('table_')))
      assert.ok(!/domino/i.test(withoutStatsCounters(first)), `${name}: connection frames mention Domino`)
    }
    // Администраторът не е създал маса → никой не получава известие; персоналът с достъп не получава списък без заявка.
    for (const client of [plain, admin, staff]) {
      assert.deepEqual(client.frames.filter((f) => f.type === 'private_room_created_notice' && f.gameId === 'domino'), [])
    }
    assert.deepEqual(staff.frames.filter((f) => f.type === 'domino_rooms_list'), [], 'no unsolicited list')
  })

  await check('[A5] другите игри не са засегнати; затварянето на връзки не руши сървъра', async () => {
    const ludo = await ask(admin, { type: 'request_ludo_rooms_list' }, ['ludo_rooms_list'])
    assert.ok(Array.isArray(ludo.rooms))
    const belot = await ask(admin, { type: 'request_private_rooms_list' }, ['private_rooms_list'])
    assert.ok(Array.isArray(belot.rooms))
    for (const client of [plain, admin, staff]) { client.ws.close(); await until('closed', () => client.closed) }
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any
    assert.equal(health.ok, true)
    assert.ok(exitCode === 'running' && child!.pid === pid, 'server restarted')
    assert.ok(!/\[domino-lobby\] failed/.test(out), `an internal Domino error was logged: ${out.slice(-1500)}`)
  })

  // ═══ Сървър 2: флагът е изключен ═══
  await kill()
  await sleep(300)
  await start({})
  await check('[B1] флагът изключен: администраторът получава ТОЧНО същия отказ като профил без роля (не се разкрива причината); нищо не се създава', async () => {
    const admin2 = await connect(adminUser)
    const plain2 = await connect(plainUser)
    for (const message of DOMINO_MESSAGES()) {
      const adminReply = await ask(admin2, { ...(message as object), requestId: 'r1' }, ['domino_error', 'domino_rooms_list', 'domino_room_updated', 'domino_room_left'])
      const plainReply = await ask(plain2, { ...(message as object), requestId: 'r1' }, ['domino_error', 'domino_rooms_list', 'domino_room_updated', 'domino_room_left'])
      assert.deepEqual(stripRequest(adminReply), DENIAL, `admin, flag off: ${(message as { type: string }).type}`)
      assert.deepEqual(stripRequest(adminReply), stripRequest(plainReply), 'the same refusal for every profile')
    }
    const state = await ask(admin2, { type: 'request_table_invite_state', gameId: 'domino' }, ['table_invite_state'])
    assert.deepEqual([state.authorizedTableIds, state.incoming], [[], []])
    const rooms = await fetch(`http://127.0.0.1:${port}/api/rooms`).then((r) => r.text())
    assert.ok(!/domino/i.test(rooms))
    assert.ok(!/\[domino-lobby\] failed/.test(out))
  })
} finally {
  await kill().catch(() => {})
  await sleep(300)
  for (let i = 0; i < 20; i++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(250) } }
}
console.log(`\nDomino lobby real: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

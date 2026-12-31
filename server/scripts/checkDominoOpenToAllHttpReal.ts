/**
 * checkDominoOpenToAllHttpReal — GET /api/settings/public → settings.dominoOpenToAll върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база,
 * реални HTTP и WebSocket клиенти; без браузър). Платените мачове НЕ се отварят. Целева проверка на банера за гости (docs/domino-architecture.md, раздел 68).
 *
 *   [H1] флаг ВКЛ., „Достъпно за всички“ ИЗКЛ. (по подразбиране): dominoOpenToAll === false; точният набор от полета; еднакъв отговор за гост, потребител и admin; няма други настройки на Домино
 *   [H2] гостът няма игрови достъп (публичният достъп е изключен): HTTP 401; по WebSocket всяко съобщение на Домино е отказано
 *   [H3] admin включва „Достъпно за всички“ → dominoOpenToAll === true ВЕДНАГА (без рестарт), еднакво за гост/потребител/admin
 *   [H4] при включен публичен достъп гостът ПРОДЪЛЖАВА да няма игрови достъп (HTTP 401; WebSocket — всяко съобщение отказано; нито една рамка на Домино с данни), а регистрираният има (HTTP 200, лоби по WebSocket)
 *   [H5] admin изключва → dominoOpenToAll === false веднага; потребителят пак 403; гостът пак 401
 *   [H6] трайност: включено → рестарт (флаг ВКЛ.) → true; флагът ИЗКЛ. при записано „Достъпно за всички“ → dominoOpenToAll === false (флагът е първи), гост и потребител — 404 (като непознат маршрут)
 *   [H7] заглавията на отговора: не се кешира от прокси/браузър (иначе банерът би залепнал)
 *
 * Пускане (от папка server): npm run check:domino-open-to-all-http-real   (~1,5–2 мин — три студени стартирания на реалния сървър)
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, rmdir, symlink } from 'node:fs/promises'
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
console.log('\nDomino dominoOpenToAll — real server (GET /api/settings/public, guest has no game access)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-domino-open-to-all-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const junctions = [join(serverDir, 'node_modules'), join(root, 'node_modules')]
await symlink(join(serverRoot, 'node_modules'), junctions[0]!, linkType)
await symlink(join(serverRoot, '../node_modules'), junctions[1]!, linkType)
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
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-open-to-all-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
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
type User = { cookie: string; profileId: string; email: string }
async function register(role: string): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `dom-${randomUUID()}@example.test`
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `DM${randomUUID().slice(0, 8)}`, password: 'DominoOpen1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
type HttpResult = { status: number; body: any; headers: Headers }
async function http(method: string, pathname: string, cookie: string | null, body?: unknown): Promise<HttpResult> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed, headers: res.headers }
}
type Client = { ws: WebSocket; frames: any[] }
/** `u === null` — гост: връзка без бисквитка (без сесия). */
async function connect(u: User | null): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, u === null ? {} : { headers: { Cookie: u.cookie } })
  const c: Client = { ws, frames: [] }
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
/** Всички рамки на Домино, получени след изпращането (отговор по тип `domino_*`). */
async function sendAndCollect(c: Client, message: unknown, waitMs = 1200): Promise<any[]> {
  const from = c.frames.length
  c.ws.send(JSON.stringify(message))
  const type = (message as { type: string }).type
  // Чакаме или отговор на Домино, или тишина (отказ без рамка).
  const end = Date.now() + waitMs
  while (Date.now() < end) { if (c.frames.slice(from).some((f) => typeof f.type === 'string' && f.type.startsWith('domino_'))) break; await sleep(25) }
  await sleep(150)
  void type
  return c.frames.slice(from).filter((f) => typeof f.type === 'string' && f.type.startsWith('domino_'))
}

/** Всяко съобщение на Домино, което един гост може да изпрати. Очакван резултат: само `domino_error` (отказ) — никога данни. */
const GUEST_DOMINO_MESSAGES: Array<Record<string, unknown>> = [
  { type: 'request_domino_rooms_list' },
  { type: 'request_domino_games_list' },
  { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15 },
  { type: 'join_domino_room', roomId: 'no-such-room' },
  { type: 'leave_domino_room', roomId: 'no-such-room' },
  { type: 'start_domino_room', roomId: 'no-such-room' },
  { type: 'request_domino_match_state' },
  { type: 'request_domino_results' },
  { type: 'request_domino_cancellations' },
  { type: 'watch_domino_match', matchId: 'no-such-match' },
  { type: 'send_domino_emoji_reaction', matchId: 'no-such-match', emojiId: '01' },
  { type: 'send_domino_gift', matchId: 'no-such-match', recipientProfileId: 'nobody', giftItemId: 'nothing', requestId: 'req-1' },
  { type: 'submit_domino_command', matchId: 'no-such-match', command: { type: 'leave' } },
]
const DATA_TYPES = new Set(['domino_rooms_list', 'domino_games_list', 'domino_room_updated', 'domino_match_state', 'domino_results', 'domino_spectator_update', 'domino_gift_sent', 'domino_active_gifts', 'domino_cancellations'])

const REFUSAL_FRAME_TYPES = new Set(['domino_error', 'domino_match_error', 'domino_spectator_error'])
/** Единственото съобщение, което по замисъл няма отговор (мимолетен емотикон): при гост трябва да е безмълвно и без последици. */
const SILENT_BY_DESIGN = new Set(['send_domino_emoji_reaction'])

/**
 * Гост: нито едно съобщение на Домино не връща данни. Всяко получава ЯСЕН отказ с код `unauthenticated` (гост = без сесия), освен мимолетния емотикон (безмълвен по замисъл).
 * Връща таблица „съобщение → код“ за отчета.
 */
async function assertGuestRefusedOnWebSocket(label: string): Promise<string[]> {
  const guest = await connect(null)
  const table: string[] = []
  try {
    for (const message of GUEST_DOMINO_MESSAGES) {
      const type = (message as { type: string }).type
      const frames = await sendAndCollect(guest, message)
      const leaked = frames.filter((f) => DATA_TYPES.has(f.type))
      assert.deepEqual(leaked.map((f) => f.type), [], `${label}: ${type} от гост не връща данни`)
      const unexpected = frames.filter((f) => !REFUSAL_FRAME_TYPES.has(f.type))
      assert.deepEqual(unexpected.map((f) => f.type), [], `${label}: ${type} → само отказ, не друг тип`)
      if (frames.length === 0) {
        assert.ok(SILENT_BY_DESIGN.has(type), `${label}: ${type} от гост остана без отговор (не е мимолетно събитие)`)
        table.push(`${type}→(без отговор, по замисъл)`)
        continue
      }
      for (const frame of frames) {
        assert.equal(frame.code, 'unauthenticated', `${label}: ${type} → ${frame.type}/${frame.code}`)
        table.push(`${type}→${frame.type}:${frame.code}`)
      }
    }
    assert.equal(guest.frames.some((f) => DATA_TYPES.has(f.type)), false, `${label}: в рамките на госта няма данни на Домино`)
  } finally { guest.ws.close() }
  return table
}
const publicSettings = (cookie: string | null) => http('GET', '/api/settings/public', cookie)
const EXPECTED_KEYS = ['dominoOpenToAll', 'profileNameChangePrice', 'signupBonusYellowCoins']

try {
  await start({ DOMINO_TEST_ENABLED: '1' })
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const admin = await register('admin')
  const user = await register('user')

  await check('[H1] флаг ВКЛ., „Достъпно за всички“ ИЗКЛ.: dominoOpenToAll === false; точният набор от полета; еднакъв отговор за гост/потребител/admin', async () => {
    const guestResult = await publicSettings(null)
    assert.equal(guestResult.status, 200)
    assert.equal(guestResult.body.ok, true)
    assert.equal(guestResult.body.settings.dominoOpenToAll, false)
    assert.equal(typeof guestResult.body.settings.dominoOpenToAll, 'boolean')
    assert.deepEqual(Object.keys(guestResult.body.settings).sort(), EXPECTED_KEYS, 'само новото булево поле към старите две; никакви други настройки на Домино')
    assert.equal(/paid|target|newmatches|publicaccess|domino_/i.test(JSON.stringify(guestResult.body.settings).replace(/dominoOpenToAll/g, '')), false, 'без вътрешни настройки на Домино')
    for (const cookie of [user.cookie, admin.cookie]) {
      const result = await publicSettings(cookie)
      assert.equal(result.status, 200)
      assert.deepEqual(result.body.settings, guestResult.body.settings, 'не зависи от сесията')
    }
    // Вътрешното състояние: настройката наистина е изключена в базата (не е „false по случайност“).
    assert.notEqual(db((d) => (d.prepare("SELECT setting_value AS v FROM admin_settings WHERE setting_key = 'domino_public_access_enabled'").get() as { v: string } | undefined)?.v), '1')
  })

  await check('[H2] гостът няма игрови достъп (публичният достъп е изключен): HTTP 401; WebSocket — всяко съобщение на Домино е отказано', async () => {
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401)
    assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 403, 'регистриран без право — 403')
    const table = await assertGuestRefusedOnWebSocket('публичен достъп ИЗКЛ.')
    console.log(`        гост по WebSocket (публичен достъп ИЗКЛ.), ${GUEST_DOMINO_MESSAGES.length} съобщения:\n          ${table.join('\n          ')}`)
  })

  await check('[H3] admin включва „Достъпно за всички“ → dominoOpenToAll === true ВЕДНАГА (без рестарт), еднакво за гост/потребител/admin', async () => {
    const on = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPublicAccessEnabled: true })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal(on.body.settings.dominoPublicAccessEnabled, true)
    for (const cookie of [null, user.cookie, admin.cookie]) {
      const result = await publicSettings(cookie)
      assert.equal(result.status, 200)
      assert.equal(result.body.settings.dominoOpenToAll, true, `cookie=${cookie === null ? 'гост' : cookie === user.cookie ? 'потребител' : 'admin'}`)
      assert.deepEqual(Object.keys(result.body.settings).sort(), EXPECTED_KEYS)
    }
  })

  await check('[H4] при ВКЛЮЧЕН публичен достъп гостът ПРОДЪЛЖАВА да няма игрови достъп; регистрираният има', async () => {
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401, 'гост: HTTP 401')
    assert.equal((await http('POST', '/api/games/domino/access', null, {})).status, 405, 'методът ≠ GET се отказва и за гост')
    const table = await assertGuestRefusedOnWebSocket('публичен достъп ВКЛ.')
    console.log(`        гост по WebSocket (публичен достъп ВКЛ.), ${GUEST_DOMINO_MESSAGES.length} съобщения:\n          ${table.join('\n          ')}`)
    // Контраст: регистрираният потребител вече има достъп (за да е ясно, че „за всички“ значи „за регистрираните“).
    const granted = await http('GET', '/api/games/domino/access', user.cookie)
    assert.equal(granted.status, 200)
    assert.equal(granted.body.access, 'granted')
    const client = await connect(user)
    const list = await sendAndCollect(client, { type: 'request_domino_rooms_list' })
    assert.ok(list.some((f) => f.type === 'domino_rooms_list'), 'потребителят получава лобито')
    client.ws.close()
    // Гостът, който после се регистрира/влиза, получава достъп само чрез сесия — тук: сесията на потребителя е различна от гост връзката.
    const guestAgain = await connect(null)
    const guestList = await sendAndCollect(guestAgain, { type: 'request_domino_rooms_list' })
    assert.equal(guestList.some((f) => f.type === 'domino_rooms_list'), false, 'нова гост връзка — пак без лоби')
    guestAgain.ws.close()
  })

  await check('[H5] admin изключва → dominoOpenToAll === false веднага; потребителят пак 403; гостът пак 401', async () => {
    const off = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPublicAccessEnabled: false })
    assert.equal(off.status, 200)
    for (const cookie of [null, user.cookie, admin.cookie]) assert.equal((await publicSettings(cookie)).body.settings.dominoOpenToAll, false)
    assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 403)
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401)
    await assertGuestRefusedOnWebSocket('публичен достъп изключен отново')
  })

  await check('[H7] заглавията на отговора: нищо не го прави кешируемо (без свежест и без валидатори) — банерът не залепва от браузър/прокси', async () => {
    const result = await publicSettings(null)
    const header = (name: string) => result.headers.get(name)
    console.log(`        Cache-Control: ${header('cache-control') ?? '(няма)'} · ETag: ${header('etag') ?? '(няма)'} · Last-Modified: ${header('last-modified') ?? '(няма)'} · Expires: ${header('expires') ?? '(няма)'} · Content-Type: ${header('content-type')}`)
    assert.equal(header('etag'), null, 'без ETag')
    assert.equal(header('last-modified'), null, 'без Last-Modified (няма евристично кеширане)')
    assert.equal(header('expires'), null, 'без Expires')
    assert.equal(/max-age=[1-9]|s-maxage|public|immutable|stale-while-revalidate/.test(header('cache-control') ?? ''), false, 'без директиви за свежест')
  })

  await check('[H6] трайност: ВКЛ. → рестарт (флаг ВКЛ.) → true; флаг ИЗКЛ. при записано „за всички“ → false (флагът е първи), гост/потребител — 404', async () => {
    assert.equal((await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPublicAccessEnabled: true })).status, 200)
    await kill()
    await start({ DOMINO_TEST_ENABLED: '1' })
    assert.equal((await publicSettings(null)).body.settings.dominoOpenToAll, true, 'настройката е оцеляла след рестарта')
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401, 'гост след рестарта — пак 401')
    await kill()
    // Флагът изключен (само точно „1“ го включва), а настройката в базата остава „за всички“.
    await start({ DOMINO_TEST_ENABLED: '0' })
    assert.equal(db((d) => (d.prepare("SELECT setting_value AS v FROM admin_settings WHERE setting_key = 'domino_public_access_enabled'").get() as { v: string }).v), '1', 'настройката в базата е ВКЛ.')
    const result = await publicSettings(null)
    assert.equal(result.status, 200)
    assert.equal(result.body.settings.dominoOpenToAll, false, 'флагът е първи: при ИЗКЛ. флаг банерът не се показва, дори „за всички“ да е записано')
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 404, 'гост при изключен флаг — 404')
    const userAgain = await http('POST', '/api/auth/login', null, { email: user.email, password: 'DominoOpen1!' })
    const userCookie = userAgain.headers.getSetCookie()[0]?.split(';')[0] ?? user.cookie
    assert.equal((await http('GET', '/api/games/domino/access', userCookie)).status, 404, 'потребител при изключен флаг — 404')
  })
} finally {
  await kill()
  for (const junction of junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(300) } }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

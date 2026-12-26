/**
 * checkTableAdminRealStage9A — Етап 9А на Домино: административните функции върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база с ВСИЧКИТЕ миграции — вкл. подготвената миграция на Домино —, реални HTTP регистрации и
 * WebSocket клиенти). Платените мачове НЕ се отварят: преградата остава затворена, както в production. Целеви проверки.
 *
 *   [R1] стартът: миграцията на Домино е приложена от общия runner; модулът е „ready“; прегледът (само за пълен admin) е празен, настройките са по подразбиране
 *   [R2] права: потребител без роля и без сесия → 403 на прегледа и на настройките; метод ≠ GET → 405
 *   [R3] „Достъпно за всички“: потребителят е отказан → администраторът го включва → достъпът важи веднага (без рестарт) → изключва → отказан; без сесия — 401
 *   [R4] валидиране: невалидни стойности → 400 и нищо не се записва (нито другите полета на заявката)
 *   [R5] „нови мачове“: спрени → нова маса се отказва с domino_room_unavailable (преди преградата за платени мачове); разрешени → domino_paid_matches_unavailable (преградата остава затворена)
 *   [R6] общият каталог: наградата на Домино = формулата на другите игри за същия вход; публичният каталог не съдържа Домино
 *   [R7] рестарт: настройките са трайни (нови мачове, цели), прегледът ги показва
 *
 * Пускане: npm run check:domino-admin-real-stage9a (от папка server; ~2–3 мин — две студени стартирания на реалния сървър).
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
console.log('\nDomino admin — real server (migration applied, paid gate closed)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = await mkdtemp(join(tmpdir(), 'pika-domino-admin-real-'))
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
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-admin-real-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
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
    body: JSON.stringify({ email, displayName: `DM${randomUUID().slice(0, 8)}`, password: 'DominoAdmin1!', gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
async function http(method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
type Client = { ws: WebSocket; frames: any[] }
async function connect(u: User): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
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
async function ask(c: Client, message: unknown, types: string[]): Promise<any> {
  const from = c.frames.length
  c.ws.send(JSON.stringify(message))
  return until(`reply to ${(message as { type: string }).type}`, () => c.frames.slice(from).find((f) => types.includes(f.type)))
}
const CREATE = { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15 }

try {
  await start({ DOMINO_TEST_ENABLED: '1' })
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const admin = await register('admin')
  const user = await register('user')
  const overview = (cookie: string | null = admin.cookie) => http('GET', '/api/admin/domino/overview', cookie)

  await check('[R1] стартът: миграцията на Домино е приложена от общия runner; модулът е ready; прегледът е празен; настройките са по подразбиране', async () => {
    const applied = db((d) => d.prepare("SELECT filename FROM server_migrations WHERE filename = '20261226_001_create_domino_store.sql'").get())
    assert.ok(applied, 'the Domino migration is recorded by the shared runner')
    const domino = db((d) => (d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%domino%'").get() as { n: number }).n)
    assert.ok(domino >= 20, `Domino objects exist (${domino})`)
    let state = ''
    for (let attempt = 0; attempt < 100 && state !== 'ready'; attempt++) { state = (await overview()).body?.module?.state ?? ''; if (state !== 'ready') await sleep(100) }
    assert.equal(state, 'ready', out.slice(-1500))
    const result = await overview()
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.settings, { featureFlagEnabled: true, newMatchesEnabled: true, publicAccessEnabled: false, targetScore2Players: 50, targetScore4Players: 100, paidMatchesOpen: false })
    assert.deepEqual(result.body.tables.tables, [])
    assert.equal(result.body.matches.available, true)
    assert.deepEqual(result.body.matches.matches, [])
    assert.ok(!JSON.stringify(result.body).toLowerCase().includes('hand'), 'no hidden data')
  })

  await check('[R2] права: без роля и без сесия → 403; методът ≠ GET → 405; настройките — само admin', async () => {
    assert.equal((await overview(user.cookie)).status, 403)
    assert.equal((await overview(null)).status, 403)
    assert.equal((await http('POST', '/api/admin/domino/overview', admin.cookie, {})).status, 405)
    assert.equal((await http('PATCH', '/api/admin/settings', user.cookie, { dominoNewMatchesEnabled: false })).status, 403)
    assert.equal((await http('PATCH', '/api/admin/settings', null, { dominoPublicAccessEnabled: true })).status, 403)
    assert.equal((await overview()).body.settings.newMatchesEnabled, true, 'unchanged by the refused requests')
  })

  await check('[R3] „Достъпно за всички“: отказан → включва се → важи веднага (без рестарт) → изключва се → отказан; без сесия — 401', async () => {
    assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 403)
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401)
    assert.equal((await http('GET', '/api/games/domino/access', admin.cookie)).status, 200)
    const on = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPublicAccessEnabled: true })
    assert.equal(on.status, 200, JSON.stringify(on.body))
    assert.equal(on.body.settings.dominoPublicAccessEnabled, true)
    const granted = await http('GET', '/api/games/domino/access', user.cookie)
    assert.equal(granted.status, 200, 'the setting takes effect immediately')
    assert.equal(granted.body.access, 'granted')
    assert.equal((await http('GET', '/api/games/domino/access', null)).status, 401, 'still no session → no access')
    assert.equal((await overview()).body.settings.publicAccessEnabled, true)
    // Достъпът до лобито по WebSocket следва същото решение.
    const client = await connect(user)
    const list = await ask(client, { type: 'request_domino_rooms_list' }, ['domino_rooms_list', 'domino_error'])
    assert.equal(list.type, 'domino_rooms_list', 'a public-access user reaches the lobby')
    client.ws.close()
    const off = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoPublicAccessEnabled: false })
    assert.equal(off.status, 200)
    assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 403, 'closed again immediately')
    const closedClient = await connect(user)
    const denied = await ask(closedClient, { type: 'request_domino_rooms_list' }, ['domino_rooms_list', 'domino_error'])
    assert.equal(denied.code, 'domino_not_available')
    closedClient.ws.close()
  })

  await check('[R4] валидиране: невалидни стойности → 400 и нищо не се записва', async () => {
    const before = (await overview()).body.settings
    for (const bad of [
      { dominoTargetScore2Players: 5 }, { dominoTargetScore2Players: 5000 }, { dominoTargetScore4Players: 'abc' }, { dominoTargetScore4Players: 99.5 },
      { dominoNewMatchesEnabled: 'no' }, { dominoPublicAccessEnabled: 1 },
    ]) {
      // Заедно с валидна промяна: целият PATCH се отказва, нищо не се записва частично.
      const result = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoTargetScore2Players: 61, ...bad })
      assert.equal(result.status, 400, JSON.stringify(bad))
    }
    assert.deepEqual((await overview()).body.settings, before)
  })

  await check('[R5] „нови мачове“: спрени → нова маса се отказва с domino_room_unavailable (преди преградата); разрешени → domino_paid_matches_unavailable', async () => {
    const client = await connect(admin)
    const allowed = await ask(client, CREATE, ['domino_room_updated', 'domino_error'])
    assert.equal(allowed.code, 'domino_paid_matches_unavailable', 'allowed: only the paid-match gate refuses (it stays closed)')
    const stop = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoNewMatchesEnabled: false })
    assert.equal(stop.status, 200)
    assert.equal(stop.body.settings.dominoNewMatchesEnabled, false)
    const stopped = await ask(client, CREATE, ['domino_room_updated', 'domino_error'])
    assert.equal(stopped.code, 'domino_room_unavailable', 'stopped: refused before anything else')
    const list = await ask(client, { type: 'request_domino_rooms_list' }, ['domino_rooms_list', 'domino_error'])
    assert.equal(list.type, 'domino_rooms_list', 'the lobby itself stays readable')
    assert.deepEqual(list.rooms, [])
    assert.equal((await overview()).body.settings.newMatchesEnabled, false)
    const resume = await http('PATCH', '/api/admin/settings', admin.cookie, { dominoNewMatchesEnabled: true })
    assert.equal(resume.status, 200)
    const again = await ask(client, CREATE, ['domino_room_updated', 'domino_error'])
    assert.equal(again.code, 'domino_paid_matches_unavailable', 'allowed again')
    assert.match(out, /\[domino-admin\] admin profile=\S+ set new matches OFF — waiting tables closed=0 deferred=0/, 'the admin action is logged')
    assert.match(out, /\[domino-admin\] admin profile=\S+ set new matches ON/)
    client.ws.close()
  })

  await check('[R6] общият каталог: наградата на Домино = формулата на другите игри за същия вход; публичният каталог не съдържа Домино', async () => {
    const rooms = await http('GET', '/api/admin/rooms', admin.cookie)
    assert.equal(rooms.status, 200)
    assert.ok(rooms.body.gamePrizes.length > 0, 'the shared catalog has levels')
    for (const entry of rooms.body.gamePrizes) {
      assert.ok(entry.domino !== undefined, `domino preview for ${entry.stakeAmount}`)
      assert.deepEqual(entry.domino, entry.ludo, 'the same formula as the game with the same number of paid entries')
    }
    // Няма отделен каталог: единственият източник е match_rooms (никакви таблици/редове на Домино за входове).
    const tables = db((d) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%domino%' AND (name LIKE '%room%' OR name LIKE '%catalog%' OR name LIKE '%stake%' OR name LIKE '%commission%')").all() as Array<{ name: string }>).map((row) => row.name))
    assert.deepEqual(tables, [], 'no Domino catalog tables')
    const publicRooms = await http('GET', '/api/rooms', null)
    assert.equal(publicRooms.status, 200)
    assert.ok(!JSON.stringify(publicRooms.body).toLowerCase().includes('domino'), 'the public catalog does not mention Domino')
  })

  await check('[R7] рестарт: настройките са трайни и прегледът ги показва', async () => {
    assert.equal((await http('PATCH', '/api/admin/settings', admin.cookie, { dominoNewMatchesEnabled: false, dominoPublicAccessEnabled: true, dominoTargetScore2Players: 40, dominoTargetScore4Players: 80 })).status, 200)
    await kill()
    await start({ DOMINO_TEST_ENABLED: '1' })
    let state = ''
    for (let attempt = 0; attempt < 100 && state !== 'ready'; attempt++) { state = (await overview()).body?.module?.state ?? ''; if (state !== 'ready') await sleep(100) }
    assert.equal(state, 'ready')
    assert.deepEqual((await overview()).body.settings, { featureFlagEnabled: true, newMatchesEnabled: false, publicAccessEnabled: true, targetScore2Players: 40, targetScore4Players: 80, paidMatchesOpen: false })
    assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 200, 'the public access survived the restart')
    const client = await connect(admin)
    assert.equal((await ask(client, CREATE, ['domino_room_updated', 'domino_error'])).code, 'domino_room_unavailable', 'the stop survived the restart')
    client.ws.close()
  })
} finally {
  await kill()
  for (const junction of junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(300) } }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

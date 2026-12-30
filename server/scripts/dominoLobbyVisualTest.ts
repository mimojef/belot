/**
 * dominoLobbyVisualTest — ЛОКАЛЕН визуален тест на лобито на Домино (Етап 7А): РЕАЛНИЯТ сървър и РЕАЛНИЯТ клиент върху ИЗОЛИРАНА тестова база, с тестови профили.
 *
 * Какво прави (един команден ред: `npm run visual:domino-lobby` от папка server):
 *   1. Прави изолирано копие на сървъра във временна папка (src, миграции, package.json) — нито твоята dev база, нито production се пипат. Копието се трие при спиране.
 *   2. САМО В КОПИЕТО отваря преградата за платени мачове (`DOMINO_PAID_MATCHES_AVAILABLE = true`), за да може лобито да създава маси с вход. Оригиналният код остава със затворена
 *      преграда; production свързването (`index.ts`) не я подава и не се променя.
 *   3. Създава изолирана база, прилага схемата на Домино, стартира сървъра с `DOMINO_TEST_ENABLED=1` на порт 3001 и фалшива гласова услуга (LiveKit е само HTTP заместител:
 *      гласовите МАСИ и интерфейсът работят, но истински звук няма).
 *   4. Регистрира тестови профили (парола DominoVisual1!), задава роли, баланс 100 000 и VIP, и стартира Vite (клиента) на порт 5173.
 *
 * Изисквания: порт 3001 и 5173 да са свободни (спри обичайния dev сървър и Vite). Ctrl+C спира всичко и трие временната папка.
 * Сесия: влизането тук презаписва бисквитката на localhost за порт 3001 — след теста влез наново в обичайния си dev сървър.
 * Сигурност: сървърът слуша на всички интерфейси (HOST е зададен в index.ts) — ползвай само в доверена мрежа; профилите са с известна парола.
 *
 * Варианти: `--no-client` (само сървърът, напр. за автоматични проверки), `--keep` (не трие временната папка).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'

const API_PORT = 3001
const CLIENT_PORT = 5173
const PASSWORD = 'DominoVisual1!'
const REGISTRATION_SECRET = 'domino-visual-registration-secret-0123456789abcdef'
const sourceServerRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(sourceServerRoot, '..')
const args = new Set(process.argv.slice(2))
const withClient = !args.has('--no-client')
const keepFiles = args.has('--keep')

type TestUser = { key: string; email: string; displayName: string; role: 'admin' | 'user'; vip: boolean; balance: number; note: string }
const USERS: readonly TestUser[] = [
  { key: 'alfa', email: 'domino-alfa@example.test', displayName: 'Alfa', role: 'admin', vip: true, balance: 100_000, note: 'достъп до Домино, VIP (може гласова маса)' },
  { key: 'beta', email: 'domino-beta@example.test', displayName: 'Beta', role: 'admin', vip: true, balance: 100_000, note: 'достъп до Домино, VIP' },
  { key: 'gama', email: 'domino-gama@example.test', displayName: 'Gama', role: 'admin', vip: false, balance: 100_000, note: 'достъп до Домино, без VIP (заключен ред „Гласов чат“)' },
  { key: 'delta', email: 'domino-delta@example.test', displayName: 'Delta', role: 'admin', vip: false, balance: 1_000, note: 'достъп до Домино, МАЛЪК баланс (1 000) — „Недостатъчен баланс“' },
  { key: 'epsilon', email: 'domino-epsilon@example.test', displayName: 'Epsilon', role: 'admin', vip: false, balance: 100_000, note: 'достъп до Домино, пълен баланс (четвърти играч за маса от 4)' },
  { key: 'zeta', email: 'domino-zeta@example.test', displayName: 'Zeta', role: 'admin', vip: true, balance: 100_000, note: 'достъп до Домино, VIP — наблюдател („Гледай“ в „Играещи“)' },
  { key: 'plain', email: 'domino-plain@example.test', displayName: 'Plain', role: 'user', vip: false, balance: 100_000, note: 'обикновен профил — картата „Домино“ НЕ се вижда' },
]

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
function log(line: string): void { console.log(line) }

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createNetServer()
    probe.once('error', () => done(false))
    probe.listen(port, '0.0.0.0', () => probe.close(() => done(true)))
  })
}

// ── Фалшива гласова услуга (само административният HTTP интерфейс на LiveKit; без медия) ──
function startFakeLiveKit(): Promise<{ port: number; close: () => void }> {
  const rooms = new Map<string, Set<string>>()
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
    req.on('end', () => {
      const reply = (status: number, payload: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
      const method = (req.url ?? '').split('/').pop() ?? ''
      let body: Record<string, unknown> = {}
      try { body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) } catch { /* празно тяло */ }
      const room = String(body.room ?? body.name ?? '')
      switch (method) {
        case 'CreateRoom': if (!rooms.has(room)) rooms.set(room, new Set()); return reply(200, { name: room, sid: 'RM_visual', maxParticipants: body.maxParticipants })
        case 'DeleteRoom': return rooms.delete(room) ? reply(200, {}) : reply(404, { code: 'not_found', msg: 'nf' })
        case 'ListRooms': return reply(200, { rooms: [...rooms.keys()].map((name) => ({ name, sid: 'RM_visual' })) })
        case 'UpdateParticipant': return reply(200, { identity: body.identity, permission: body.permission })
        case 'RemoveParticipant': return reply(200, {})
        default: return reply(404, { code: 'bad_route', msg: 'nf' })
      }
    })
  })
  return new Promise((done) => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    done({ port: typeof address === 'object' && address !== null ? address.port : 0, close: () => server.close() })
  }))
}

type Isolated = { root: string; serverDir: string; junctions: string[]; dbFile: string }
async function createIsolatedServer(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'pika-domino-visual-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  // dist: компилираният работник на игровия пул (gameWorkerThread.js) е нужен на сървъра; ако липсва — `npm run build` (папка server).
  if (!existsSync(join(sourceServerRoot, 'dist', 'game', 'gameWorkerThread.js'))) throw new Error('липсва server/dist (компилираният работник) — изпълни `npm run build` в папка server и опитай отново')
  await cp(join(sourceServerRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const serverModules = join(serverDir, 'node_modules')
  const rootModules = join(root, 'node_modules')
  await symlink(join(sourceServerRoot, 'node_modules'), serverModules, linkType)
  await symlink(join(repoRoot, 'node_modules'), rootModules, linkType)
  // САМО в копието: преградата за платени мачове е отворена (оригиналът остава затворен).
  const gateFile = join(serverDir, 'src', 'games', 'domino', 'tables', 'dominoPaidMatchGate.ts')
  const gateSource = await readFile(gateFile, 'utf8')
  const patched = gateSource.replace('export const DOMINO_PAID_MATCHES_AVAILABLE = false as boolean', 'export const DOMINO_PAID_MATCHES_AVAILABLE = true as boolean')
  if (patched === gateSource) throw new Error('the paid-match gate constant was not found in the isolated copy — refusing to start')
  await writeFile(gateFile, patched, 'utf8')
  const dbFile = join(serverDir, 'database', 'data', 'belot-v2.sqlite')
  // Схемата на Домино още не е в production миграциите — прилага се САМО в тази изолирана база.
  const database = new DatabaseSync(dbFile)
  try { database.exec(DOMINO_STORE_SCHEMA_SQL) } finally { database.close() }
  return { root, serverDir, junctions: [serverModules, rootModules], dbFile }
}

function withDb<T>(dbFile: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbFile)
  try { db.exec('PRAGMA busy_timeout = 5000;'); return fn(db) } finally { db.close() }
}

async function httpJson(method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; cookie: string | null }> {
  const response = await fetch(`http://127.0.0.1:${API_PORT}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await response.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { /* празно тяло */ }
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  return { status: response.status, body: parsed, cookie: (headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';')[0] ?? null }
}

const children: ChildProcess[] = []
let fakeLiveKit: { close: () => void } | null = null
let isolated: Isolated | null = null
let shuttingDown = false

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  log('\nСпиране…')
  for (const child of children) { try { child.kill('SIGKILL') } catch { /* вече спрян */ } }
  await sleep(500)
  fakeLiveKit?.close()
  if (isolated !== null && !keepFiles) {
    for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
    for (let attempt = 0; attempt < 8; attempt += 1) { try { await rm(isolated.root, { recursive: true, force: true }); break } catch { await sleep(300) } }
    log('Изолираната база и копието на сървъра са изтрити.')
  } else if (isolated !== null) {
    log(`Файловете са запазени: ${isolated.root}`)
  }
  process.exit(code)
}
process.on('SIGINT', () => { void shutdown(0) })
process.on('SIGTERM', () => { void shutdown(0) })

async function main(): Promise<void> {
  if (!(await isPortFree(API_PORT))) throw new Error(`Порт ${API_PORT} е зает — спри обичайния dev сървър на сървъра (клиентът е свързан към порт ${API_PORT}).`)
  if (withClient && !(await isPortFree(CLIENT_PORT))) throw new Error(`Порт ${CLIENT_PORT} е зает — спри обичайния Vite (npm run dev) и опитай отново.`)

  log('Подготовка на изолираната среда…')
  isolated = await createIsolatedServer()
  const livekit = await startFakeLiveKit()
  fakeLiveKit = livekit

  const output: string[] = []
  const server = spawn(process.execPath, ['--import', 'tsx', join('src', 'index.ts')], {
    cwd: isolated.serverDir,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      NODE_ENV: 'development',
      PASSWORD_RESET_RATE_LIMIT_SECRET: REGISTRATION_SECRET,
      DOMINO_TEST_ENABLED: '1',
      BELOT_GAME_WORKER_COUNT: '1',
      LIVEKIT_API_URL: `http://127.0.0.1:${livekit.port}`,
      LIVEKIT_WS_URL: `ws://127.0.0.1:${livekit.port}`,
      LIVEKIT_API_KEY: 'domino-visual-key',
      LIVEKIT_API_SECRET: 'domino-visual-secret-0123456789abcdef0123456789',
      VOICE_ROOM_NAMESPACE: 'domv',
      VOICE_CHAT_ENABLED: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(server)
  server.stdout!.setEncoding('utf8'); server.stderr!.setEncoding('utf8')
  server.stdout!.on('data', (chunk: string) => output.push(chunk)); server.stderr!.on('data', (chunk: string) => output.push(chunk))
  server.once('exit', (code) => { if (!shuttingDown) { log(`Сървърът спря неочаквано (код ${code}).\n${output.join('').slice(-3000)}`); void shutdown(1) } })

  log('Стартиране на сървъра (студен старт, ~30–90 s)…')
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`сървърът не стартира:\n${output.join('').slice(-3000)}`)
    if (output.join('').includes('server is running')) break
    await sleep(100)
  }
  if (!output.join('').includes('server is running')) throw new Error(`сървърът не стартира навреме:\n${output.join('').slice(-3000)}`)

  // Регистрация 'direct' (изолирана база), профили, роли, баланс, VIP.
  withDb(isolated.dbFile, (db) => db.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const sessions = new Map<string, { profileId: string; cookie: string }>()
  for (const user of USERS) {
    withDb(isolated.dbFile, (db) => db.prepare("DELETE FROM registration_rate_limit_events WHERE scope = 'registration-direct-ip'").run())
    const registration = await httpJson('POST', '/api/auth/register', null, { email: user.email, password: PASSWORD, displayName: user.displayName, gender: 'male', visitorId: randomUUID() })
    if (registration.status !== 200) throw new Error(`регистрация на ${user.email}: ${registration.status} ${JSON.stringify(registration.body)}`)
    const profileId = registration.body?.session?.profile?.profileId as string
    withDb(isolated.dbFile, (db) => {
      if (user.role !== 'user') db.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run(user.role, profileId)
      const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = ? WHERE profile_id = ?').run(user.balance, profileId)
      if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(profileId, user.balance)
      if (user.vip) db.prepare("INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, '2031-01-01T00:00:00.000Z', CURRENT_TIMESTAMP)").run(profileId)
    })
    const login = await httpJson('POST', '/api/auth/login', null, { email: user.email, password: PASSWORD })
    if (login.cookie === null) throw new Error(`влизане на ${user.email}: ${login.status}`)
    sessions.set(user.key, { profileId, cookie: login.cookie })
  }
  // Приятелства (приети) за проверка на поканите към заключена маса: Alfa↔Beta, Alfa↔Gama, Alfa↔Delta, Beta↔Gama.
  for (const [first, second] of [['alfa', 'beta'], ['alfa', 'gama'], ['alfa', 'delta'], ['beta', 'gama']] as const) {
    const ids = [sessions.get(first)!.profileId, sessions.get(second)!.profileId].sort()
    withDb(isolated.dbFile, (db) => db.prepare("INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status, responded_at) VALUES (?, ?, ?, ?, ?, 'accepted', CURRENT_TIMESTAMP)").run(randomUUID(), sessions.get(first)!.profileId, sessions.get(second)!.profileId, ids[0]!, ids[1]!))
  }
  // Гласова услуга: публичен режим (администраторът е Alfa), за да се вижда опцията „Гласов чат“ във формата.
  const alfa = sessions.get('alfa')!
  const mode = await httpJson('POST', '/api/admin/voice-chat/mode', alfa.cookie, { mode: 'public', confirm: true })
  if (mode.status !== 200) log(`ВНИМАНИЕ: гласовият режим не беше включен (${mode.status}) — опцията „Гласов чат“ може да липсва.`)

  if (withClient) {
    const vite = spawn(process.execPath, [join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(CLIENT_PORT), '--strictPort', '--host', '0.0.0.0'], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } })
    children.push(vite)
    let viteOutput = ''
    vite.stdout!.setEncoding('utf8'); vite.stderr!.setEncoding('utf8')
    vite.stdout!.on('data', (chunk: string) => { viteOutput += chunk }); vite.stderr!.on('data', (chunk: string) => { viteOutput += chunk })
    vite.once('exit', (code) => { if (!shuttingDown) { log(`Vite спря неочаквано (код ${code}).\n${viteOutput.slice(-2000)}`); void shutdown(1) } })
    // Готовност — реален отговор на страницата (изходът на Vite е с цветови кодове, затова не се чете текст).
    let clientReady = false
    for (let attempt = 0; attempt < 600 && !clientReady; attempt += 1) {
      try { clientReady = (await fetch(`http://127.0.0.1:${CLIENT_PORT}/`)).ok } catch { await sleep(100) }
    }
    if (!clientReady) throw new Error(`Vite не стартира:\n${viteOutput.slice(-2000)}`)
  }

  log('\n══════════════════════════════════════════════════════════════════')
  log(' ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ (изолирана база, платените маси са отворени САМО тук)')
  log('══════════════════════════════════════════════════════════════════')
  if (withClient) log(` Клиент: http://localhost:${CLIENT_PORT}   (втори играч: http://127.0.0.1:${CLIENT_PORT} — отделни бисквитки)`)
  log(` Сървър: http://localhost:${API_PORT}   Парола за всички профили: ${PASSWORD}`)
  log(' Профили (влизане през обичайния екран „Вход“):')
  for (const user of USERS) log(`   ${user.email.padEnd(28)} ${user.displayName.padEnd(6)} — ${user.note}`)
  log(' Приятели за покани: Alfa е приятел с Beta, Gama и Delta; Beta е приятел с Gama.')
  log(' Къде е Домино: меню „Игри“ → картата „Домино“ (под „Свара“); адрес /games/domino.')
  log(' Няколко играча: localhost и 127.0.0.1 имат отделни бисквитки; още двама — в прозорец „инкогнито“.')
  log(' Ctrl+C спира всичко и трие изолираната база.\n')
  await new Promise<void>(() => { /* работи до Ctrl+C */ })
}

main().catch(async (error) => {
  console.error(`ГРЕШКА: ${error instanceof Error ? error.message : String(error)}`)
  await shutdown(1)
})

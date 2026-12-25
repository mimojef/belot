/**
 * checkTableCrossGameRealStage5J.ts — Етап 5Ж (решение 2 на собственика): ДВУПОСОЧНАТА защита между игрите, доказана върху РЕАЛЕН сървър (реален index.ts, WebSocket, парсер, реални лоби/хранилища на Белот,
 * „Човече“, Свара и Домино) в ИЗОЛИРАНА среда: временна папка с копие на `src`, собствена SQLite база, собствен порт.
 *
 * Преградата за платени мачове (`DOMINO_PAID_MATCHES_AVAILABLE`) се отваря САМО в това ВРЕМЕННО копие (текстова замяна в копирания файл) — иначе реален сървър не може да достигне проверката на
 * ангажиментите (преградата отказва първа). Продукционният файл в репото остава `false` (проверява се статично), а `index.ts` не подава шева. Без реални пари: изолираният сървър няма икономически
 * порт за Домино (Етап 6) — мачът се стартира без удръжки.
 *
 *   [X0] преградата в репото е затворена; във временното копие е отворена; продукционното свързване не подава шева
 *   [X1] Домино → другите игри: профил в чакалня на Домино е отказан в Белот (частна маса, търсене), „Човече“ и Свара с общия попъп (location domino/waiting_room)
 *   [X2] другите игри → Домино: профил в Белот (частна маса и опашка), „Човече“ и Свара не създава и не сяда в маса на Домино (location на съответната игра); свободен профил — нормално
 *   [X3] активен мач в Домино (реално стартиран): другите игри и нова маса на Домино са отказани (location active_match); мачът не е анулиран
 *   [X4] участник, загубил тестовия си достъп по време на мач (нова сесия без роля): Домино отказва достъпа, но другите игри остават отказани; мачът не е анулиран
 *   [X5] след края на мача ангажиментът е свален: профилът (без достъп) вече може да започне друга игра
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { TEST_REGISTRATION_SECRET, configureDirectRegistrationForTest, prepareDirectRegistration } from './fixtures/directRegistrationTestEnv.js'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'

const PASSWORD = 'DominoCross1!'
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
  while (Date.now() < deadline) { if (predicate()) return; await sleep(30) }
  throw new Error(`timeout: ${label}`)
}

const GATE_FILE = 'src/games/domino/tables/dominoPaidMatchGate.ts'
const GATE_CLOSED = 'export const DOMINO_PAID_MATCHES_AVAILABLE = false as boolean'
const GATE_OPEN = 'export const DOMINO_PAID_MATCHES_AVAILABLE = true as boolean'

type Isolated = { root: string; serverDir: string; junctions: string[]; bridge: string }
async function createIsolatedServerRoot(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'domino-cross-real-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  for (const folder of ['src', 'dist']) await cp(join(sourceServerRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  // САМО във временното копие: платените маси са „достъпни“ (шевът е константа на модула; index.ts не го подава).
  const gatePath = join(serverDir, GATE_FILE)
  const gateSource = await readFile(gatePath, 'utf8')
  if (!gateSource.includes(GATE_CLOSED)) throw new Error('the paid-match gate constant was not found in the isolated copy')
  await writeFile(gatePath, gateSource.replace(GATE_CLOSED, GATE_OPEN), 'utf8')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const serverModules = join(serverDir, 'node_modules')
  const rootModules = join(root, 'node_modules')
  await symlink(join(sourceServerRoot, 'node_modules'), serverModules, linkType)
  await symlink(join(sourceServerRoot, '..', 'node_modules'), rootModules, linkType)
  const bridge = join(root, 'signalBridge.mjs')
  await writeFile(bridge, "process.on('message', (message) => { if (message === 'sigterm') process.emit('SIGTERM') })\n", 'utf8')
  return { root, serverDir, junctions: [serverModules, rootModules], bridge }
}
async function cleanupIsolated(isolated: Isolated): Promise<void> {
  for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt += 1) { try { await rm(isolated.root, { recursive: true, force: true }); return } catch { await sleep(300) } }
}

type RunningServer = { child: ChildProcess; output: () => string; exited: Promise<number | null> }
function startServer(isolated: Isolated, port: number, dominoEnabled = true): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(isolated.bridge).href, join('src', 'index.ts')], {
    cwd: isolated.serverDir,
    env: { ...process.env, PORT: String(port), PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET, VOICE_CHAT_ENABLED: '', DOMINO_TEST_ENABLED: dominoEnabled ? '1' : '', SVARA_TEST_ENABLED: '1', BELOT_GAME_WORKER_COUNT: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => chunks.push(chunk)); child.stderr!.on('data', (chunk: string) => chunks.push(chunk))
  return { child, output: () => chunks.join(''), exited: new Promise<number | null>((resolveExit) => { child.once('exit', (code) => resolveExit(code)) }) }
}
async function waitReady(server: RunningServer): Promise<void> {
  try {
    await waitFor('server listening', () => server.output().includes('server is running'), 120_000)
    await waitFor('domino module ready', () => /\[domino-match\] readiness=ready/.test(server.output()) || /\[domino-match\] failed/.test(server.output()), 40_000)
  } catch (error) { console.error(server.output().slice(-3000)); throw error }
}
async function stopGracefully(server: RunningServer): Promise<void> {
  server.child.send('sigterm')
  const result = await Promise.race([server.exited, sleep(20_000).then(() => 'timeout' as const)])
  if (result === 'timeout') { server.child.kill('SIGKILL'); throw new Error('the server did not stop') }
}
async function killHard(server: RunningServer): Promise<void> {
  server.child.kill('SIGKILL')
  await Promise.race([server.exited, sleep(10_000)])
}

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile)
  try { db.exec('PRAGMA busy_timeout = 5000;'); return fn(db) } finally { db.close() }
}

async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  return { status: res.status, body: parsed, setCookie: (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null }
}

type Account = { tag: string; email: string; profileId: string }
async function registerAccount(port: number, tag: string): Promise<Account> {
  const email = `dx-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Dx${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  const me = await httpJson(port, 'GET', '/api/auth/me', login.setCookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error(`profileId ${tag}`)
  return { tag, email, profileId }
}

type Client = { tag: string; profileId: string; ws: WebSocket; frames: any[]; closed: boolean }
async function connectDevice(port: number, account: Account): Promise<Client> {
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email: account.email, password: PASSWORD })
  if (login.setCookie === null) throw new Error(`login ${account.tag}: ${login.status}`)
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: login.setCookie } })
  const frames: any[] = []
  const client: Client = { tag: account.tag, profileId: account.profileId, ws, frames, closed: false }
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  ws.on('close', () => { client.closed = true })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  await waitFor(`connected ${account.tag}`, () => frames.some((frame) => frame.type === 'connected'), 15_000)
  return client
}
const send = (client: Client, message: Record<string, unknown>): void => { client.ws.send(JSON.stringify(message)) }
const mark = (client: Client): number => client.frames.length
async function until<T>(label: string, client: Client, find: (frames: any[]) => T | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = find(client.frames)
    if (value) return value as T
    if (Date.now() > deadline) throw new Error(`timeout: ${label}; last frames=${JSON.stringify(client.frames.slice(-4)).slice(0, 700)}`)
    await sleep(30)
  }
}

const CREATE_DOMINO = { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'auto', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false }
const OTHER_GAMES: Array<{ label: string; message: Record<string, unknown> }> = [
  { label: 'belot private room', message: { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: false } },
  { label: 'belot matchmaking', message: { type: 'join_matchmaking', stake: 5000 } },
  { label: 'ludo room', message: { type: 'create_ludo_room', stake: 5000, playerCount: 2, manualStart: true } },
  { label: 'svara table', message: { type: 'create_svara_table', requestId: 'x5j-svara', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual' } },
]

/** Изпраща съобщение и връща първия решаващ кадър: общия попъп, грешка или успешния отговор (по подадения предикат). */
async function attempt(client: Client, message: Record<string, unknown>, success: (frame: any) => boolean, label: string): Promise<{ blocked: any | null; ok: any | null; other: any | null }> {
  const from = mark(client)
  send(client, message)
  const frame = await until(label, client, (frames) => frames.slice(from).find((item) => item.type === 'cross_game_commitment_blocked' || success(item) || item.type === 'error' || item.type === 'domino_error' || item.type === 'domino_match_error' || item.type === 'svara_lobby_error' || item.type === 'ludo_error'), 20_000)
  if (frame.type === 'cross_game_commitment_blocked') return { blocked: frame, ok: null, other: null }
  return success(frame) ? { blocked: null, ok: frame, other: null } : { blocked: null, ok: null, other: frame }
}
const isDominoRoom = (frame: any): boolean => frame.type === 'domino_room_updated' || frame.type === 'domino_rooms_list'
const isBelotRoom = (frame: any): boolean => frame.type === 'private_room_updated'
const isLudoRoom = (frame: any): boolean => frame.type === 'ludo_room_updated' || frame.type === 'ludo_rooms_list'
const isSvaraTable = (frame: any): boolean => typeof frame.type === 'string' && frame.type.startsWith('svara_') && !/error/.test(frame.type) && frame.type !== 'svara_tables_list'
const isQueued = (frame: any): boolean => frame.type === 'matchmaking_joined' || frame.type === 'matchmaking_status'

console.log('\ncheckTableCrossGameRealStage5J\n')

const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
let server: RunningServer | null = null
const clients: Client[] = []

try {
  await check('[X0] преградата в репото е затворена; във временното копие е отворена; продукционното свързване не подава шева', async () => {
    const repoGate = readFileSync(join(sourceServerRoot, GATE_FILE), 'utf8')
    assert(repoGate.includes(GATE_CLOSED) && !repoGate.includes(GATE_OPEN), 'the production gate constant is closed in the repository')
    const copyGate = await readFile(join(isolated.serverDir, GATE_FILE), 'utf8')
    assert(copyGate.includes(GATE_OPEN), 'the gate is open only in the isolated copy')
    assert(!/paidMatchesAvailable/.test(readFileSync(join(sourceServerRoot, 'src/index.ts'), 'utf8')), 'index.ts does not pass the seam')
    assert(isolated.root.startsWith(tmpdir()) && !isolated.serverDir.startsWith(sourceServerRoot), 'the server runs from a temporary directory with its own database')
  })

  // ═══ Подготовка: профили, роли, портфейли; после рестарт (ролите/портфейлите се четат при следващия старт) ═══
  let accounts: Record<'dom1' | 'dom2' | 'belot' | 'queue' | 'ludo' | 'svara' | 'free' | 'fz1' | 'fz2', Account>
  {
    const port = await findFreePort()
    server = startServer(isolated, port)
    await waitFor('first start', () => server!.output().includes('server is running'), 120_000)
    configureDirectRegistrationForTest(testDatabaseFile)
    accounts = {
      dom1: await registerAccount(port, 'dom1'), dom2: await registerAccount(port, 'dom2'), belot: await registerAccount(port, 'belot'), queue: await registerAccount(port, 'queue'),
      ludo: await registerAccount(port, 'ludo'), svara: await registerAccount(port, 'svara'), free: await registerAccount(port, 'free'),
      fz1: await registerAccount(port, 'fz1'), fz2: await registerAccount(port, 'fz2'),
    }
    withDb((db) => {
      for (const account of Object.values(accounts)) {
        db.prepare("UPDATE accounts SET role = 'admin' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(account.profileId)
        const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(account.profileId)
        if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(account.profileId)
      }
      try { db.exec(DOMINO_STORE_SCHEMA_SQL) } catch { /* схемата вече е приложена */ }
    })
    await stopGracefully(server)
    server = null
  }

  const port = await findFreePort()
  server = startServer(isolated, port)
  await waitReady(server)
  const dom1 = accounts.dom1

  let d1: Client
  let d2: Client
  let roomId = ''

  await check('[X1] Домино → другите игри: профил в чакалня на Домино е отказан в Белот (частна маса, търсене), „Човече“ и Свара с общия попъп (location domino/waiting_room)', async () => {
    d1 = await connectDevice(port, dom1)
    d2 = await connectDevice(port, accounts.dom2)
    clients.push(d1, d2)
    const created = await attempt(d1, { ...CREATE_DOMINO, requestId: 'x1c' }, isDominoRoom, 'domino table created')
    assert(created.ok !== null, `the Domino table was created (the gate is open only in the isolated copy): ${JSON.stringify(created).slice(0, 400)}`)
    const room = await until('own room id', d1, (frames) => frames.find((frame) => frame.type === 'domino_rooms_list' && frame.ownRoomId) ?? frames.find((frame) => frame.type === 'domino_room_updated' && frame.room?.id))
    roomId = (room.ownRoomId ?? room.room?.id) as string
    assert(typeof roomId === 'string' && roomId.length > 0, 'the table id')
    for (const game of OTHER_GAMES) {
      const result = await attempt(d1, game.message, () => false, `${game.label} refused`)
      assert(result.blocked !== null, `${game.label}: expected the common popup, got ${JSON.stringify(result.other).slice(0, 300)}`)
      assert(result.blocked.location.gameType === 'domino' && result.blocked.location.kind === 'waiting_room' && result.blocked.location.roomId === roomId, `${game.label}: ${JSON.stringify(result.blocked.location)}`)
    }
  })

  await check('[X2] другите игри → Домино: профил в Белот (частна маса и опашка), „Човече“ и Свара не създава и не сяда в маса на Домино; свободен профил — нормално', async () => {
    const cases: Array<{ account: Account; label: string; message: Record<string, unknown>; success: (frame: any) => boolean; game: string }> = [
      { account: accounts.belot, label: 'belot private room', message: OTHER_GAMES[0]!.message, success: isBelotRoom, game: 'belot' },
      { account: accounts.queue, label: 'belot matchmaking', message: OTHER_GAMES[1]!.message, success: isQueued, game: 'belot' },
      { account: accounts.ludo, label: 'ludo room', message: OTHER_GAMES[2]!.message, success: isLudoRoom, game: 'ludo' },
      { account: accounts.svara, label: 'svara table', message: OTHER_GAMES[3]!.message, success: isSvaraTable, game: 'svara' },
    ]
    for (const item of cases) {
      const client = await connectDevice(port, item.account)
      clients.push(client)
      const entered = await attempt(client, item.message, item.success, `${item.label} entered`)
      assert(entered.ok !== null, `${item.label}: the profile entered the game (${JSON.stringify(entered).slice(0, 300)})`)
      // създаване на маса на Домино — отказ с location на другата игра
      const create = await attempt(client, { ...CREATE_DOMINO, requestId: `x2c-${item.game}` }, isDominoRoom, `${item.label}: domino create`)
      assert(create.blocked !== null, `${item.label}: creating a Domino table must be refused (${JSON.stringify(create.other ?? create.ok).slice(0, 300)})`)
      assert(create.blocked.location.gameType === item.game, `${item.label}: location ${JSON.stringify(create.blocked.location)}`)
      // сядане в чужда маса на Домино — отказ
      const join = await attempt(client, { type: 'join_domino_room', requestId: `x2j-${item.game}`, roomId }, isDominoRoom, `${item.label}: domino join`)
      assert(join.blocked !== null && join.blocked.location.gameType === item.game, `${item.label}: joining a Domino table must be refused (${JSON.stringify(join.other ?? join.ok).slice(0, 300)})`)
    }
    assert(withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM domino_match_snapshots').get() as { n: number }).n) === 0, 'no match was created by the refused attempts')
    // свободен профил с роля: създава маса на Домино нормално (после я напуска)
    const free = await connectDevice(port, accounts.free)
    clients.push(free)
    const own = await attempt(free, { ...CREATE_DOMINO, requestId: 'x2free' }, isDominoRoom, 'a free profile creates a Domino table')
    assert(own.ok !== null, `a profile without another commitment is not affected: ${JSON.stringify(own).slice(0, 300)}`)
    const freeRoom = await until('free room id', free, (frames) => frames.find((frame) => frame.type === 'domino_rooms_list' && frame.ownRoomId) ?? frames.find((frame) => frame.type === 'domino_room_updated' && frame.room?.id))
    send(free, { type: 'leave_domino_room', roomId: freeRoom.ownRoomId ?? freeRoom.room.id })
    await sleep(200)
  })

  let matchId = ''
  await check('[X3] активен мач в Домино (реално стартиран): другите игри и нова маса на Домино са отказани (location active_match); мачът не е анулиран', async () => {
    const joined = await attempt(d2, { type: 'join_domino_room', requestId: 'x3j', roomId }, isDominoRoom, 'the second player joins')
    assert(joined.ok !== null, `join: ${JSON.stringify(joined).slice(0, 300)}`)
    await waitFor('the match started and is durable', () => withDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM domino_match_players WHERE commitment = 1 AND profile_id IN (?, ?)").get(dom1.profileId, accounts.dom2.profileId) as { n: number }).n) === 2, 30_000)
    matchId = withDb((db) => (db.prepare('SELECT match_id AS m FROM domino_match_players WHERE profile_id = ? AND commitment = 1').get(dom1.profileId) as { m: string }).m)
    for (const client of [d1, d2]) {
      for (const game of OTHER_GAMES) {
        const result = await attempt(client, game.message, () => false, `${client.tag}: ${game.label} refused during the match`)
        assert(result.blocked !== null && result.blocked.location.gameType === 'domino' && result.blocked.location.kind === 'active_match' && result.blocked.location.matchId === matchId, `${client.tag} ${game.label}: ${JSON.stringify(result.blocked?.location ?? result.other).slice(0, 300)}`)
      }
      const again = await attempt(client, { ...CREATE_DOMINO, requestId: `x3c-${client.tag}` }, isDominoRoom, `${client.tag}: a second Domino table`)
      assert(again.blocked !== null && again.blocked.location.gameType === 'domino' && again.blocked.location.kind === 'active_match', `a second table is refused: ${JSON.stringify(again.blocked?.location ?? again.other ?? again.ok).slice(0, 300)}`)
    }
    const status = withDb((db) => (db.prepare('SELECT match_status AS s FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { s: string }).s)
    assert(status === 'in-progress', `the match was not cancelled by the conflicts: ${status}`)
  })

  await check('[X4] участник, загубил тестовия си достъп по време на мач (нова сесия без роля): Домино отказва достъпа, но другите игри остават отказани; мачът не е анулиран', async () => {
    withDb((db) => { db.prepare("UPDATE accounts SET role = 'player' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(dom1.profileId) })
    const revoked = await connectDevice(port, dom1) // нова сесия вече е без роля
    clients.push(revoked)
    // Етап 5З: без право на Домино (липсва ролята) достъпът е САМО до собствения активен мач; лобито и чужд мач са отказани.
    const own = await attempt(revoked, { type: 'request_domino_match_state', requestId: 'x4a' }, (frame) => frame.type === 'domino_match_state', 'own match state without the right')
    assert(own.ok?.matchId === matchId && own.ok.view.round.viewer.playerId === dom1.profileId, `a participant without the right still gets the state of the own match: ${JSON.stringify(own).slice(0, 300)}`)
    const foreign = await attempt(revoked, { type: 'request_domino_match_state', requestId: 'x4b', matchId: 'some-other-match' }, (frame) => frame.type === 'domino_match_state', 'foreign match without the right')
    assert(foreign.other?.type === 'domino_match_error' && foreign.other.code === 'domino_not_available', `but never another match: ${JSON.stringify(foreign).slice(0, 300)}`)
    const lobby = await attempt(revoked, { ...CREATE_DOMINO, requestId: 'x4c' }, isDominoRoom, 'the lobby without the right')
    assert(lobby.blocked !== null || lobby.other?.code === 'domino_not_available', `the lobby stays closed to a profile without the right: ${JSON.stringify(lobby.other ?? lobby.ok).slice(0, 300)}`)
    for (const game of OTHER_GAMES) {
      const result = await attempt(revoked, game.message, () => false, `revoked: ${game.label}`)
      // Свара сама пази достъпа по роля (тестов достъп) и отказва профил без роля с `forbidden_role` ПРЕДИ проверката за ангажимент — друг, също валиден отказ.
      if (game.label === 'svara table' && result.other?.code === 'forbidden_role') continue
      assert(result.blocked !== null && result.blocked.location.gameType === 'domino' && result.blocked.location.kind === 'active_match' && result.blocked.location.matchId === matchId, `losing the access does not free the profile (${game.label}): ${JSON.stringify(result.blocked?.location ?? result.other).slice(0, 300)}`)
    }
    const status = withDb((db) => (db.prepare('SELECT match_status AS s FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { s: string }).s)
    assert(status === 'in-progress', 'the match was not cancelled')
    assert(withDb((db) => (db.prepare('SELECT commitment AS c FROM domino_match_players WHERE match_id = ? AND profile_id = ?').get(matchId, dom1.profileId) as { c: number }).c) === 1, 'the commitment of the profile that lost access is still in force')
  })

  await check('[X5] след края на мача ангажиментът е свален: профилът (без достъп) вече може да започне друга игра', async () => {
    // Вторият участник (с достъп) напуска → мачът от двама приключва.
    const reply = await attempt(d2, { type: 'submit_domino_command', matchId, requestId: 'x5leave', command: { type: 'leave' } }, (frame) => frame.type === 'domino_command_result' && frame.requestId === 'x5leave', 'the second player leaves')
    assert(reply.ok?.status === 'accepted', `leave: ${JSON.stringify(reply).slice(0, 300)}`)
    await waitFor('the match is finished and the commitments are released', () => withDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1").get(matchId) as { n: number }).n) === 0, 20_000)
    const revoked = [...clients].reverse().find((client) => client.profileId === dom1.profileId && !client.closed)!
    const result = await attempt(revoked, OTHER_GAMES[0]!.message, isBelotRoom, 'a free profile creates a Belot room after the match')
    assert(result.ok !== null, `after the match the profile is free again: ${JSON.stringify(result).slice(0, 300)}`)
  })
  // ═══ Етап 5З (корекция): изключеният флаг забранява само НОВИ маси и мачове — започнатите се възстановяват и довършват; ангажиментът пада само при трайно приключване ═══
  await check('[X6] флагът се изключва при активен мач: след рестарт мачът се възстановява, участниците (без право) играят само него, лобито е затворено, ангажиментът няма срок и пада само при трайното приключване', async () => {
    // активен мач на два нови профила при включен флаг
    const f1 = await connectDevice(port, accounts.fz1)
    const f2 = await connectDevice(port, accounts.fz2)
    clients.push(f1, f2)
    const made = await attempt(f1, { ...CREATE_DOMINO, requestId: 'x6c' }, isDominoRoom, 'x6 table')
    assert(made.ok !== null, 'x6: the table was created')
    const table = await until('x6 room id', f1, (frames) => frames.find((frame) => frame.type === 'domino_rooms_list' && frame.ownRoomId) ?? frames.find((frame) => frame.type === 'domino_room_updated' && frame.room?.id))
    const joined = await attempt(f2, { type: 'join_domino_room', requestId: 'x6j', roomId: table.ownRoomId ?? table.room.id }, isDominoRoom, 'x6 join')
    assert(joined.ok !== null, 'x6: the second player joined')
    await waitFor('x6 match is durable', () => withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM domino_match_players WHERE commitment = 1 AND profile_id IN (?, ?)').get(accounts.fz1.profileId, accounts.fz2.profileId) as { n: number }).n) === 2, 30_000)
    const x6match = withDb((db) => (db.prepare('SELECT match_id AS m FROM domino_match_players WHERE profile_id = ? AND commitment = 1').get(accounts.fz1.profileId) as { m: string }).m)
    for (const client of clients) { try { client.ws.close() } catch { /* затворен */ } }
    clients.length = 0
    await stopGracefully(server!)
    // рестарт с ИЗКЛЮЧЕН флаг: схемата съществува → модулът работи и възстановява мача
    const offPort = await findFreePort()
    server = startServer(isolated, offPort, false)
    await waitReady(server)
    const off1 = await connectDevice(offPort, accounts.fz1)
    const off2 = await connectDevice(offPort, accounts.fz2)
    clients.push(off1, off2)
    // участниците получават известие и състояние на СОБСТВЕНИЯ мач (флагът е изключен)
    const notice = await until('x6 notice with the flag off', off1, (frames) => frames.find((frame) => frame.type === 'domino_active_match'))
    assert(notice.matchId === x6match, 'the recovered match is announced with the flag off')
    const state = await attempt(off1, { type: 'request_domino_match_state', requestId: 'x6s' }, (frame) => frame.type === 'domino_match_state', 'x6 own state')
    assert(state.ok?.matchId === x6match, `the own match state with the flag off: ${JSON.stringify(state).slice(0, 300)}`)
    // нови маси и мачове са забранени; другите игри остават отказани (ангажиментът няма срок)
    const lobby = await attempt(off1, { ...CREATE_DOMINO, requestId: 'x6n' }, isDominoRoom, 'x6 new table')
    assert(lobby.blocked !== null || lobby.other?.code === 'domino_not_available', `no new Domino tables with the flag off: ${JSON.stringify(lobby.other ?? lobby.ok).slice(0, 300)}`)
    withDb((db) => { db.prepare('UPDATE domino_match_snapshots SET updated_at_ms = updated_at_ms - ? WHERE match_id = ?').run(48 * 3_600_000, x6match) })
    const still = await attempt(off1, OTHER_GAMES[0]!.message, isBelotRoom, 'x6 committed with the flag off')
    assert(still.blocked !== null && still.blocked.location.gameType === 'domino' && still.blocked.location.kind === 'active_match' && still.blocked.location.matchId === x6match, `the commitment has no time limit (${JSON.stringify(still.blocked?.location ?? still.other ?? still.ok).slice(0, 300)})`)
    // участниците довършват мача (сега без право): вторият напуска → трайно приключване → ангажиментът пада
    const left = await attempt(off2, { type: 'submit_domino_command', matchId: x6match, requestId: 'x6leave', command: { type: 'leave' } }, (frame) => frame.type === 'domino_command_result' && frame.requestId === 'x6leave', 'x6 leave')
    assert(left.ok?.status === 'accepted', `the match is finished by its participants with the flag off: ${JSON.stringify(left).slice(0, 300)}`)
    await waitFor('x6 durable end', () => withDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1").get(x6match) as { n: number }).n) === 0, 20_000)
    const freed = await attempt(off1, OTHER_GAMES[0]!.message, isBelotRoom, 'x6 released after the end')
    assert(freed.ok !== null, `after the durable end the profile is free (${JSON.stringify(freed.blocked?.location ?? freed.other ?? freed.ok).slice(0, 300)})`)
  })
} catch (error) {
  failed += 1
  console.error('  FAIL  setup:', error instanceof Error ? error.message : String(error))
  if (server !== null) console.error(server.output().slice(-2500))
} finally {
  for (const client of clients) { try { client.ws.close() } catch { /* затворен */ } }
  if (server !== null) { try { await killHard(server) } catch { /* вече спрян */ } }
  await cleanupIsolated(isolated)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

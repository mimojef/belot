/**
 * checkTableStartRealStage5D — Етап 5Д на Домино: PRODUCTION свързването на модула на мачовете върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база, реални процеси). Шевът за платени мачове НЕ се подава
 * никъде (както в production): мач не може да започне през лобито — затова мачът за проверката е записан предварително в ИЗОЛИРАНАТА база (с реалния runtime и хранилище), а сървърът го ВЪЗСТАНОВЯВА.
 *
 * Контролираното спиране се задейства чрез IPC мост към реалния обработчик на SIGTERM (`process.emit('SIGTERM')`): на Windows истински SIGTERM не може да се достави, а обработчикът е същият код.
 *
 *  [R1] флаг ВКЛ., БЕЗ схема на Домино (production без миграция): сървърът е здрав; модулът е „failed“ (open-schema-missing); лобито отказва със същия код; НИТО една таблица на Домино не е създадена; чисто спиране
 *  [R2] схема + записан мач: възстановяването започва СЛЕД като сървърът слуша; мачът е възстановен (ревизия +1); готовност преди първото действие на играч; лобито не е засегнато
 *  [R3] контролирано спиране: маркер stoppedAt върху същата ревизия, отчет complete, излизане с код 0 в ограничено време; рестарт по котвата
 *  [R4] срив (SIGKILL): възстановяване по savedAt без анулиране; мачът остава активен
 *  [R5] флагът ИЗКЛ.: модулът е изключен; базата не се променя; без журнал на модула
 *
 * Пускане: npm run check:domino-start-real-stage5d (от папка server; няколко минути — студени стартирания на реалния сървър).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'
import { createDominoRuntimeWithDependencies } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { TEST_REGISTRATION_SECRET, configureDirectRegistrationForTest, prepareDirectRegistration } from './fixtures/directRegistrationTestEnv.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { seeded } from './dominoTestTable.js'

const PASSWORD = 'DominoStart1!'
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

type Isolated = { root: string; serverDir: string; junctions: string[]; bridge: string }
async function createIsolatedServerRoot(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'domino-start-real-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  for (const folder of ['src', 'dist']) await cp(join(sourceServerRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  // Етап 9А: сценариите R0/R1 доказват „production БЕЗ схема на Домино“; подготвената миграция `…_create_domino_store.sql` затова НЕ се копира в това изолирано копие (самата миграция и реалният старт с нея се доказват
  // в check:domino-cancel-notice-stage9a [9] и check:domino-admin-real-stage9a). Останалите миграции са всички.
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true, filter: (source) => !source.endsWith('_create_domino_store.sql') })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const serverModules = join(serverDir, 'node_modules')
  const rootModules = join(root, 'node_modules')
  await symlink(join(sourceServerRoot, 'node_modules'), serverModules, linkType)
  await symlink(join(sourceServerRoot, '..', 'node_modules'), rootModules, linkType)
  // IPC мост към реалния обработчик на SIGTERM (на Windows сигнал не може да се достави): същият код на спирането, без различен път.
  const bridge = join(root, 'signalBridge.mjs')
  await writeFile(bridge, "process.on('message', (message) => { if (message === 'sigterm') process.emit('SIGTERM') })\n", 'utf8')
  return { root, serverDir, junctions: [serverModules, rootModules], bridge }
}
async function cleanupIsolated(isolated: Isolated): Promise<void> {
  for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt += 1) { try { await rm(isolated.root, { recursive: true, force: true }); return } catch { await sleep(300) } }
}

type RunningServer = { child: ChildProcess; output: () => string; exited: Promise<number | null>; startedAt: number }
function startServer(isolated: Isolated, port: number, dominoFlag: string): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(isolated.bridge).href, join('src', 'index.ts')], {
    cwd: isolated.serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET,
      VOICE_CHAT_ENABLED: '',
      DOMINO_TEST_ENABLED: dominoFlag,
      BELOT_GAME_WORKER_COUNT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => chunks.push(chunk)); child.stderr!.on('data', (chunk: string) => chunks.push(chunk))
  const exited = new Promise<number | null>((resolveExit) => { child.once('exit', (code) => resolveExit(code)) })
  return { child, output: () => chunks.join(''), exited, startedAt: Date.now() }
}
async function waitListening(server: RunningServer): Promise<void> {
  try { await waitFor('server ready', () => server.output().includes('server is running'), 120_000) } catch (error) { console.error(server.output().slice(-3000)); throw error }
}
/** Контролирано спиране през моста; връща кода на излизане и продължителността. */
async function stopGracefully(server: RunningServer, limitMs = 15_000): Promise<{ code: number | null; ms: number }> {
  const from = Date.now()
  server.child.send('sigterm')
  const result = await Promise.race([server.exited, sleep(limitMs).then(() => 'timeout' as const)])
  if (result === 'timeout') { server.child.kill('SIGKILL'); throw new Error(`the server did not stop within ${limitMs} ms\n${server.output().slice(-1500)}`) }
  return { code: result, ms: Date.now() - from }
}
async function killHard(server: RunningServer): Promise<void> {
  server.child.kill('SIGKILL')
  await Promise.race([server.exited, sleep(10_000)])
}

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile)
  try { db.exec('PRAGMA busy_timeout = 5000;'); return fn(db) } finally { db.close() }
}
const dominoTables = (): string[] => withDb((db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'domino_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name))
const snapshotOf = (matchId: string): { revision: number; savedAt: number; stoppedAt: number | null; status: string } => withDb((db) => {
  const row = db.prepare('SELECT revision, match_status AS status, snapshot_json AS json FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; status: string; json: string }
  const parsed = JSON.parse(row.json) as { savedAt: number; stoppedAt: number | null }
  return { revision: row.revision, status: row.status, savedAt: parsed.savedAt, stoppedAt: parsed.stoppedAt }
})

/** Записва активен мач в ИЗОЛИРАНАТА база с реалния runtime и хранилище (като предишен „процес“, който е умрял). */
function seedActiveMatch(matchId: string): void {
  const database = new DatabaseSync(testDatabaseFile, { enableForeignKeyConstraints: true })
  try {
    database.exec(DOMINO_STORE_SCHEMA_SQL)
    let tick = Date.now()
    const store = createDominoMatchStoreForDatabase(database as never, { now: () => (tick += 1), failStop: (error) => { throw error } })
    const clock = new FakeClock(Date.now())
    const scheduler = new FakeScheduler(clock)
    const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3) }, { persistence: store as never, onNotification: () => undefined })
    const started = runtime.startMatch({ matchId, playerIds: ['seed-a', 'seed-b'], turnSeconds: 15, table: { tableId: 'seed-room', creatorProfileId: 'seed-a', entryFee: 5000, settings: {} } })
    if (started.status !== 'started') throw new Error(`seeding failed: ${JSON.stringify(started)}`)
    scheduler.advanceBy(2500)
    runtime.stop()
  } finally { database.close() }
}

async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null; text: string }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  return { status: res.status, body: parsed, setCookie: (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null, text }
}
type Client = { profileId: string; cookie: string; ws: WebSocket; frames: any[] }
async function connectAdmin(port: number, tag: string): Promise<Client> {
  const email = `ds-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Ds${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login0 = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  const me0 = await httpJson(port, 'GET', '/api/auth/me', login0.setCookie)
  const profileId = me0.body?.session?.profile?.profileId as string
  withDb((db) => { db.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run('admin', profileId) })
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  if (login.setCookie === null) throw new Error(`login: ${login.status}`)
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: login.setCookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { profileId, cookie: login.setCookie, ws, frames }
}
async function askLobby(client: Client, message: Record<string, unknown>): Promise<any> {
  const from = client.frames.length
  client.ws.send(JSON.stringify(message))
  await waitFor(`reply to ${String(message.type)}`, () => client.frames.slice(from).some((frame) => ['domino_room_updated', 'domino_error', 'domino_rooms_list'].includes(frame.type)), 15_000)
  return client.frames.slice(from).find((frame) => ['domino_room_updated', 'domino_error', 'domino_rooms_list'].includes(frame.type))
}
const GATE_CREATE = { type: 'create_domino_room', capacity: 2, entryFee: 5000, startMode: 'auto', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false }
const dominoLines = (output: string): string[] => output.split(/\r?\n/).filter((line) => line.includes('[domino-match]'))

console.log('\ncheckTableStartRealStage5D\n')

const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
let server: RunningServer | null = null
const MATCH = 'seed-match-1'
let revisionAfterFirstBoot = 0

try {
  // ═══ R0 (Етап 5З): флагът ИЗКЛ. и БЕЗ схема на Домино — production по подразбиране: останалите игри работят нормално, нищо на Домино не се пипа ═══
  {
    const port = await findFreePort()
    server = startServer(isolated, port, '')
    await waitListening(server)
    configureDirectRegistrationForTest(testDatabaseFile)
    await check('[R0] флаг ИЗКЛ., БЕЗ схема: сървърът е здрав; модулът е изключен (без журнал, без отваряне на хранилище); лобито отказва; нито една таблица на Домино; останалите игри — нормално', async () => {
      await sleep(1500)
      assert(dominoLines(server!.output()).length === 0, `the disabled module logs nothing: ${dominoLines(server!.output()).join(' | ')}`)
      const health = await httpJson(port, 'GET', '/health', null)
      assert(health.status === 200, `health ${health.status}`)
      const admin = await connectAdmin(port, 'a0')
      const reply = await askLobby(admin, { ...GATE_CREATE, requestId: 'r0' })
      assert(reply.type === 'domino_error' && reply.code === 'domino_not_available', `the flag closes new tables: ${JSON.stringify(reply)}`)
      // Белот работи нормално (нито един ангажимент на Домино не го засяга).
      const from = admin.frames.length
      admin.ws.send(JSON.stringify({ type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: false }))
      await waitFor('belot room created', () => admin.frames.slice(from).some((frame) => frame.type === 'private_room_updated' || frame.type === 'cross_game_commitment_blocked'), 15_000)
      assert(admin.frames.slice(from).some((frame) => frame.type === 'private_room_updated') && !admin.frames.slice(from).some((frame) => frame.type === 'cross_game_commitment_blocked'), 'the other games work normally')
      admin.ws.close()
      assert(dominoTables().length === 0, `no Domino table was created: ${dominoTables().join(',')}`)
      const stop = await stopGracefully(server!)
      assert(stop.code === 0, `exit code ${stop.code}`)
    })
    server = null
  }

  // ═══ R1: флаг ВКЛ., без схема ═══
  {
    const port = await findFreePort()
    server = startServer(isolated, port, '1')
    await waitListening(server)
    configureDirectRegistrationForTest(testDatabaseFile)
    await check('[R1] флаг ВКЛ., БЕЗ схема на Домино (production без миграция): сървърът е здрав; модулът е „failed“; лобито отказва със същия код; нито една таблица на Домино; чисто спиране', async () => {
      await waitFor('module failure line', () => dominoLines(server!.output()).some((line) => line.includes('failed code=open-schema-missing')), 20_000)
      assert(dominoLines(server!.output()).filter((line) => line.includes('failed code=')).length === 1, `reported once: ${dominoLines(server!.output()).join(' | ')}`)
      assert(!dominoLines(server!.output()).some((line) => line.includes('readiness=')), 'no recovery ran')
      const health = await httpJson(port, 'GET', '/health', null)
      assert(health.status === 200, `health ${health.status}`)
      const admin = await connectAdmin(port, 'a1')
      const reply = await askLobby(admin, { ...GATE_CREATE, requestId: 'r1' })
      assert(reply.type === 'domino_error' && reply.code === 'domino_paid_matches_unavailable', JSON.stringify(reply))
      admin.ws.close()
      assert(dominoTables().length === 0, `no Domino table was created in the database: ${dominoTables().join(',')}`)
      const stop = await stopGracefully(server!)
      assert(stop.code === 0, `exit code ${stop.code}`)
    })
    server = null
  }

  // ═══ R2: схема + записан мач → възстановяване след listen ═══
  seedActiveMatch(MATCH)
  const seeded0 = snapshotOf(MATCH)
  assert(seeded0.status === 'in-progress' && seeded0.stoppedAt === null, `seeded: ${JSON.stringify(seeded0)}`)
  {
    const port = await findFreePort()
    server = startServer(isolated, port, '1')
    await waitListening(server)
    await check('[R2] схема + записан мач: възстановяването започва СЛЕД като сървърът слуша; мачът е възстановен (ревизия +1); лобито не е засегнато', async () => {
      await waitFor('ready line', () => dominoLines(server!.output()).some((line) => line.includes('readiness=ready')), 30_000)
      const output = server!.output()
      const listenAt = output.indexOf('server is running')
      const readyAt = output.indexOf('[domino-match] readiness=ready')
      assert(listenAt >= 0 && readyAt > listenAt, 'the recovery finished only after the server was listening')
      assert(/readiness=ready matches=1 recovered=1 cancelled=0/.test(output), dominoLines(output).join(' | '))
      const after = snapshotOf(MATCH)
      assert(after.revision === seeded0.revision + 1 && after.status === 'in-progress' && after.savedAt > seeded0.savedAt, `restored state written once: ${JSON.stringify(after)} vs ${JSON.stringify(seeded0)}`)
      revisionAfterFirstBoot = after.revision
      const admin = await connectAdmin(port, 'a2')
      const reply = await askLobby(admin, { ...GATE_CREATE, requestId: 'r2' })
      assert(reply.type === 'domino_error' && reply.code === 'domino_paid_matches_unavailable', `the lobby answers as before: ${JSON.stringify(reply)}`)
      admin.ws.close()
      assert(!/\[domino-(match|lobby|communication)\] failed/.test(output), 'no module error')
    })

    await check('[R3] контролирано спиране: маркер stoppedAt върху същата ревизия; отчет complete; излизане с код 0 в ограничено време', async () => {
      const stop = await stopGracefully(server!)
      assert(stop.code === 0, `exit code ${stop.code}`)
      assert(stop.ms < 8000, `bounded stop: ${stop.ms} ms`)
      const output = server!.output()
      assert(/\[domino-match\] stop status=complete marked=1 skipped=0 active=1 timedOut=false/.test(output), dominoLines(output).join(' | '))
      const marked = snapshotOf(MATCH)
      assert(marked.stoppedAt !== null && marked.stoppedAt >= marked.savedAt && marked.revision === revisionAfterFirstBoot, `marker on the same revision: ${JSON.stringify(marked)}`)
    })
    server = null
  }

  // ═══ рестарт по котвата stoppedAt ═══
  {
    const port = await findFreePort()
    server = startServer(isolated, port, '1')
    await waitListening(server)
    await check('[R3б] рестарт след контролирано спиране: възстановяване по котвата stoppedAt (ревизия +1)', async () => {
      await waitFor('ready line', () => dominoLines(server!.output()).some((line) => line.includes('readiness=ready')), 30_000)
      assert(/readiness=ready matches=1 recovered=1/.test(server!.output()), dominoLines(server!.output()).join(' | '))
      const after = snapshotOf(MATCH)
      assert(after.revision === revisionAfterFirstBoot + 1 && after.stoppedAt === null, `the marker was consumed by the restore: ${JSON.stringify(after)}`)
    })
    // ═══ R4: срив ═══
    await check('[R4] срив (SIGKILL): възстановяване по savedAt без анулиране; мачът остава активен', async () => {
      const before = snapshotOf(MATCH)
      await killHard(server!)
      server = null
      const port2 = await findFreePort()
      server = startServer(isolated, port2, '1')
      await waitListening(server)
      await waitFor('ready line', () => dominoLines(server!.output()).some((line) => line.includes('readiness=ready')), 30_000)
      assert(/readiness=ready matches=1 recovered=1 cancelled=0/.test(server!.output()), dominoLines(server!.output()).join(' | '))
      const after = snapshotOf(MATCH)
      assert(after.status === 'in-progress' && after.revision === before.revision + 1, `restored from savedAt, never cancelled: ${JSON.stringify(after)} vs ${JSON.stringify(before)}`)
      const stop = await stopGracefully(server!)
      assert(stop.code === 0, `exit code ${stop.code}`)
    })
    server = null
  }

  // ═══ R5: флагът ИЗКЛ. ═══
  {
    const port = await findFreePort()
    const before = snapshotOf(MATCH)
    server = startServer(isolated, port, '')
    await waitListening(server)
    await check('[R5] флагът ИЗКЛ., СЪС схема и записан мач (Етап 5З): модулът работи — мачът се възстановява (ревизия +1, не се анулира); лобито е затворено; чисто спиране', async () => {
      await waitFor('ready line with the flag off', () => dominoLines(server!.output()).some((line) => line.includes('readiness=ready')), 30_000)
      assert(/readiness=ready matches=1 recovered=1 cancelled=0/.test(server!.output()), `the started match is recovered regardless of the flag: ${dominoLines(server!.output()).join(' | ')}`)
      const admin = await connectAdmin(port, 'a5')
      const reply = await askLobby(admin, { ...GATE_CREATE, requestId: 'r5' })
      assert(reply.type === 'domino_error' && reply.code === 'domino_not_available', `disabled: the same refusal for everyone: ${JSON.stringify(reply)}`)
      admin.ws.close()
      const stop = await stopGracefully(server!)
      assert(stop.code === 0, `exit code ${stop.code}`)
      const after = snapshotOf(MATCH)
      assert(after.revision === before.revision + 1 && after.status === 'in-progress', `restored (compensated), never cancelled: ${JSON.stringify(after)} vs ${JSON.stringify(before)}`)
    })
    server = null
  }
} catch (error) {
  failed += 1
  console.error('  FAIL  setup:', error instanceof Error ? error.message : String(error))
  if (server !== null) console.error(server.output().slice(-2500))
} finally {
  if (server !== null) { try { await killHard(server) } catch { /* вече спрян */ } }
  await cleanupIsolated(isolated)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

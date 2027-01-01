/**
 * checkTableChannelRealStage5E — Етап 5Е на Домино върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база, реални процеси, реални WebSocket връзки, реалният парсер, маршрутизиране и
 * общите защити в index.ts). Преградата за платени мачове НЕ се отваря: мачовете са записани предварително в ИЗОЛИРАНАТА база (с реалния runtime и хранилище) за ПРОФИЛИТЕ на регистрирани
 * потребители; сървърът ги ВЪЗСТАНОВЯВА. (Обратната посока „другите игри → Домино“ не може да се покаже тук — преградата отказва първа; тя е доказана с изолираната конструкция в check:domino-channel-stage5e.)
 *
 *  [E1] връщане: известие за активен мач по профил при свързване; защитено състояние по заявка (без чужди скрити данни)
 *  [E2] команди: допустима команда от играча на ход е приета и стига до двамата; чужд playerId/без достъп/не-участник — откази; идентичността е само от сесията
 *  [E3] изместена връзка: старата получава session_displaced, командите ѝ се игнорират; новата (друго устройство) работи
 *  [E4] ангажименти: активен мач в Домино отказва Белот (частна маса/търсене), Човече и Свара с общия попъп (location domino); профил без мач не е засегнат; мачът НЕ е анулиран
 *  [E5] рестарт на сървъра (SIGKILL): по профил от ново устройство — известие, състояние; без повторение на старите команди
 *  [E6] непоказани резултати: приключил мач на отсъстващ играч — от друго устройство; потвърждение на играча отделно от outbox
 *  [E7] „Белот като еталон“, Етап 1: отварянето на лобито (списъци на масите/мачовете) подновява известието за активен мач — само domino_active_match, след списъка, с ограничена честота; без мач — нищо
 *
 * Пускане: npm run check:domino-channel-real-stage5e (от папка server; ~3 мин — студени стартирания на реалния сървър).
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

const PASSWORD = 'DominoChannel1!'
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

type Isolated = { root: string; serverDir: string; junctions: string[]; bridge: string }
async function createIsolatedServerRoot(): Promise<Isolated> {
  const root = await mkdtemp(join(tmpdir(), 'domino-channel-real-'))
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
  const bridge = join(root, 'signalBridge.mjs')
  await writeFile(bridge, "process.on('message', (message) => { if (message === 'sigterm') process.emit('SIGTERM') })\n", 'utf8')
  return { root, serverDir, junctions: [serverModules, rootModules], bridge }
}
async function cleanupIsolated(isolated: Isolated): Promise<void> {
  for (const junction of isolated.junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 6; attempt += 1) { try { await rm(isolated.root, { recursive: true, force: true }); return } catch { await sleep(300) } }
}

type RunningServer = { child: ChildProcess; output: () => string; exited: Promise<number | null> }
function startServer(isolated: Isolated, port: number): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(isolated.bridge).href, join('src', 'index.ts')], {
    cwd: isolated.serverDir,
    env: { ...process.env, PORT: String(port), PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET, VOICE_CHAT_ENABLED: '', DOMINO_TEST_ENABLED: '1', SVARA_TEST_ENABLED: '1', BELOT_GAME_WORKER_COUNT: '1' },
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
const snapshotOf = (matchId: string): { revision: number; status: string } => withDb((db) => {
  const row = db.prepare('SELECT revision, match_status AS status FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; status: string }
  return { revision: row.revision, status: row.status }
})

async function httpJson(port: number, method: string, pathname: string, cookie: string | null, body?: unknown): Promise<{ status: number; body: any; setCookie: string | null; text: string }> {
  const res = await fetch(`http://localhost:${port}${pathname}`, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie === null ? {} : { Cookie: cookie }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await res.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  return { status: res.status, body: parsed, setCookie: (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null, text }
}

type Account = { tag: string; email: string; profileId: string }
async function registerAccount(port: number, tag: string): Promise<Account> {
  const email = `dc-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Dc${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  const me = await httpJson(port, 'GET', '/api/auth/me', login.setCookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error(`profileId ${tag}`)
  return { tag, email, profileId }
}

type Client = { tag: string; profileId: string; cookie: string; ws: WebSocket; frames: any[]; closed: boolean }
/** Нова сесия (вход) и нова WebSocket връзка = „ново устройство“. */
async function connectDevice(port: number, account: Account): Promise<Client> {
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email: account.email, password: PASSWORD })
  if (login.setCookie === null) throw new Error(`login ${account.tag}: ${login.status}`)
  const ws = new WebSocket(`ws://localhost:${port}/ws`, { headers: { Cookie: login.setCookie } })
  const frames: any[] = []
  const client: Client = { tag: account.tag, profileId: account.profileId, cookie: login.setCookie, ws, frames, closed: false }
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* игнор */ } })
  ws.on('close', () => { client.closed = true })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  await waitFor(`connected ${account.tag}`, () => frames.some((frame) => frame.type === 'connected'), 15_000)
  return client
}
const send = (client: Client, message: Record<string, unknown>): void => { client.ws.send(JSON.stringify(message)) }
async function until<T>(label: string, client: Client, find: (frames: any[]) => T | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = find(client.frames)
    if (value) return value as T
    if (Date.now() > deadline) throw new Error(`timeout: ${label}; last frames=${JSON.stringify(client.frames.slice(-4)).slice(0, 700)}`)
    await sleep(30)
  }
}
const lastOf = (frames: any[], type: string): any | undefined => [...frames].reverse().find((frame) => frame.type === type)
const mark = (client: Client): number => client.frames.length
async function askMatch(client: Client, message: Record<string, unknown>, type: string, requestId: string): Promise<any> {
  const from = mark(client)
  send(client, { ...message, requestId })
  return until(`${type} for ${requestId}`, client, (frames) => frames.slice(from).find((frame) => frame.type === type && frame.requestId === requestId))
}

/** Допустима команда на играча от защитения му изглед. */
function legalCommand(view: any): Record<string, unknown> | null {
  const round = view.round
  if (round.own === null || round.turn === null || round.currentPlayerId !== round.viewer.playerId) return null
  const base = { roundNo: round.turn.roundNo, turnSeq: round.turn.turnSeq, step: round.turn.step }
  const move = round.own.actions.moves[0]
  if (move !== undefined) return move.end === 'root' ? { type: 'place', ...base, tile: move.tile } : { type: 'place', ...base, tile: move.tile, end: move.end }
  const draw = round.own.actions.draw
  return draw !== null ? { type: 'draw', ...base, slotId: draw.slotIds[0] } : null
}

/** Записва мач в ИЗОЛИРАНАТА база с реалния runtime и хранилище (като предишен „процес“); при `finish` го играе до край. */
function seedMatch(matchId: string, playerIds: string[], options: { finish?: boolean; turnSeconds?: 5 | 30 } = {}): void {
  const database = new DatabaseSync(testDatabaseFile, { enableForeignKeyConstraints: true })
  try {
    database.exec(DOMINO_STORE_SCHEMA_SQL)
  } catch { /* схемата вече е приложена */ }
  try {
    let tick = Date.now()
    const store = createDominoMatchStoreForDatabase(database as never, { now: () => (tick += 1), failStop: (error) => { throw error } })
    const clock = new FakeClock(Date.now())
    const scheduler = new FakeScheduler(clock)
    const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(11), seedSource: seeded(12), seatRandom: seeded(13) }, { persistence: store as never, onNotification: () => undefined })
    const started = runtime.startMatch({ matchId, playerIds, turnSeconds: options.turnSeconds ?? 30, table: { tableId: `room-${matchId}`, creatorProfileId: playerIds[0], entryFee: 5000, settings: {} } })
    if (started.status !== 'started') throw new Error(`seeding failed: ${JSON.stringify(started)}`)
    if (options.finish === true) {
      for (let i = 0; i < 20_000 && runtime.getMatchInfo(matchId)?.lifecycle !== 'finished'; i += 1) scheduler.advanceBy(1000)
      if (runtime.getMatchInfo(matchId)?.lifecycle !== 'finished') throw new Error('the seeded match did not finish')
    } else {
      scheduler.advanceBy(2500) // раздаването е минало: играчът на ход може да действа
    }
    runtime.stop()
  } finally { database.close() }
}

console.log('\ncheckTableChannelRealStage5E\n')

const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
let server: RunningServer | null = null
const clients: Client[] = []
const ACTIVE = 'seed-active-1'
const FINISHED = 'seed-finished-1'

try {
  // ═══ Подготовка: създава се базата, регистрират се профилите; после сървърът се спира, схемата и мачовете се записват за ТЕХНИТЕ профили ═══
  let accounts: Record<'a1' | 'a2' | 'a3' | 'a4' | 'plain' | 'free', Account>
  {
    const port = await findFreePort()
    server = startServer(isolated, port)
    await waitFor('first start', () => server!.output().includes('server is running'), 120_000)
    configureDirectRegistrationForTest(testDatabaseFile)
    accounts = {
      a1: await registerAccount(port, 'a1'), a2: await registerAccount(port, 'a2'), a3: await registerAccount(port, 'a3'), a4: await registerAccount(port, 'a4'),
      plain: await registerAccount(port, 'plain'), free: await registerAccount(port, 'free'),
    }
    withDb((db) => {
      const role = (account: Account, value: string): void => { db.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run(value, account.profileId) }
      for (const account of [accounts.a1, accounts.a2, accounts.a3, accounts.a4, accounts.free]) role(account, 'admin')
      for (const account of Object.values(accounts)) {
        const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(account.profileId)
        if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(account.profileId)
      }
    })
    await stopGracefully(server)
    server = null
    seedMatch(ACTIVE, [accounts.a1.profileId, accounts.a2.profileId], { turnSeconds: 30 })
    seedMatch(FINISHED, [accounts.a3.profileId, accounts.a4.profileId], { finish: true, turnSeconds: 5 })
  }

  // ═══ Сървърът възстановява мачовете ═══
  let port = await findFreePort()
  server = startServer(isolated, port)
  await waitReady(server)
  const a1 = accounts.a1
  const a2 = accounts.a2
  let c1: Client
  let c2: Client

  await check('[E1] връщане: известие за активен мач по профил при свързване; защитено състояние по заявка (без чужди скрити данни)', async () => {
    c1 = await connectDevice(port, a1)
    c2 = await connectDevice(port, a2)
    clients.push(c1, c2)
    for (const client of [c1, c2]) {
      const notice = await until(`active match notice ${client.tag}`, client, (frames) => frames.find((frame) => frame.type === 'domino_active_match'))
      assert(notice.matchId === ACTIVE && notice.botControlled === false, `notice: ${JSON.stringify(notice)}`)
    }
    const stateReply = await askMatch(c1, { type: 'request_domino_match_state' }, 'domino_match_state', 'e1a')
    assert(stateReply.cause === 'request' && stateReply.resync === true && stateReply.matchId === ACTIVE, JSON.stringify(stateReply).slice(0, 300))
    assert(stateReply.view.round.viewer.playerId === a1.profileId && stateReply.view.round.own.hand.length === 7, 'own hand only')
    const text = JSON.stringify(stateReply)
    for (const forbidden of ['"hands"', '"boneyard"', '"botSeed"', '"seed"', '"playerOrder"']) assert(!text.includes(forbidden), `no internal state: ${forbidden}`)
    for (const player of stateReply.view.round.players) assert(Object.keys(player).sort().join() === 'handCount,playerId', 'only counts for the players')
    const none = await askMatch(await (async () => { const free = await connectDevice(port, accounts.free); clients.push(free); return free })(), { type: 'request_domino_match_state' }, 'domino_match_none', 'e1b')
    assert(none.type === 'domino_match_none', 'a profile without a match gets domino_match_none')
  })

  await check('[E2] команди: допустима команда е приета и стига до двамата; чужд playerId, без достъп и не-участник — откази; идентичността е само от сесията', async () => {
    // Играч на ход.
    const view1 = (await askMatch(c1, { type: 'request_domino_match_state' }, 'domino_match_state', 'e2a')).view
    const mover = view1.round.currentPlayerId === a1.profileId ? c1 : c2
    const other = mover === c1 ? c2 : c1
    const moverView = (await askMatch(mover, { type: 'request_domino_match_state' }, 'domino_match_state', 'e2b')).view
    const command = legalCommand(moverView)
    assert(command !== null, `the player on turn has an action: ${JSON.stringify(moverView.round.turn)}`)
    // Чужд playerId → откази (двигателят: actor-mismatch).
    const forged = await askMatch(other, { type: 'submit_domino_command', matchId: ACTIVE, command: { ...command, playerId: mover.profileId } }, 'domino_command_result', 'e2c')
    assert(forged.status === 'rejected' && forged.reason === 'actor-mismatch', JSON.stringify(forged))
    // Не-участник с роля → not-participant.
    const staff = await connectDevice(port, accounts.free)
    clients.push(staff)
    const stranger = await askMatch(staff, { type: 'submit_domino_command', matchId: ACTIVE, command }, 'domino_command_result', 'e2d')
    assert(stranger.status === 'rejected' && stranger.reason === 'not-participant', JSON.stringify(stranger))
    const strangerState = await askMatch(staff, { type: 'request_domino_match_state', matchId: ACTIVE }, 'domino_match_error', 'e2e')
    assert(strangerState.code === 'not_a_participant', JSON.stringify(strangerState))
    // Профил без роля → един и същ отказ.
    const plain = await connectDevice(port, accounts.plain)
    clients.push(plain)
    const noAccess = await askMatch(plain, { type: 'submit_domino_command', matchId: ACTIVE, command }, 'domino_match_error', 'e2f')
    assert(noAccess.code === 'domino_not_available', JSON.stringify(noAccess))
    // Невалидна форма (непознат ключ) → типизиран отказ, нищо не се променя.
    const bad = await askMatch(mover, { type: 'submit_domino_command', matchId: ACTIVE, command, profileId: other.profileId }, 'domino_match_error', 'e2g')
    assert(bad.code === 'invalid_input', JSON.stringify(bad))
    const before = snapshotOf(ACTIVE)
    // Допустимата команда — приета; и двамата получават новото състояние.
    const fromOther = mark(other)
    const accepted = await askMatch(mover, { type: 'submit_domino_command', matchId: ACTIVE, command }, 'domino_command_result', 'e2h')
    assert(accepted.status === 'accepted' && accepted.revision > before.revision, JSON.stringify(accepted))
    const update = await until('update to the other player', other, (frames) => frames.slice(fromOther).find((frame) => frame.type === 'domino_match_state' && frame.cause === 'update' && frame.revision >= accepted.revision))
    assert(update.view.round.viewer.playerId === other.profileId && update.view.round.own.hand.length === 7, 'the other player sees only their own hand')
    assert(snapshotOf(ACTIVE).revision >= accepted.revision, 'the move is durable')
  })

  await check('[E3] изместена връзка: старата получава session_displaced и командите ѝ се игнорират; новата (друго устройство) работи', async () => {
    const old = c1
    const device2 = await connectDevice(port, a1) // нова сесия и нова връзка на същия профил
    clients.push(device2)
    await until('displacement notice', old, (frames) => frames.find((frame) => frame.type === 'session_displaced'))
    await waitFor('old socket closed', () => old.closed, 10_000)
    const revision = snapshotOf(ACTIVE).revision
    const notice = await until('notice on the new device', device2, (frames) => frames.find((frame) => frame.type === 'domino_active_match'))
    assert(notice.matchId === ACTIVE, 'the new device is told about the active match')
    const state = await askMatch(device2, { type: 'request_domino_match_state' }, 'domino_match_state', 'e3a')
    assert(state.view.round.viewer.playerId === a1.profileId, 'the same profile, the new device')
    // Командата от старата (затворена/изместена) връзка не стига; нищо не се променя.
    try { send(old, { type: 'request_domino_match_state', requestId: 'stale' }) } catch { /* сокетът е затворен */ }
    await sleep(400)
    assert(!old.frames.some((frame) => frame.requestId === 'stale'), 'the displaced connection got no answer')
    assert(snapshotOf(ACTIVE).revision >= revision, 'nothing was changed by the displaced connection')
    c1 = device2
  })

  await check('[E4] ангажименти: активният мач в Домино отказва Белот, Човече и Свара с общия попъп (location domino); профил без мач не е засегнат; мачът НЕ е анулиран', async () => {
    const expectBlocked = async (label: string, message: Record<string, unknown>): Promise<void> => {
      const from = mark(c1)
      send(c1, message)
      const blocked = await until(`${label} blocked`, c1, (frames) => frames.slice(from).find((frame) => frame.type === 'cross_game_commitment_blocked'), 15_000)
      assert(blocked.location.gameType === 'domino' && blocked.location.kind === 'active_match' && blocked.location.matchId === ACTIVE, `${label}: ${JSON.stringify(blocked.location)}`)
    }
    await expectBlocked('belot private room', { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: false })
    await expectBlocked('belot matchmaking', { type: 'join_matchmaking', stake: 5000 })
    await expectBlocked('ludo room', { type: 'create_ludo_room', stake: 5000, playerCount: 2, manualStart: true })
    await expectBlocked('svara table', { type: 'create_svara_table', requestId: 'e4svara', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    // Свободен профил (същата роля): частна маса в Белот се създава нормално.
    const free = [...clients].reverse().find((client) => client.tag === 'free' && !client.closed)!
    const from = mark(free)
    send(free, { type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, voiceEnabled: false })
    const created = await until('free profile creates a belot room', free, (frames) => frames.slice(from).find((frame) => frame.type === 'private_room_updated' || frame.type === 'cross_game_commitment_blocked' || frame.type === 'error'))
    assert(created.type === 'private_room_updated', `a profile without a Domino commitment is not affected: ${JSON.stringify(created).slice(0, 300)}`)
    // Мачът не е анулиран заради конфликта.
    const snapshot = snapshotOf(ACTIVE)
    assert(snapshot.status === 'in-progress', `the active match was not cancelled: ${JSON.stringify(snapshot)}`)
    assert(withDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1").get(ACTIVE) as { n: number }).n) === 2, 'both participants still have the active commitment')
  })

  await check('[E5] рестарт на сървъра (SIGKILL): по профил от ново устройство — известие и състояние; без повторение на старите команди', async () => {
    const before = snapshotOf(ACTIVE)
    for (const client of clients) { try { client.ws.close() } catch { /* затворен */ } }
    clients.length = 0
    await killHard(server!)
    port = await findFreePort()
    server = startServer(isolated, port)
    await waitReady(server)
    const after = snapshotOf(ACTIVE)
    assert(after.status === 'in-progress' && after.revision === before.revision + 1, `the restart restored the match once (compensated), nothing replayed: ${JSON.stringify(after)} vs ${JSON.stringify(before)}`)
    const device = await connectDevice(port, a2) // нова сесия, ново устройство, след рестарт
    clients.push(device)
    const notice = await until('notice after the restart', device, (frames) => frames.find((frame) => frame.type === 'domino_active_match'))
    assert(notice.matchId === ACTIVE, 'found by profile after the restart')
    const state = await askMatch(device, { type: 'request_domino_match_state' }, 'domino_match_state', 'e5a')
    assert(state.view.round.viewer.playerId === a2.profileId && state.matchId === ACTIVE, 'the protected state of the restored match')
    assert(snapshotOf(ACTIVE).revision === after.revision, 'reconnecting and asking for the state changed nothing')
    c2 = device
  })

  await check('[E6] непоказани резултати: приключил мач на играч, който не е онлайн — от друго устройство; потвърждение на играча отделно от outbox', async () => {
    const a3 = accounts.a3
    const device = await connectDevice(port, a3)
    clients.push(device)
    const pushed = await until('unseen results on connect', device, (frames) => frames.find((frame) => frame.type === 'domino_results' && frame.results.length > 0))
    assert(pushed.results[0].matchId === FINISHED && typeof pushed.results[0].winnerProfileId === 'string', JSON.stringify(pushed.results))
    assert(!device.frames.some((frame) => frame.type === 'domino_active_match'), 'a finished match is not an active commitment')
    const listed = await askMatch(device, { type: 'request_domino_results' }, 'domino_results', 'e6a')
    assert(listed.results.length === 1, 'the same list on request')
    const acked = await askMatch(device, { type: 'acknowledge_domino_result', matchId: FINISHED }, 'domino_result_acknowledged', 'e6b')
    assert(acked.status === 'marked', JSON.stringify(acked))
    const again = await askMatch(device, { type: 'acknowledge_domino_result', matchId: FINISHED }, 'domino_result_acknowledged', 'e6c')
    assert(again.status === 'already-seen', JSON.stringify(again))
    // Друго устройство след потвърждението: няма нищо за показване; на другия играч (a4) още има.
    const second = await connectDevice(port, a3)
    clients.push(second)
    const empty = await askMatch(second, { type: 'request_domino_results' }, 'domino_results', 'e6d')
    assert(empty.results.length === 0, 'acknowledged on one device → nothing to show on another')
    const other = await connectDevice(port, accounts.a4)
    clients.push(other)
    const stillThere = await askMatch(other, { type: 'request_domino_results' }, 'domino_results', 'e6e')
    assert(stillThere.results.length === 1, 'the other participant’s result is independent')
    const outbox = withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ? AND delivered_at_ms IS NULL').get(FINISHED) as { n: number })
    assert(outbox.n >= 1, 'the financial outbox event is still undelivered — the player’s acknowledgement is separate')
  })

  await check('[E7] „Белот като еталон“ Етап 1: отварянето на лобито подновява известието за активен мач (само domino_active_match, след списъка, с ограничена честота); профил без мач — нищо', async () => {
    const device = c2 // a2: свързан след рестарта, участник в ACTIVE
    const countActive = (from: number): number => device.frames.slice(from).filter((frame) => frame.type === 'domino_active_match').length
    // Първата заявка на лобито: списъкът, после известието (по профил от трайното хранилище).
    const from = mark(device)
    send(device, { type: 'request_domino_games_list', requestId: 'e7a' })
    const renewed = await until('renewed notice after the games list', device, (frames) => frames.slice(from).find((frame) => frame.type === 'domino_active_match'))
    assert(renewed.matchId === ACTIVE && renewed.botControlled === false, JSON.stringify(renewed))
    const slice = device.frames.slice(from)
    const listAt = slice.findIndex((frame) => frame.type === 'domino_games_list')
    const noticeAt = slice.findIndex((frame) => frame.type === 'domino_active_match')
    assert(listAt >= 0 && listAt < noticeAt, `the list is answered first, the notice follows: ${slice.map((frame) => frame.type).join(',')}`)
    assert(!slice.some((frame) => frame.type === 'domino_results' || frame.type === 'domino_cancellations' || frame.type === 'domino_match_none'), 'only the active-match notice is renewed')
    // Втора заявка веднага (каквато и да е от двете): ограничена честота — без ново известие.
    send(device, { type: 'request_domino_rooms_list', requestId: 'e7b' })
    await until('rooms list answered', device, (frames) => frames.slice(from).find((frame) => frame.type === 'domino_rooms_list' && frame.requestId === 'e7b'))
    await sleep(500)
    assert(countActive(from) === 1, `no second notice inside the interval: ${countActive(from)}`)
    // След интервала — ново известие (идемпотентно за клиента: един и същ matchId).
    await sleep(2_100)
    const again = mark(device)
    send(device, { type: 'request_domino_rooms_list', requestId: 'e7c' })
    const second = await until('notice after the interval', device, (frames) => frames.slice(again).find((frame) => frame.type === 'domino_active_match'))
    assert(second.matchId === ACTIVE, JSON.stringify(second))
    // Профил без мач (същата роля): списъкът идва, известие и „няма мач“ — не.
    const free = await connectDevice(port, accounts.free)
    clients.push(free)
    const freeFrom = mark(free)
    send(free, { type: 'request_domino_games_list', requestId: 'e7d' })
    await until('games list for a profile without a match', free, (frames) => frames.slice(freeFrom).find((frame) => frame.type === 'domino_games_list'))
    await sleep(500)
    assert(!free.frames.some((frame) => frame.type === 'domino_active_match' || frame.type === 'domino_match_none'), 'a profile without a match gets neither a notice nor "none"')
    // Обвързването не е докоснато от заявките на лобито.
    assert(snapshotOf(ACTIVE).status === 'in-progress', 'the match is untouched')
    assert(withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1').get(ACTIVE) as { n: number }).n) === 2, 'both commitments remain')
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

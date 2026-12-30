/**
 * checkDominoGiftsReal — подаръците между играчите в Домино върху РЕАЛНИЯ сървър (изолирано копие, нова синтетична база, реални процеси, реални WebSocket връзки, реалният парсер, маршрутизиране и общата
 * услуга за подаръци в index.ts). Мачовете са записани предварително в ИЗОЛИРАНАТА база (реалният runtime и хранилище) за ПРОФИЛИТЕ на регистрирани потребители; сървърът ги ВЪЗСТАНОВЯВА (както в
 * checkTableChannelRealStage5E). Тестовият подарък е записан директно в общия каталог `gift_items` (нула отделен каталог за Домино).
 *
 *  [G1] успех при 4 играча: точно едно удържане (цената от каталога), ред в `gift_item_transactions` (context „domino“, room_id = мачът), `domino_gift_sent` до ВСИЧКИ четирима и до никой от другия мач; отговор с новия баланс
 *  [G2] без двойно таксуване: същият requestId → `isReplay`, баланс и ред непроменени, нов `domino_gift_sent` няма; нов requestId → второ удържане; едновременни заявки с един requestId → един ред
 *  [G3] откази без удържане: себе си, не-участник, профил без роля, чужд мач, недостатъчен баланс, блокиран в двете посоки, неизвестен подарък, невалидна форма — баланс/редове/съобщения непроменени
 *  [G4] reconnect: ново устройство + заявка за състояние → `domino_active_gifts` с подаръка (без нов полет)
 *  [G5] играта не се прекъсва: ревизията на мача и снапшотът не се променят от подаръците; допустим ход след тях е приет и стига до всички; по два играча — същото
 *
 * Пускане: npm run check:domino-gifts-real (от папка server; ~3 мин — студени стартирания на реалния сървър).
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

const PASSWORD = 'DominoGifts1!'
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
  const root = await mkdtemp(join(tmpdir(), 'domino-gifts-real-'))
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

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(testDatabaseFile)
  try { db.exec('PRAGMA busy_timeout = 5000;'); return fn(db) } finally { db.close() }
}
const snapshotOf = (matchId: string): { revision: number; status: string } => withDb((db) => {
  const row = db.prepare('SELECT revision, match_status AS status FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; status: string }
  return { revision: row.revision, status: row.status }
})
const balanceOf = (profileId: string): number => withDb((db) => (db.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b ?? 0)
const setBalance = (profileId: string, amount: number): void => withDb((db) => { db.prepare('UPDATE profile_wallets SET yellow_coins_balance = ? WHERE profile_id = ?').run(amount, profileId) })
type Tx = { request_id: string; context: string; room_id: string | null; charged_price: number; sender_profile_id: string; recipient_profile_id: string }
const transactions = (): Tx[] => withDb((db) => db.prepare('SELECT request_id, context, room_id, charged_price, sender_profile_id, recipient_profile_id FROM gift_item_transactions ORDER BY rowid').all().map((row) => ({ ...row })) as Tx[])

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
  const email = `dg-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await httpJson(port, 'POST', '/api/auth/register', null, { email, password: PASSWORD, displayName: `Dg${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  const login = await httpJson(port, 'POST', '/api/auth/login', null, { email, password: PASSWORD })
  const me = await httpJson(port, 'GET', '/api/auth/me', login.setCookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error(`profileId ${tag}`)
  return { tag, email, profileId }
}

type Client = { tag: string; profileId: string; cookie: string; ws: WebSocket; frames: any[]; closed: boolean }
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
const mark = (client: Client): number => client.frames.length
async function askMatch(client: Client, message: Record<string, unknown>, type: string, requestId: string): Promise<any> {
  const from = mark(client)
  send(client, { ...message, requestId })
  return until(`${type} for ${requestId}`, client, (frames) => frames.slice(from).find((frame) => frame.type === type && frame.requestId === requestId))
}
const framesOf = (client: Client, type: string, from = 0): any[] => client.frames.slice(from).filter((frame) => frame.type === type)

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

function seedMatch(matchId: string, playerIds: string[]): void {
  const database = new DatabaseSync(testDatabaseFile, { enableForeignKeyConstraints: true })
  try { database.exec(DOMINO_STORE_SCHEMA_SQL) } catch { /* схемата вече е приложена */ }
  try {
    let tick = Date.now()
    const store = createDominoMatchStoreForDatabase(database as never, { now: () => (tick += 1), failStop: (error) => { throw error } })
    const clock = new FakeClock(Date.now())
    const scheduler = new FakeScheduler(clock)
    const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(11), seedSource: seeded(12), seatRandom: seeded(13) }, { persistence: store as never, onNotification: () => undefined })
    const started = runtime.startMatch({ matchId, playerIds, turnSeconds: 30, table: { tableId: `room-${matchId}`, creatorProfileId: playerIds[0], entryFee: 5000, settings: {} } })
    if (started.status !== 'started') throw new Error(`seeding failed: ${JSON.stringify(started)}`)
    scheduler.advanceBy(2500) // раздаването е минало: играчът на ход може да действа
    runtime.stop()
  } finally { database.close() }
}

console.log('\ncheckDominoGiftsReal\n')

const isolated = await createIsolatedServerRoot()
testDatabaseFile = join(isolated.serverDir, 'database', 'data', 'belot-v2.sqlite')
let server: RunningServer | null = null
const clients: Client[] = []
const FOUR = 'seed-gift-four'
const TWO = 'seed-gift-two'
const GIFT_ID = 'dg-gift-cup'
const GIFT_PRICE = 3000
const START_BALANCE = 100_000

try {
  // ═══ Подготовка: профили, роли, баланси, подарък в общия каталог; после сървърът се спира и мачовете се записват за техните профили ═══
  let accounts: Record<'p1' | 'p2' | 'p3' | 'p4' | 'q1' | 'q2' | 'stranger' | 'plain', Account>
  {
    const port = await findFreePort()
    server = startServer(isolated, port)
    await waitFor('first start', () => server!.output().includes('server is running'), 120_000)
    configureDirectRegistrationForTest(testDatabaseFile)
    accounts = {
      p1: await registerAccount(port, 'p1'), p2: await registerAccount(port, 'p2'), p3: await registerAccount(port, 'p3'), p4: await registerAccount(port, 'p4'),
      q1: await registerAccount(port, 'q1'), q2: await registerAccount(port, 'q2'), stranger: await registerAccount(port, 'stranger'), plain: await registerAccount(port, 'plain'),
    }
    withDb((db) => {
      const role = (account: Account, value: string): void => { db.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run(value, account.profileId) }
      for (const account of [accounts.p1, accounts.p2, accounts.p3, accounts.p4, accounts.q1, accounts.q2, accounts.stranger]) role(account, 'admin')
      for (const account of Object.values(accounts)) {
        const changed = db.prepare('UPDATE profile_wallets SET yellow_coins_balance = ? WHERE profile_id = ?').run(START_BALANCE, account.profileId)
        if (Number(changed.changes) === 0) db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(account.profileId, START_BALANCE)
      }
      db.prepare('INSERT INTO gift_items (gift_item_id, name, image_url, price, is_active, sort_order) VALUES (?, ?, ?, ?, 1, 0)').run(GIFT_ID, 'Купа', '/uploads/gifts/dg-cup.png', GIFT_PRICE)
    })
    await stopGracefully(server)
    server = null
    seedMatch(FOUR, [accounts.p1.profileId, accounts.p2.profileId, accounts.p3.profileId, accounts.p4.profileId])
    seedMatch(TWO, [accounts.q1.profileId, accounts.q2.profileId])
  }

  // ═══ Сървърът възстановява мачовете ═══
  const port = await findFreePort()
  server = startServer(isolated, port)
  await waitReady(server)
  const { p1, p2, p3, p4, q1, q2 } = accounts
  const [c1, c2, c3, c4, d1, d2] = await Promise.all([p1, p2, p3, p4, q1, q2].map((account) => connectDevice(port, account)))
  clients.push(c1!, c2!, c3!, c4!, d1!, d2!)
  for (const client of [c1!, c2!, c3!, c4!, d1!, d2!]) await until(`active match notice ${client.tag}`, client, (frames) => frames.find((frame) => frame.type === 'domino_active_match'))
  const gift = (client: Client, recipient: Account, requestId: string, extra: Record<string, unknown> = {}): Promise<any> =>
    askMatch(client, { type: 'send_domino_gift', matchId: FOUR, recipientProfileId: recipient.profileId, giftItemId: GIFT_ID, ...extra }, 'domino_gift_send_result', requestId)
  const snapshotBefore = snapshotOf(FOUR)
  let p4Device: Client | null = null // след G4 живата връзка на p4 е новото устройство (то измества старото)
  const txBefore = transactions().length

  await check('[G1] успех при 4 играча: едно удържане по цената от каталога, ред в леджъра (context „domino“, room_id = мачът), domino_gift_sent до четиримата и до никой от другия мач', async () => {
    const marks = [c1!, c2!, c3!, c4!, d1!, d2!].map(mark)
    const result = await gift(c1!, p4, 'g1-a')
    assert(result.ok === true && result.matchId === FOUR && result.isReplay === false && result.chargedPrice === GIFT_PRICE, JSON.stringify(result))
    assert(result.senderBalanceAfter === START_BALANCE - GIFT_PRICE, `новият баланс: ${result.senderBalanceAfter}`)
    assert(balanceOf(p1.profileId) === START_BALANCE - GIFT_PRICE, 'баланса в базата: едно удържане')
    assert(balanceOf(p4.profileId) === START_BALANCE && balanceOf(p2.profileId) === START_BALANCE, 'получателят и останалите са без промяна')
    const rows = transactions().slice(txBefore)
    assert(rows.length === 1 && rows[0]!.context === 'domino' && rows[0]!.room_id === FOUR && rows[0]!.charged_price === GIFT_PRICE && rows[0]!.request_id === 'g1-a' && rows[0]!.sender_profile_id === p1.profileId && rows[0]!.recipient_profile_id === p4.profileId, JSON.stringify(rows))
    for (const [index, client] of [c1!, c2!, c3!, c4!].entries()) {
      const sent = await until(`domino_gift_sent ${client.tag}`, client, (frames) => frames.slice(marks[index]!).find((frame) => frame.type === 'domino_gift_sent'))
      assert(sent.matchId === FOUR && sent.senderProfileId === p1.profileId && sent.recipientProfileId === p4.profileId && sent.giftItemId === GIFT_ID && sent.transactionId === result.transactionId, `${client.tag}: ${JSON.stringify(sent)}`)
      assert(Date.parse(sent.expiresAt) - Date.parse(sent.sentAt) === 60_000, 'подаръкът върху аватара е за 60 s')
    }
    await sleep(300)
    for (const [index, client] of [d1!, d2!].entries()) assert(framesOf(client, 'domino_gift_sent', marks[4 + index]!).length === 0, `${client.tag} (друг мач) не получава подаръка`)
    // Публичните полета: без баланс/цена/чужди идентичности.
    const text = JSON.stringify(framesOf(c2!, 'domino_gift_sent', marks[1]!)[0])
    for (const forbidden of ['balance', 'chargedPrice', 'requestId', 'email']) assert(!text.includes(forbidden), `публичното съобщение не съдържа ${forbidden}`)
  })

  await check('[G2] без двойно таксуване: същият requestId → isReplay без ново удържане/ред/полет; нов requestId → второ удържане; едновременни заявки с един requestId → един ред', async () => {
    const afterFirst = balanceOf(p1.profileId)
    const marks = [c1!, c2!, c4!].map(mark)
    const replay = await gift(c1!, p4, 'g1-a')
    assert(replay.ok === true && replay.isReplay === true && replay.chargedPrice === GIFT_PRICE, JSON.stringify(replay))
    assert(balanceOf(p1.profileId) === afterFirst && transactions().length === txBefore + 1, 'повторът не удържа и не добавя ред')
    await sleep(300)
    for (const [index, client] of [c1!, c2!, c4!].entries()) assert(framesOf(client, 'domino_gift_sent', marks[index]!).length === 0, `${client.tag}: без втори полет при повтор`)
    // Нов requestId → ново удържане.
    const second = await gift(c1!, p3, 'g2-b')
    assert(second.ok === true && second.isReplay === false && balanceOf(p1.profileId) === afterFirst - GIFT_PRICE && transactions().length === txBefore + 2, JSON.stringify(second))
    // Едновременни заявки с един requestId (двойно натискане/повторна доставка): един ред, едно удържане.
    const before = balanceOf(p2.profileId)
    const fromA = mark(c2!)
    const fromRace = mark(c2!)
    for (let i = 0; i < 3; i += 1) send(c2!, { type: 'send_domino_gift', matchId: FOUR, recipientProfileId: p1.profileId, giftItemId: GIFT_ID, requestId: 'g2-race' })
    const results = await until('три отговора за g2-race', c2!, (frames) => { const found = frames.slice(fromRace).filter((frame) => frame.type === 'domino_gift_send_result' && frame.requestId === 'g2-race'); return found.length >= 3 ? found : undefined })
    assert(results.every((result) => result.ok === true), JSON.stringify(results))
    assert(results.filter((result) => result.isReplay === false).length === 1, `точно една оригинална обработка: ${JSON.stringify(results.map((r) => r.isReplay))}`)
    assert(balanceOf(p2.profileId) === before - GIFT_PRICE, `едно удържане при състезание: ${before} → ${balanceOf(p2.profileId)}`)
    assert(transactions().filter((row) => row.request_id === 'g2-race').length === 1, 'един ред за requestId')
    await sleep(200)
    assert(framesOf(c1!, 'domino_gift_sent').filter((frame) => frame.transactionId === results[0]!.transactionId).length === 1, 'един полет при състезание')
    void fromA
  })

  await check('[G3] откази без удържане: себе си, не-участник, профил без роля, чужд мач, недостатъчен баланс, блокиране (двете посоки), неизвестен подарък, невалидна форма', async () => {
    const stranger = await connectDevice(port, accounts.stranger)
    const plain = await connectDevice(port, accounts.plain)
    clients.push(stranger, plain)
    const ledger = (): number => transactions().length
    const snapshotOfBalances = (): string => JSON.stringify([p1, p2, p3, p4, q1, q2].map((account) => balanceOf(account.profileId)))
    const rowsBefore = ledger()
    const balancesBefore = snapshotOfBalances()
    const marks = [c1!, c2!, c3!, c4!].map(mark)
    const refused = async (label: string, client: Client, recipient: Account, requestId: string, expected: RegExp, extra: Record<string, unknown> = {}): Promise<void> => {
      const result = await gift(client, recipient, requestId, extra)
      assert(result.ok === false && expected.test(String(result.message)), `${label}: ${JSON.stringify(result)}`)
      assert(ledger() === rowsBefore && snapshotOfBalances() === balancesBefore, `${label}: баланс/ред непроменени`)
    }
    await refused('себе си', c1!, p1, 'g3-self', /сам на себе си/)
    await refused('не-участник (роля, без мач)', stranger, p1, 'g3-stranger', /Не участваш в тази игра/)
    // Профил без роля: Домино не е налично за него — един и същ типизиран отказ, без удържане.
    const plainReply = await askMatch(plain, { type: 'send_domino_gift', matchId: FOUR, recipientProfileId: p1.profileId, giftItemId: GIFT_ID }, 'domino_gift_send_result', 'g3-plain')
    assert(plainReply.ok === false && ledger() === rowsBefore, `профил без роля: ${JSON.stringify(plainReply)}`)
    // Чужд мач: участник на ДРУГ мач не може да подарява в този.
    await refused('участник на друг мач', d1!, p1, 'g3-other', /Не участваш в тази игра/)
    // Получател извън мача.
    await refused('получател извън мача', c1!, q1, 'g3-foreign-recipient', /не е на масата/)
    // Неизвестен подарък — услугата отказва без удържане.
    const unknown = await gift(c1!, p2, 'g3-unknown', { giftItemId: 'няма-такъв' })
    assert(unknown.ok === false && ledger() === rowsBefore && snapshotOfBalances() === balancesBefore, `неизвестен подарък: ${JSON.stringify(unknown)}`)
    // Недостатъчен баланс.
    setBalance(p1.profileId, 1000)
    const poor = await gift(c1!, p2, 'g3-poor')
    assert(poor.ok === false && balanceOf(p1.profileId) === 1000 && ledger() === rowsBefore, `недостатъчен баланс: ${JSON.stringify(poor)}`)
    setBalance(p1.profileId, balanceOf(p1.profileId) + 99_000)
    const balancesAfterTopUp = snapshotOfBalances()
    // Блокиране: p2 блокира p1 → p1 не може да подари на p2 (profile_blocked_viewer); p1 блокира p3 → не може да подари на p3 (profile_blocked_by_viewer).
    const block = async (cookie: string, targetId: string): Promise<void> => { const res = await httpJson(port, 'POST', `/api/profiles/${encodeURIComponent(targetId)}/block`, cookie); assert(res.status === 200, `block: ${res.status} ${res.text.slice(0, 200)}`) }
    await block(c2!.cookie, p1.profileId)
    const blockedViewer = await gift(c1!, p2, 'g3-blocked-viewer')
    assert(blockedViewer.ok === false && blockedViewer.code === 'profile_blocked_viewer', `блокиран от получателя: ${JSON.stringify(blockedViewer)}`)
    await block(c1!.cookie, p3.profileId)
    const blockedByViewer = await gift(c1!, p3, 'g3-blocked-by-viewer')
    assert(blockedByViewer.ok === false && blockedByViewer.code === 'profile_blocked_by_viewer', `блокиран от подателя: ${JSON.stringify(blockedByViewer)}`)
    assert(ledger() === rowsBefore && snapshotOfBalances() === balancesAfterTopUp, 'блокирането не удържа нищо')
    // Невалидна форма (непознат ключ / липсващ requestId): типизиран отказ със същия requestId, нищо не се променя.
    const bad = await askMatch(c1!, { type: 'send_domino_gift', matchId: FOUR, recipientProfileId: p2.profileId, giftItemId: GIFT_ID, profileId: p3.profileId }, 'domino_match_error', 'g3-bad')
    assert(bad.code === 'invalid_input', JSON.stringify(bad))
    send(c1!, { type: 'send_domino_gift', matchId: FOUR, recipientProfileId: p2.profileId, giftItemId: GIFT_ID })
    await sleep(300)
    assert(ledger() === rowsBefore && snapshotOfBalances() === balancesAfterTopUp, 'невалидна форма не удържа')
    // Нищо от откази не е стигнало като подарък до другите.
    for (const [index, client] of [c1!, c2!, c3!, c4!].entries()) assert(framesOf(client, 'domino_gift_sent', marks[index]!).length === 0, `${client.tag}: откази не се разпращат`)
  })

  await check('[G4] reconnect: ново устройство и заявка за състояние → domino_active_gifts с подаръка (без нов полет)', async () => {
    const fresh = await connectDevice(port, p4)
    clients.push(fresh)
    p4Device = fresh
    const from = mark(fresh)
    send(fresh, { type: 'request_domino_match_state' })
    const active = await until('domino_active_gifts', fresh, (frames) => frames.slice(from).find((frame) => frame.type === 'domino_active_gifts'))
    assert(active.matchId === FOUR && Array.isArray(active.gifts) && active.gifts.some((item: any) => item.recipientProfileId === p4.profileId && item.senderProfileId === p1.profileId && item.giftItemId === GIFT_ID), JSON.stringify(active))
    await sleep(300)
    assert(framesOf(fresh, 'domino_gift_sent', from).length === 0, 'пресният изглед не пуска нов полет')
  })

  await check('[G5] играта не се прекъсва: ревизията и снапшотът на мача не се променят от подаръците; допустим ход след тях е приет и стига до всички; и по двама играчи', async () => {
    // Подаръците не са събития на играта: ревизията на мача е същата като преди първия подарък (ход не е правен).
    assert(snapshotOf(FOUR).revision === snapshotBefore.revision, `ревизията е непроменена: ${snapshotBefore.revision} → ${snapshotOf(FOUR).revision}`)
    const view = (await askMatch(c1!, { type: 'request_domino_match_state' }, 'domino_match_state', 'g5-a')).view
    const all = [c1!, c2!, c3!, p4Device ?? c4!]
    const moverId = view.round.currentPlayerId as string
    const mover = all.find((client) => client.profileId === moverId)!
    const moverView = (await askMatch(mover, { type: 'request_domino_match_state' }, 'domino_match_state', 'g5-b')).view
    const command = legalCommand(moverView)
    assert(command !== null, `играчът на ход има действие: ${JSON.stringify(moverView.round.turn)}`)
    const marks = all.map(mark)
    const accepted = await askMatch(mover, { type: 'submit_domino_command', matchId: FOUR, command }, 'domino_command_result', 'g5-c')
    assert(accepted.status === 'accepted' && accepted.revision > snapshotBefore.revision, JSON.stringify(accepted))
    for (const [index, client] of all.entries()) {
      if (client === mover) continue
      await until(`update ${client.tag}`, client, (frames) => frames.slice(marks[index]!).find((frame) => frame.type === 'domino_match_state' && frame.cause === 'update' && frame.revision >= accepted.revision))
    }
    assert(snapshotOf(FOUR).revision >= accepted.revision, 'ходът е трайно записан')
    // Подарък СЛЕД хода: платен, разпратен и не променя ревизията.
    const revisionAfterMove = snapshotOf(FOUR).revision
    const another = await gift(c3!, p2, 'g5-after-move')
    assert(another.ok === true && snapshotOf(FOUR).revision === revisionAfterMove, 'подарък след хода не променя ревизията')
    // Два играча: същото в другия мач.
    const twoResult = await askMatch(d1!, { type: 'send_domino_gift', matchId: TWO, recipientProfileId: q2.profileId, giftItemId: GIFT_ID }, 'domino_gift_send_result', 'g5-two')
    assert(twoResult.ok === true && twoResult.senderBalanceAfter === START_BALANCE - GIFT_PRICE, JSON.stringify(twoResult))
    const sentToBoth = await Promise.all([d1!, d2!].map((client) => until(`two-player gift ${client.tag}`, client, (frames) => frames.find((frame) => frame.type === 'domino_gift_sent' && frame.matchId === TWO))))
    assert(sentToBoth.every((frame) => frame.recipientProfileId === q2.profileId), 'и двамата виждат подаръка')
    assert(transactions().filter((row) => row.room_id === TWO).length === 1, 'един ред за мача на двама')
  })
} finally {
  for (const client of clients) { try { client.ws.close() } catch { /* без значение */ } }
  if (server !== null) { try { server.child.kill('SIGKILL') } catch { /* без значение */ } await Promise.race([server.exited, sleep(5000)]) }
  await cleanupIsolated(isolated)
}

console.log(`\ncheckDominoGiftsReal: ${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)

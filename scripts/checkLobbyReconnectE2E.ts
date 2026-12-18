/**
 * checkLobbyReconnectE2E.ts — S1В-2 (net-recovery): Lobby reconnect в реален браузър.
 *
 * Реален изолиран backend + продукционният bundle (dist) + Playwright/Chromium. Връзката се прекъсва/връща през
 * `routeWebSocket` (drop / блокирани нови връзки). Дългото отсъствие се симулира със сдвижване на `Date.now()` на
 * страницата (+3 ч) — както го вижда клиентът при заспал таб; реалното чакане от 120+ s не е нужно. Флаговете се
 * включват през ИСТИНСКИЯ файл `database/diagnostics/net-flags.json` (fs.watch → net_flags / connected.netFlags).
 *
 *  Фаза 0 — флаговете по подразбиране (няма файл):
 *   [G1] T-LB9  3 ч прекъсване → досегашният път: пилюла (без лентата), reload (via=stale)
 *  Фаза 1 — lobbyReconcile + lobbySoftRetry = 100:
 *   [R1] T-LB1/2/7 3 ч отсъствие → тихо възстановяване без reload; чернова, екран и документ запазени; абонаменти по новия сокет; дълбок reconcile (REST)
 *   [R2] T-LB1  реален WS drop (сървърът затваря): кратко прекъсване → базова синхронизация (без REST), абонаменти по новия сокет, чернова запазена
 *   [R3] T-LB5  „Опитай отново“: лента вместо цял екран (и след 15 s), Свързване…, ≥2 неуспеха → „Презареди“; Retry без reload; никога 2 живи сокета
 *   [R3b]       изричният „Презареди страницата“ → точно един reload (via=user_confirmed от S2А)
 *   [R4] T-LB6  `online` събитие → единичен незабавен опит през TransportControl; без reload; един жив сокет (мобилен/светъл вид)
 *   [R5]        преход игра → лоби при прекъсната връзка: „ОК“ на финала офлайн → лентата на лобито; възстановяване без reload; end_ack точно веднъж
 *   [R8] T-LB7  отворен личен чат: след прекъсване разговорът е отворен, черновата е запазена, пропуснатите съобщения идват точно веднъж (и новите по WS), без reload
 *   [R9]        преход лоби → игра: стая на „Човече“ се стартира, докато играчът е офлайн; при възстановяване мачът се монтира без reload/лента/двоен сокет
 *   [R6]        аварийно изключване: флаг 0 при активен цикъл не го прекъсва; следващото прекъсване е досегашният път
 *   [R7]        без JS грешки по време на сценариите
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkLobbyReconnectE2E.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page, type WebSocketRoute } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const ONLY = process.env.LOBBY_RC_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckLobbyReconnectE2E\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// `__w.shiftMs` измества Date.now() на страницата (дълго отсъствие); `maxLive` = най-много едновременно живи (CONNECTING/OPEN) сокети.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], doc: Math.random().toString(36).slice(2), maxLive: 0, shiftMs: 0 }; globalThis.__w = W;
const realNow = Date.now.bind(Date); Date.now = () => realNow() + W.shiftMs;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  W.maxLive = Math.max(W.maxLive, W.sockets.filter((s) => s.readyState <= 1).length);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push({ ...JSON.parse(data), __sock: W.sockets.indexOf(socket), __open: socket.readyState === 1 }); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|^error$|^net_flags$|^connected$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const diagnosticsDir = (dir: string) => join(dir, 'database', 'diagnostics')
const isolated = await createIsolatedSvaraRoot(root)
await mkdir(diagnosticsDir(isolated.serverDir), { recursive: true }) // fs.watch следи директорията — трябва да съществува при старта
const flagsFile = join(diagnosticsDir(isolated.serverDir), 'net-flags.json')
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
const HOUR = 3_600_000
type Viewport = { width: number; height: number }
type Net = { blocked: boolean; opened: number; current: { page: WebSocketRoute; server: WebSocketRoute } | null }
type Peer = { tag: string; id: string; cookie: string; viewport: Viewport; context: BrowserContext; page: Page; errors: string[]; reloads: string[]; requests: string[]; net: Net }
const BAR = '[data-lobby-connection-bar="1"]'
const LUDO_BAR = '[data-ludo-connection-bar="1"]'
const PILL = '[data-connection-recovering-banner="1"]'
const OVERLAY = '[data-offline-overlay="1"]'
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const END_POPUP = '[data-ludo-game-end-backdrop="1"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))

async function openContext(p: Pick<Peer, 'cookie' | 'viewport'>, net: Net, reloads: string[], requests: string[]): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(p.viewport.width < 500 ? { viewport: p.viewport, hasTouch: true, isMobile: true } : { viewport: p.viewport })
  const sep = p.cookie.indexOf('=')
  await context.addCookies([{ name: p.cookie.slice(0, sep), value: p.cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    const server = ws.connectToServer()
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => ws.send(m))
    ws.onClose(() => server.close())
    server.onClose(() => { try { ws.close() } catch { /* вече затворена */ } })
    net.current = { page: ws, server }
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  page.on('request', (req) => {
    const url = req.url()
    if (url.includes('offlineReload=')) reloads.push(url)
    if (url.includes('/api/')) requests.push(new URL(url).pathname)
  })
  return { context, page }
}
async function acceptConsent(p: Peer): Promise<void> { await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {}) }
async function gotoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' }) // валиден път: без лендинг overlay-я върху страницата
  await acceptConsent(p)
  await p.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  await wait(`${p.tag} live socket`, async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
async function gotoLudoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await p.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 20_000 })
  await acceptConsent(p)
  await wait(`${p.tag} live socket`, async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
async function peer(tag: string, viewport: Viewport = DESKTOP, entry: 'lobby' | 'ludo' = 'lobby', writer = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `lobby-rc-${tag}-${randomUUID()}@example.test`, password: 'LobbyRecon1!', displayName: `LB${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  // Лоби чатът е само за екипа: роля pika_team отключва писането (черновата на лоби чата е нужна за сценария).
  if (writer) db((d) => d.prepare("UPDATE accounts SET role = 'pika_team' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const net: Net = { blocked: false, opened: 0, current: null }
  const reloads: string[] = [], requests: string[] = []
  const p: Peer = { tag, id, cookie, viewport, ...(await openContext({ cookie, viewport }, net, reloads, requests)), errors: [], reloads, requests, net }
  p.page.on('pageerror', (e) => p.errors.push(e.message))
  if (entry === 'ludo') await gotoLudoLobby(p)
  else await gotoLobby(p)
  return p
}

const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const sentOf = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const received = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
const docOf = (p: Peer) => ev<string>(p, '__w.doc')
const barKind = async (p: Peer): Promise<string | null> => (await count(p, BAR)) === 0 ? null : await p.page.locator(BAR).first().getAttribute('data-lobby-bar-kind')
const liveSockets = (p: Peer) => ev<number>(p, '__w.sockets.filter((s) => s.readyState <= 1).length')
const maxLive = (p: Peer) => ev<number>(p, '__w.maxLive')
const shiftTime = (p: Peer, ms: number) => ev(p, `(__w.shiftMs += ${ms})`)
const apiCalls = (p: Peer, path: string) => p.requests.filter((r) => r === path).length
const viaOf = (url: string) => new URL(url).searchParams.get('via')
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const hasFlag = (p: Peer, name: string, value: number) => ev<boolean>(p, `__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`)
const lastFlagValue = (p: Peer, name: string) => ev<number | null>(p, `(() => { const f = __w.received.filter((m) => m.type === 'net_flags' || (m.type === 'connected' && m.netFlags)).at(-1); const v = f && (f.netFlags ?? f).flags ? (f.netFlags ?? f).flags.${name} : undefined; return v === undefined ? null : v })()`)
/** Рамките, изпратени по най-новия сокет (абонаменти/синхронизация след reconnect). */
const sentOnLatestSocket = (p: Peer) => ev<string[]>(p, `(() => { const i = __w.sockets.length - 1; return __w.sent.filter((m) => m.__sock === i).map((m) => m.type) })()`)

/** Прекъсва връзката: блокира новите и затваря текущата. */
function drop(p: Peer): void { p.net.blocked = true; const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
/** Затваря само текущата; следващата връзка се приема. */
function dropOnce(p: Peer): void { const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
const allow = (p: Peer): void => { p.net.blocked = false }

const ludoLeaveLogs = () => backend.output().split('\n').filter((line) => line.startsWith('[ludo-leave] ') && !line.includes('"suppressed"'))
  .map((line) => { try { return JSON.parse(line.slice('[ludo-leave] '.length)) as { matchId: string; profileId: string; src: string; matchStatus: string; result: string } } catch { return null } })
  .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
let stake = 0
async function startMatch(a: Peer, b: Peer): Promise<string> {
  const before = (await received(a, 'ludo_room_updated')).length
  await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
  await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > before, 10_000)
  const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
  await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
  await wait('старт на мач', async () => (await received(a, 'ludo_game_started')).length > 0 && (await received(b, 'ludo_game_started')).length > 0, 20_000)
  await Promise.all([a, b].map((p) => p.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })))
  return (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId
}
const leaveMatch = (p: Peer, matchId: string, source = 'exit_confirm') => ev(p, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId, source })})`)

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
  const all: Peer[] = []
  const mk = async (tag: string, viewport?: Viewport, entry?: 'lobby' | 'ludo', writer?: boolean) => { const p = await peer(tag, viewport, entry, writer); all.push(p); return p }

  // ═══ Фаза 0: флаговете по подразбиране (няма файл) ═══════════════════════════
  await check('[G1] T-LB9 по подразбиране: 3 ч прекъсване → пилюла без лентата; reload (via=stale) като досега', async () => {
    const a = await mk('ga')
    drop(a)
    await wait('пилюла', async () => (await count(a, PILL)) === 1, 8_000)
    assert.equal(await count(a, BAR), 0, 'без новата лента при изключени флагове')
    await shiftTime(a, 3 * HOUR)
    allow(a)
    await wait('досегашният reload', async () => a.reloads.length >= 1, 45_000)
    assert.equal(viaOf(a.reloads[0]!), 'stale', `via=stale: ${a.reloads[0]}`)
    assert.equal(await count(a, BAR), 0)
  })

  // ═══ Фаза 1: флаговете са включени ═══════════════════════════════════════════
  await setFlags({ lobbyReconcile: 100, lobbySoftRetry: 100, ludoCtx: 100, ludoEndResolve: 100 })

  await check('[R1] T-LB1/2/7 3 ч отсъствие → тихо възстановяване без reload; чернова/екран/документ; абонаменти; дълбок reconcile', async () => {
    const a = await mk('a', DESKTOP, 'lobby', true)
    await wait('флагове при a', async () => await hasFlag(a, 'lobbyReconcile', 100), 15_000)
    await a.page.locator(CHAT_INPUT).first().click()
    await a.page.locator(CHAT_INPUT).first().type('Недовършено съобщение при прекъсване', { delay: 3 })
    await ev(a, 'window.__marker = "same-document"')
    const doc = await docOf(a)
    const path = new URL(a.page.url()).pathname
    const authBefore = apiCalls(a, '/api/auth/me')
    drop(a)
    await wait('лента „прекъсната“', async () => (await barKind(a)) === 'lost', 8_000)
    assert.equal(await count(a, PILL), 0, 'лентата замества пилюлата')
    assert.equal(await count(a, CHAT_INPUT), 1, 'лобито остава монтирано')
    await shiftTime(a, 3 * HOUR) // чак сега „часовникът“ скача: прекъсването вече е ≫120 s
    allow(a)
    await wait('възстановено', async () => (await barKind(a)) === null && (await liveSockets(a)) === 1 && (await a.page.locator(CHAT_INPUT).count()) === 1, 45_000)
    assert.equal(a.reloads.length, 0, 'без reload')
    assert.equal(await ev<string>(a, 'window.__marker'), 'same-document', 'същият документ')
    assert.equal(await docOf(a), doc)
    assert.equal(new URL(a.page.url()).pathname, path, 'същият екран')
    assert.equal(await a.page.locator(CHAT_INPUT).first().inputValue(), 'Недовършено съобщение при прекъсване', 'черновата е запазена')
    const frames = await sentOnLatestSocket(a)
    assert.ok(frames.includes('subscribe_lobby_chat'), `абонаментът за чата по новия сокет: ${frames.join()}`)
    assert.ok(frames.includes('request_private_rooms_list'), `синхронизация на членството по новия сокет: ${frames.join()}`)
    // дълбок reconcile (отсъствие ≥ 30 мин): освен проверката на сесията — и REST опресняване на профила
    await wait('REST опресняване', async () => apiCalls(a, '/api/auth/me') - authBefore >= 2, 15_000)
    assert.equal(await maxLive(a), 1, 'никога два живи сокета')
    assert.equal(a.errors.length, 0, a.errors.join(' | '))
  })

  await check('[R2] T-LB1 реален WS drop: кратко прекъсване → базова синхронизация (без REST), абонаменти по новия сокет, чернова запазена', async () => {
    const a = await mk('b', DESKTOP, 'lobby', true)
    await wait('флагове при b', async () => await hasFlag(a, 'lobbyReconcile', 100), 15_000)
    await a.page.locator(CHAT_INPUT).first().click()
    await a.page.locator(CHAT_INPUT).first().type('Чернова при кратко прекъсване', { delay: 3 })
    const doc = await docOf(a)
    const authBefore = apiCalls(a, '/api/auth/me')
    const opened = a.net.opened
    dropOnce(a) // сървърът затваря; следващата връзка е позволена
    await wait('лента', async () => (await barKind(a)) !== null || a.net.opened > opened, 8_000)
    await wait('възстановено', async () => a.net.opened > opened && (await barKind(a)) === null && (await liveSockets(a)) === 1, 45_000)
    await settle(1200)
    assert.equal(a.reloads.length, 0)
    assert.equal(await docOf(a), doc)
    assert.equal(await a.page.locator(CHAT_INPUT).first().inputValue(), 'Чернова при кратко прекъсване')
    const frames = await sentOnLatestSocket(a)
    assert.ok(frames.includes('subscribe_lobby_chat') && frames.includes('request_private_rooms_list'), `по новия сокет: ${frames.join()}`)
    assert.equal(apiCalls(a, '/api/auth/me') - authBefore, 1, 'само проверката на сесията (базова дълбочина, без REST опресняване)')
    assert.equal(await maxLive(a), 1)
  })

  await check('[R3] T-LB5 „Опитай отново“: лента вместо цял екран (и след 15 s); ≥2 неуспеха → „Презареди“; Retry без reload; без двойни сокети', async () => {
    const a = await mk('c')
    await wait('флагове при c', async () => await hasFlag(a, 'lobbySoftRetry', 100), 15_000)
    const doc = await docOf(a)
    drop(a)
    await wait('лента', async () => (await barKind(a)) === 'lost', 8_000)
    const retry = a.page.locator('[data-lobby-bar-action="retry"]')
    await retry.waitFor({ state: 'visible', timeout: 12_000 }) // след ~5 s
    assert.equal(await count(a, '[data-lobby-bar-action="reload"]'), 0, 'още няма „Презареди“')
    await retry.click() // блокираните връзки се затварят веднага → неуспешен опит 1
    await a.page.waitForTimeout(2600) // ≥2 s между опитите
    await retry.waitFor({ state: 'visible', timeout: 12_000 })
    assert.equal(await count(a, '[data-lobby-bar-action="reload"]'), 0, 'след един неуспех още няма „Презареди“')
    await retry.click() // неуспешен опит 2
    await wait('втори неуспех → „Презареди“', async () => (await count(a, '[data-lobby-bar-action="reload"]')) === 1, 20_000)
    // над 15 s прекъсване: досегашният цял екран НЕ се показва
    await a.page.waitForTimeout(16_000) // над 15 s прекъсване
    assert.equal(await count(a, OVERLAY), 0, 'без цял екран')
    assert.equal(await count(a, PILL), 0)
    assert.equal(a.reloads.length, 0, 'още няма reload')
    // връзката е възстановима → „Опитай отново“ (не reload) връща лобито
    allow(a)
    await wait('Retry', async () => { if ((await barKind(a)) === null) return true; await a.page.locator('[data-lobby-bar-action="retry"]').click({ timeout: 500 }).catch(() => {}); return false }, 30_000)
    await wait('възстановено', async () => (await barKind(a)) === null && (await liveSockets(a)) === 1, 30_000)
    assert.equal(a.reloads.length, 0, 'Retry е reconnect, не reload')
    assert.equal(await docOf(a), doc)
    assert.equal(await maxLive(a), 1, 'никога два живи сокета')
  })

  await check('[R3b] изричният „Презареди страницата“ → точно един reload (via=user_confirmed)', async () => {
    const a = await mk('d')
    await wait('флагове при d', async () => await hasFlag(a, 'lobbySoftRetry', 100), 15_000)
    drop(a)
    const retry = a.page.locator('[data-lobby-bar-action="retry"]')
    await retry.waitFor({ state: 'visible', timeout: 15_000 })
    await retry.click()
    await a.page.waitForTimeout(2600)
    await retry.waitFor({ state: 'visible', timeout: 12_000 })
    await retry.click()
    await wait('„Презареди“', async () => (await count(a, '[data-lobby-bar-action="reload"]')) === 1, 20_000)
    allow(a)
    await a.page.locator('[data-lobby-bar-action="reload"]').click()
    await wait('reload', async () => a.reloads.length >= 1, 15_000)
    assert.equal(a.reloads.length, 1, 'точно един reload (ReloadGate)')
    assert.equal(viaOf(a.reloads[0]!), 'user_confirmed') // S2А: изричното потвърждение не е досегашният автоматичен `retry`
    await a.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    assert.equal(await count(a, BAR), 0)
  })

  await check('[R4] T-LB6 `online` → единичен незабавен опит през TransportControl; без reload; един жив сокет (мобилен вид)', async () => {
    const a = await mk('e', MOBILE, 'ludo') // мобилен/светъл вид на лентата; Ludo списъкът е в лоби контекст (без мач)
    await wait('флагове при e', async () => await hasFlag(a, 'lobbyReconcile', 100), 15_000)
    drop(a)
    await wait('лента', async () => (await barKind(a)) === 'lost', 8_000)
    assert.match(await a.page.locator(BAR).first().evaluate((el) => getComputedStyle(el).backgroundColor), /255, 255, 255/, 'светъл вид на телефон')
    allow(a)
    const opened = a.net.opened
    await ev(a, "window.dispatchEvent(new Event('online'))")
    await wait('възстановено', async () => (await barKind(a)) === null && (await liveSockets(a)) === 1, 30_000)
    assert.ok(a.net.opened - opened <= 2, `без излишни опити: ${a.net.opened - opened}`)
    assert.equal(a.reloads.length, 0)
    assert.equal(await maxLive(a), 1)
  })

  await check('[R5] преход игра → лоби при прекъсната връзка: „ОК“ офлайн → лента на лобито; възстановяване без reload; end_ack точно веднъж', async () => {
    const i = await mk('i', DESKTOP, 'ludo'), j = await mk('j', MOBILE, 'ludo')
    await wait('флагове при i/j', async () => (await hasFlag(i, 'lobbyReconcile', 100)) && (await hasFlag(i, 'ludoCtx', 100)) && (await hasFlag(j, 'ludoCtx', 100)), 15_000)
    const m = await startMatch(i, j)
    await leaveMatch(j, m)
    await i.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    const doc = await docOf(i)
    drop(i)
    await wait('Ludo лентата', async () => (await count(i, LUDO_BAR)) === 1, 8_000)
    await i.page.locator('[data-ludo-game-end-dismiss="1"]').click()
    await i.page.locator(BOARD).waitFor({ state: 'detached', timeout: 10_000 })
    await wait('лентата на лобито поема', async () => (await barKind(i)) === 'lost' && (await count(i, LUDO_BAR)) === 0, 8_000)
    assert.equal(i.reloads.length, 0)
    allow(i)
    await wait('end_ack по новата връзка', async () => ludoLeaveLogs().some((l) => l.matchId === m && l.profileId === i.id && l.src === 'end_ack'), 40_000)
    await wait('възстановено', async () => (await barKind(i)) === null && (await liveSockets(i)) === 1, 30_000)
    await settle(1200)
    assert.equal(ludoLeaveLogs().filter((l) => l.matchId === m && l.profileId === i.id && l.src === 'end_ack').length, 1, 'точно един end_ack')
    assert.equal(await docOf(i), doc, 'без reload')
    assert.equal(i.reloads.length, 0)
    assert.equal(await count(i, BOARD), 0)
    assert.equal(await maxLive(i), 1)
  })

  await check('[R8] T-LB7 отворен личен чат: след прекъсване — разговорът е отворен, черновата е запазена, пропуснатите съобщения идват веднъж, без reload', async () => {
    const a = await mk('p'), b = await mk('q')
    await wait('флагове при p', async () => await hasFlag(a, 'lobbyReconcile', 100), 15_000)
    const call = async (p: Peer, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${api}${path}`, { method, headers: { 'Content-Type': 'application/json', Cookie: p.cookie, Origin: origin }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: response.status, json: await response.json().catch(() => null) as Record<string, any> | null }
    }
    const request = await call(a, 'POST', '/api/friends/request', { profileId: b.id })
    assert.equal(request.status, 200, JSON.stringify(request.json))
    const friendshipId = String((request.json?.friendships?.outgoingPending as Array<{ friendshipId: string; profile: { profileId: string } }> | undefined)?.find((row) => row.profile.profileId === b.id)?.friendshipId ?? '')
    assert.ok(friendshipId.length > 0, 'friendshipId')
    assert.equal((await call(b, 'POST', `/api/friends/${encodeURIComponent(friendshipId)}/accept`)).status, 200)
    const post = async (from: Peer, body: string) => assert.equal((await call(from, 'POST', `/api/chat/${encodeURIComponent(friendshipId)}/messages`, { body })).status, 200, body)
    await post(b, 'м1-преди-прекъсването')
    // a отваря личния чат (разговорът трябва да е в списъка — страницата се зарежда наново след първото съобщение)
    await a.page.goto(`${origin}/chat`, { waitUntil: 'domcontentloaded' })
    await a.page.locator(`[data-lobby-chat-conversation="${friendshipId}"]`).first().click({ timeout: 30_000 })
    const input = a.page.locator('[data-lobby-chat-message-input="1"]').first()
    await input.waitFor({ state: 'attached', timeout: 15_000 })
    const messages = () => ev<Array<{ id: string; text: string }>>(a, `[...document.querySelectorAll('[data-chat-message]')].map((el) => ({ id: el.getAttribute('data-chat-message'), text: el.textContent.trim() }))`)
    await wait('м1 е видимо', async () => (await messages()).some((m) => m.text.includes('м1-преди-прекъсването')), 15_000)
    await input.click()
    await input.type('чернова в личния чат', { delay: 3 })
    const doc = await docOf(a)
    await ev(a, 'window.__marker = "chat-doc"')
    const authBefore = apiCalls(a, '/api/auth/me')
    drop(a)
    await wait('лента', async () => (await barKind(a)) === 'lost', 8_000)
    // докато a е офлайн: две съобщения от b (WS известието до a се губи)
    await post(b, 'м2-докато-си-офлайн')
    await post(b, 'м3-докато-си-офлайн')
    await shiftTime(a, 3 * HOUR)
    allow(a)
    await wait('възстановено', async () => (await barKind(a)) === null && (await liveSockets(a)) === 1, 45_000)
    await wait('пропуснатите съобщения', async () => {
      const bodies = (await messages()).map((m) => m.text)
      return bodies.some((t) => t.includes('м2-докато-си-офлайн')) && bodies.some((t) => t.includes('м3-докато-си-офлайн'))
    }, 20_000)
    // съобщение по живата връзка след възстановяването
    await post(b, 'м4-след-възстановяването')
    await wait('м4 по WS', async () => (await messages()).some((m) => m.text.includes('м4-след-възстановяването')), 15_000)
    await settle(1200)
    const finalMessages = await messages()
    for (const marker of ['м1-преди-прекъсването', 'м2-докато-си-офлайн', 'м3-докато-си-офлайн', 'м4-след-възстановяването']) {
      assert.equal(finalMessages.filter((m) => m.text.includes(marker)).length, 1, `${marker} е точно веднъж: ${JSON.stringify(finalMessages)}`)
    }
    assert.equal(new Set(finalMessages.map((m) => m.id)).size, finalMessages.length, 'няма повтарящи се съобщения (messageId)')
    assert.equal(await count(a, `[data-lobby-chat-form="${friendshipId}"]`), 1, 'разговорът остава отворен')
    assert.equal(await a.page.locator('[data-lobby-chat-message-input="1"]').first().inputValue(), 'чернова в личния чат', 'черновата е запазена')
    assert.equal(a.reloads.length, 0, 'без reload')
    assert.equal(await ev<string>(a, 'window.__marker'), 'chat-doc')
    assert.equal(await docOf(a), doc)
    assert.ok(apiCalls(a, '/api/auth/me') - authBefore >= 2, 'дълбок reconcile (3 ч отсъствие)')
    assert.equal(await maxLive(a), 1)
  })

  await check('[R9] преход лоби → игра: стая на „Човече“ се стартира докато a е офлайн; при възстановяване мачът се монтира без reload/лента/двоен сокет', async () => {
    const a = await mk('r', DESKTOP, 'ludo'), b = await mk('s', MOBILE, 'ludo')
    await wait('флагове при r/s', async () => (await hasFlag(a, 'lobbyReconcile', 100)) && (await hasFlag(a, 'ludoCtx', 100)), 15_000)
    const before = (await received(a, 'ludo_room_updated')).length
    await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
    await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > before, 10_000)
    const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
    const doc = await docOf(a)
    drop(a)
    await wait('лента на лобито', async () => (await barKind(a)) === 'lost', 8_000)
    await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
    await settle(2500)
    allow(a)
    await a.page.locator(BOARD).waitFor({ state: 'visible', timeout: 45_000 }) // сървърът е държал r в стаята → мачът се монтира при възстановяването
    await wait('без остатъчни ленти', async () => (await barKind(a)) === null && (await count(a, LUDO_BAR)) === 0 && (await liveSockets(a)) === 1, 45_000)
    await settle(2000)
    assert.equal(a.reloads.length, 0, 'без reload')
    assert.equal(await docOf(a), doc)
    assert.equal(await count(a, OVERLAY), 0, 'без цял екран върху играта')
    assert.equal(await maxLive(a), 1, 'без двоен сокет')
    assert.equal(await count(a, BOARD), 1)
    const m = (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)?.snapshot.matchId
    if (m !== undefined) await leaveMatch(b, m)
  })

  await check('[R6] аварийно изключване: флаг 0 при активен цикъл → цикълът не се прекъсва; следващото прекъсване е досегашният път', async () => {
    const a = await mk('k')
    await wait('флагове при k', async () => await hasFlag(a, 'lobbyReconcile', 100), 15_000)
    await ev(a, 'window.__marker = "k-doc"')
    drop(a)
    await wait('лента', async () => (await barKind(a)) === 'lost', 8_000)
    await setFlags({ lobbyReconcile: 0, lobbySoftRetry: 0, ludoCtx: 100, ludoEndResolve: 100 }) // kill switch по време на цикъла
    await settle(1500)
    const connectedBefore = (await received(a, 'connected')).length
    await shiftTime(a, 3 * HOUR)
    allow(a)
    await wait('нови флагове', async () => (await received(a, 'connected')).length > connectedBefore && ((await lastFlagValue(a, 'lobbyReconcile')) ?? 0) === 0, 30_000)
    await wait('цикълът завършва тихо', async () => (await barKind(a)) === null && (await liveSockets(a)) === 1, 30_000)
    assert.equal(a.reloads.length, 0, 'работещият цикъл не е прекъснат от kill switch')
    assert.equal(await ev<string>(a, 'window.__marker'), 'k-doc')
    // следващото прекъсване: флагът е 0 → пилюла и reload (stale)
    drop(a)
    await wait('пилюла', async () => (await count(a, PILL)) === 1, 8_000)
    assert.equal(await count(a, BAR), 0, 'следващият цикъл е legacy')
    await shiftTime(a, 3 * HOUR)
    allow(a)
    await wait('legacy reload', async () => a.reloads.length >= 1, 45_000)
    assert.equal(viaOf(a.reloads[0]!), 'stale')
    await setFlags({ lobbyReconcile: 100, lobbySoftRetry: 100, ludoCtx: 100, ludoEndResolve: 100 })
  })

  await check('[R7] без JS грешки по време на сценариите', async () => {
    const errors = all.flatMap((p) => p.errors.map((message) => `${p.tag}: ${message}`))
    assert.deepEqual(errors, [])
  })
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)

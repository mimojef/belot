/**
 * checkFirstConnectE2E.ts — S1В-3 (net-recovery): първоначално свързване в реален браузър.
 *
 * Реален изолиран backend + продукционният bundle (dist) + Playwright/Chromium. „Недостъпен сървър при boot“ се
 * симулира така: страницата се презарежда със спрени нови WS връзки (routeWebSocket → close) и, където е нужно,
 * с HTTP 502 за /api/** и /health. Флаговете се включват през ИСТИНСКИЯ файл `database/diagnostics/net-flags.json`.
 * Първото свързване на страницата със сървъра запомня флага (`pika.net.flags.last`) — така презареждането със спрян
 * сървър вече „знае“ флага (сървърът праща флаговете само в `connected`).
 *
 *  Фаза 0 — флаговете по подразбиране (няма файл):
 *   [G1] нормално първоначално свързване: без екран, без reload, един сокет
 *   [G2] недостъпен сървър при boot → блокиращ екран; след връщане — досегашният reload (via=ws|health)
 *   [G3] екран за недостъпност ПРЕДИ първото затваряне + /health OK → досегашният reload via=health (непроменено)
 *  Фаза 1 — firstConnectNoReload = 100:
 *   [N0] нормално първоначално свързване с флага: без екран, без reload, един сокет; флагът е запомнен
 *   [N1] недостъпен сървър при boot (само WS) → екран, повторни опити, БЕЗ reload (вкл. health OK); връщане → без reload,
 *        един документ, един жив сокет; началното състояние точно веднъж (по една заявка за сесия/настройки)
 *   [N2] недостъпен сървър (WS + HTTP 502): сесията се възстановява без reload (кешът е изчистен от boot, после наново)
 *   [N3] „Опитай отново“ = изричен опит (не reload); след ≥2 неуспешни → „Презареди страницата“ → точно един reload (via=user_confirmed от S2А)
 *   [N4] `online` → единичен опит през TransportControl, без reload
 *   [N5] гост без cookie: boot със спрян сървър → след връщане cookie-то е гарантирано и сокетът е по-нов от него; без reload
 *   [N6] активна игра на Белот: (а) кратко прекъсване → тих resume като досега, без екран на първото свързване;
 *        (б) boot със спрян сървър при активна игра → след връщане играта се възстановява (session_in_game → resume), без reload
 *   [N7] аварийно изключване: флаг 0 по време на цикъла не го прекъсва (без reload); следващият boot е досегашният (reload)
 *   [N9] същото състезание с флага: без reload, boot свързва, екранът изчезва; начално състояние точно веднъж
 *   [N10] връщане от Stripe / чакаща поръчка: досегашният защитен път (reload) при възстановяване
 *   [N8] без JS грешки по време на сценариите
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkFirstConnectE2E.ts [--skip-build]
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
const ONLY = process.env.FIRST_CONNECT_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckFirstConnectE2E\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// `__w.maxLive` = най-много едновременно живи (CONNECTING/OPEN) сокети; `__w.sockets` — всички сокети на ТАЗИ зареда страница.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], doc: Math.random().toString(36).slice(2), maxLive: 0 }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  W.maxLive = Math.max(W.maxLive, W.sockets.filter((s) => s.readyState <= 1).length);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push({ ...JSON.parse(data), __sock: W.sockets.indexOf(socket), __open: socket.readyState === 1 }); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/^(error|net_flags|connected|session_in_game|room_resumed|room_snapshot|private_room_updated)$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get() { try { return localStorage.getItem('__fakeOffline') !== '1' } catch { return true } } });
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

const DESKTOP = { width: 1366, height: 900 }
type Net = { blocked: boolean; httpDown: boolean; slowGuestMs: number; opened: number; openedAt: number[]; trialOkAt: number[]; current: { page: WebSocketRoute; server: WebSocketRoute } | null }
type Peer = { tag: string; id: string | null; context: BrowserContext; page: Page; errors: string[]; reloads: string[]; requests: string[]; net: Net }
const OVERLAY = '[data-offline-overlay="1"]'
const RETRY_BTN = '#offline-retry-btn'
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))

async function openPeer(tag: string, cookie: string | null, id: string | null): Promise<Peer> {
  const net: Net = { blocked: false, httpDown: false, slowGuestMs: 0, opened: 0, openedAt: [], trialOkAt: [], current: null }
  const reloads: string[] = [], requests: string[] = []
  const context = await browser.newContext({ viewport: DESKTOP })
  if (cookie !== null) {
    const sep = cookie.indexOf('=')
    await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  }
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (net.httpDown && (url.pathname.startsWith('/api/') || url.pathname === '/health')) return route.fulfill({ status: 502, contentType: 'text/html', body: 'Bad Gateway' })
    // Бавен гост статус: boot свързването (`loadGuestTrialStatus().finally → connect`) се забавя → първият /health идва ПРЕДИ първото затваряне.
    if (net.slowGuestMs > 0 && url.pathname === '/api/guest/trial-status') await new Promise((done) => setTimeout(done, net.slowGuestMs))
    return route.continue()
  })
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    net.openedAt.push(Date.now())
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
    if (url.includes('/api/') || new URL(url).pathname === '/health') requests.push(new URL(url).pathname)
  })
  page.on('response', (res) => { if (new URL(res.url()).pathname === '/api/guest/trial-status' && res.status() === 200) net.trialOkAt.push(Date.now()) })
  const p: Peer = { tag, id, context, page, errors: [], reloads, requests, net }
  page.on('pageerror', (e) => p.errors.push(e.message))
  return p
}
async function acceptConsent(p: Peer): Promise<void> { await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {}) }
async function liveSocketReady(p: Peer): Promise<void> {
  await wait(`${p.tag} live socket`, async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 20_000)
}
async function gotoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' }) // валиден път: без лендинг overlay-я върху страницата
  await acceptConsent(p)
  await liveSocketReady(p)
}
/** Презарежда страницата със спрени нови WS връзки (и, по избор, HTTP 502): „сървърът е недостъпен при boot“. */
async function bootDown(p: Peer, httpDown = false): Promise<void> {
  p.net.blocked = true
  p.net.httpDown = httpDown
  p.reloads.length = 0
  p.requests.length = 0
  await p.page.reload({ waitUntil: 'domcontentloaded' })
  await acceptConsent(p)
  await ev(p, 'window.__marker = "boot-doc"')
}
/**
 * Състезанието преди първото затваряне: браузърът твърди „офлайн“ (блокиращият екран излиза още при boot), а boot свързването се
 * забавя от бавен гост статус → първият /health (3 s) идва ПРЕДИ първото затваряне на сокета (WS е позволен и би успял).
 */
async function bootOfflineScreenRace(p: Peer, slowGuestMs = 5_500): Promise<void> {
  await ev(p, "localStorage.setItem('__fakeOffline', '1')")
  p.net.slowGuestMs = slowGuestMs
  p.reloads.length = 0
  p.requests.length = 0
  await p.page.reload({ waitUntil: 'domcontentloaded' })
  await acceptConsent(p)
  await ev(p, 'window.__marker = "boot-doc"')
}
async function endOfflineScreenRace(p: Peer): Promise<void> {
  p.net.slowGuestMs = 0
  await ev(p, "localStorage.removeItem('__fakeOffline')").catch(() => undefined)
}
async function newUser(tag: string, writer = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `first-connect-${tag}-${randomUUID()}@example.test`, password: 'FirstConn1!', displayName: `FC${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (writer) db((d) => d.prepare("UPDATE accounts SET role = 'pika_team' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  return openPeer(tag, cookie, id)
}

const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
const liveSockets = (p: Peer) => ev<number>(p, '__w.sockets.filter((s) => s.readyState <= 1).length')
const socketsTotal = (p: Peer) => ev<number>(p, '__w.sockets.length')
const maxLive = (p: Peer) => ev<number>(p, '__w.maxLive')
const apiCalls = (p: Peer, path: string) => p.requests.filter((r) => r === path).length
const viaOf = (url: string) => new URL(url).searchParams.get('via')
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const storage = (p: Peer, key: string) => ev<string | null>(p, `localStorage.getItem(${JSON.stringify(key)})`)
const flagReceived = (p: Peer, value: number) => ev<boolean>(p, `__w.received.some((f) => f.type === 'connected' && f.netFlags?.flags?.firstConnectNoReload === ${value})`)
const dropOnce = (p: Peer): void => { const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
const LAST_KNOWN = 'pika.net.flags.last'
function allow(p: Peer): void { p.net.blocked = false; p.net.httpDown = false }

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
  const all: Peer[] = []
  const mk = async (tag: string, writer = false) => { const p = await newUser(tag, writer); all.push(p); return p }

  // ═══ Фаза 0: флаговете по подразбиране (няма файл) ═══════════════════════════
  await check('[G1] нормално първоначално свързване (флаг по подразбиране 0): без екран, без reload, един сокет', async () => {
    const a = await mk('g1')
    await gotoLobby(a)
    await a.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    await settle(1500)
    assert.equal(await count(a, OVERLAY), 0)
    assert.equal(a.reloads.length, 0)
    assert.equal(await socketsTotal(a), 1)
    assert.equal(await maxLive(a), 1)
    assert.equal(await received(a, 'connected').then((f) => f.length), 1)
  })

  await check('[G2] недостъпен сървър при boot (флаг 0): блокиращ екран; след връщане — досегашният reload (via=ws|health)', async () => {
    const a = await mk('g2')
    await gotoLobby(a)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    allow(a)
    await wait('досегашният reload', async () => a.reloads.length >= 1, 45_000)
    assert.ok(['ws', 'health'].includes(viaOf(a.reloads[0]!) ?? ''), `via: ${a.reloads[0]}`)
    // след reload новата страница се свързва нормално
    await liveSocketReady(a)
    assert.equal(await maxLive(a), 1)
  })

  await check('[G3] флаг 0: екран за недостъпност преди първото затваряне + /health OK → досегашният reload via=health (непроменено)', async () => {
    const a = await mk('g3')
    await gotoLobby(a)
    await bootOfflineScreenRace(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 10_000)
    await wait('досегашният reload', async () => a.reloads.length >= 1, 20_000)
    assert.equal(viaOf(a.reloads[0]!), 'health', `via: ${a.reloads[0]}`)
    await endOfflineScreenRace(a)
  })

  // ═══ Фаза 1: firstConnectNoReload = 100 ══════════════════════════════════════
  await setFlags({ firstConnectNoReload: 100 })
  await check('[N0] нормално първоначално свързване с флага: без екран, без reload, един сокет; флагът е запомнен', async () => {
    const a = await mk('n0')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await settle(1200)
    assert.equal(await count(a, OVERLAY), 0)
    assert.equal(a.reloads.length, 0)
    assert.equal(await socketsTotal(a), 1)
    assert.equal(await maxLive(a), 1)
    const saved = JSON.parse((await storage(a, LAST_KNOWN)) ?? 'null') as { flags: Record<string, number> } | null
    assert.deepEqual(saved?.flags, { firstConnectNoReload: 100 }, 'запомнен е само този флаг')
  })

  await check('[N1] недостъпен сървър при boot (само WS): екран, повторни опити, БЕЗ reload; връщане → без reload, един документ/сокет; начално състояние веднъж', async () => {
    const a = await mk('n1')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    // Здрав /health при блокиран WS: досега това е reload via=health след ≤3 s; сега — само опити за свързване.
    await settle(8_000)
    assert.equal(a.reloads.length, 0, `без reload докато сървърът е недостъпен: ${a.reloads.join()}`)
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc', 'същият документ')
    assert.ok((await socketsTotal(a)) >= 3, `повторни опити за свързване: ${await socketsTotal(a)}`)
    assert.equal(await liveSockets(a), 0)
    assert.equal(await count(a, OVERLAY), 1)
    const authBefore = apiCalls(a, '/api/auth/me'), settingsBefore = apiCalls(a, '/api/settings/public'), guestBefore = apiCalls(a, '/api/guest/trial-status')
    const docBefore = await ev<string>(a, '__w.doc')
    allow(a)
    await wait('възстановено', async () => (await liveSockets(a)) === 1 && (await count(a, OVERLAY)) === 0, 45_000)
    await a.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    await settle(2500)
    assert.equal(a.reloads.length, 0, 'без reload след възстановяване')
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    assert.equal(await ev<string>(a, '__w.doc'), docBefore, 'същата зареда страницата (един документ)')
    assert.equal(await maxLive(a), 1, 'никога два живи сокета')
    assert.equal((await received(a, 'connected')).length, 1, 'едно `connected` (без двойна инициализация)')
    assert.equal(apiCalls(a, '/api/auth/me') - authBefore, 1, 'сесията — точно веднъж')
    assert.equal(apiCalls(a, '/api/settings/public') - settingsBefore, 1, 'настройките — точно веднъж')
    assert.equal(apiCalls(a, '/api/guest/trial-status') - guestBefore, 0, 'регистриран: без гост заявка')
    assert.ok(await storage(a, 'pika_session_cache'), 'сесията е налична')
  })

  await check('[N2] недостъпен сървър (WS + HTTP 502): сесията се възстановява без reload (кешът е изчистен от boot, после наново)', async () => {
    const a = await mk('n2')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    assert.ok(await storage(a, 'pika_session_cache'), '(setup) кеш на сесията')
    await bootDown(a, true)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    await settle(2500)
    assert.equal(await storage(a, 'pika_session_cache'), null, 'boot с 502 изчиства кеша на сесията (досегашно поведение, което reload лекуваше)')
    assert.equal(a.reloads.length, 0)
    allow(a)
    await wait('възстановено', async () => (await liveSockets(a)) === 1 && (await count(a, OVERLAY)) === 0, 45_000)
    await wait('сесия наново', async () => (await storage(a, 'pika_session_cache')) !== null, 20_000)
    assert.equal(a.reloads.length, 0)
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    assert.equal(await maxLive(a), 1)
  })

  await check('[N3] „Опитай отново“ = изричен опит (не reload); след ≥2 неуспешни → „Презареди страницата“ → точно един reload (via=user_confirmed от S2А)', async () => {
    const a = await mk('n3')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    assert.equal((await a.page.locator(RETRY_BTN).textContent())?.trim(), 'Опитай отново')
    for (let i = 0; i < 2; i++) {
      await settle(2300) // ≥2 s между изричните опити (TransportControl)
      const before = await socketsTotal(a)
      await a.page.locator(RETRY_BTN).click()
      await wait(`изричен опит ${i + 1}`, async () => (await socketsTotal(a)) > before, 5_000)
      await settle(900)
      assert.equal(a.reloads.length, 0, `опит ${i + 1}: без reload`)
    }
    await wait('„Презареди страницата“', async () => (await a.page.locator(RETRY_BTN).textContent())?.trim() === 'Презареди страницата', 8_000)
    allow(a) // след reload новата страница се свързва нормално
    await a.page.locator(RETRY_BTN).click()
    await wait('точно един reload', async () => a.reloads.length >= 1, 15_000)
    await liveSocketReady(a)
    await settle(1500)
    assert.equal(a.reloads.length, 1)
    assert.equal(viaOf(a.reloads[0]!), 'user_confirmed')
  })

  await check('[N4] `online` → единичен опит през TransportControl, без reload (досега: reload via=online)', async () => {
    const a = await mk('n4')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    await settle(2300)
    const before = await socketsTotal(a)
    await ev(a, 'window.dispatchEvent(new Event("online"))')
    await wait('опит след online', async () => (await socketsTotal(a)) > before, 5_000)
    await settle(1200)
    assert.equal(a.reloads.length, 0)
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    allow(a)
    await wait('възстановено', async () => (await liveSockets(a)) === 1 && (await count(a, OVERLAY)) === 0, 45_000)
    assert.equal(a.reloads.length, 0)
    assert.equal(await maxLive(a), 1)
  })

  await check('[N5] гост без cookie: boot със спрян сървър → след връщане cookie-то е гарантирано, а сокетът е по-нов от него; без reload', async () => {
    const g = await openPeer('n5', null, null)
    all.push(g)
    await gotoLobby(g)
    await wait('флаг от сървъра', async () => await flagReceived(g, 100), 15_000)
    await g.context.clearCookies() // нов гост без идентичност (сървърът е бил недостъпен за /api/guest/trial-status)
    g.net.trialOkAt.length = 0
    await bootDown(g, true)
    await wait('екран', async () => (await count(g, OVERLAY)) === 1, 15_000)
    await settle(2000)
    assert.equal(g.net.trialOkAt.length, 0, '(setup) boot не е получил гост cookie')
    assert.ok(!(await g.context.cookies()).some((c) => c.name === 'belot_guest_id'))
    const openedBefore = g.net.opened
    allow(g)
    await wait('cookie', async () => (await g.context.cookies()).some((c) => c.name === 'belot_guest_id'), 45_000)
    await wait('нов сокет след cookie', async () => g.net.openedAt.length > 0 && g.net.trialOkAt.length > 0 && g.net.openedAt.at(-1)! > g.net.trialOkAt[0]!, 20_000)
    await wait('един жив сокет', async () => (await liveSockets(g)) === 1 && (await count(g, OVERLAY)) === 0, 20_000)
    await settle(1500)
    assert.equal(g.reloads.length, 0)
    assert.equal(await ev<string>(g, 'window.__marker'), 'boot-doc')
    assert.ok(g.net.opened - openedBefore >= 2, `сокет без cookie + едно тихо ново свързване: ${g.net.opened - openedBefore}`)
    assert.ok(g.net.opened - openedBefore <= 3, `най-много едно тихо ново свързване: ${g.net.opened - openedBefore}`)
    assert.equal(await maxLive(g), 1)
  })

  await check('[N6] активна игра на Белот: (а) кратко прекъсване → тих resume без екран; (б) boot със спрян сървър → играта се възстановява без reload', async () => {
    const a = await mk('n6')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await ev(a, `__sendLive(${JSON.stringify({ type: 'create_private_room', stake, isLocked: false, waitMinutes: 15, manualStart: true })})`)
    await wait('частна маса', async () => (await received(a, 'private_room_updated')).length > 0, 15_000)
    // Ботове само от играч на същия отбор: домакинът (А) добавя партньор, втори човек сяда в Б и добавя бот.
    const privateRoomId = (await received<{ room: { id: string } }>(a, 'private_room_updated')).at(-1)!.room.id
    const b = await mk('n6b')
    await gotoLobby(b)
    await ev(b, `__sendLive(${JSON.stringify({ type: 'join_private_room', privateRoomId, team: 'B', slotIndex: 0 })})`)
    await wait('втори играч в масата', async () => (await received<{ room: { slots: Array<{ team: string; occupant: unknown }> } }>(b, 'private_room_updated')).some((f) => f.room.slots.some((s) => s.team === 'B' && s.occupant !== null)), 15_000)
    await ev(b, `__sendLive(${JSON.stringify({ type: 'add_bot_to_private_room_team', team: 'B' })})`)
    await settle(700)
    await ev(a, `__sendLive(${JSON.stringify({ type: 'add_bot_to_private_room_team', team: 'A' })})`)
    await settle(900)
    await ev(a, `__sendLive(${JSON.stringify({ type: 'start_private_room' })})`)
    await wait('игра', async () => (await received<{ game?: unknown }>(a, 'room_snapshot')).some((f) => f.game), 30_000).catch(async (error) => {
      const frames = await ev<Array<{ type: string; message?: string; code?: string }>>(a, '__w.received.map((f) => ({ type: f.type, message: f.message, code: f.code }))')
      throw new Error(`${error instanceof Error ? error.message : String(error)} · получени: ${JSON.stringify(frames.slice(-12))}`)
    })
    const roomId = (await received<{ roomId: string }>(a, 'room_snapshot')).at(-1)!.roomId
    await settle(2000)

    // (а) кратко прекъсване в игра: досегашният тих resume (флагът не го засяга), без екрана на първото свързване
    await ev(a, 'window.__marker = "game-doc"')
    const resumedBefore = (await received(a, 'room_resumed')).length
    a.reloads.length = 0
    dropOnce(a)
    await wait('resume', async () => (await received(a, 'room_resumed')).length > resumedBefore, 30_000)
    assert.equal(await count(a, OVERLAY), 0, 'без цял екран при кратко прекъсване в игра')
    assert.equal(a.reloads.length, 0)
    assert.equal(await ev<string>(a, 'window.__marker'), 'game-doc')

    // (б) нова страница със спрян сървър при активна игра
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    await settle(5_000)
    assert.equal(a.reloads.length, 0, 'без reload докато сървърът е недостъпен')
    allow(a)
    // Както при обикновено зареждане: сървърът праща `session_in_game`, а клиентът предлага връщане в играта („Върни се“).
    await a.page.locator('[data-session-rejoin="1"]').waitFor({ state: 'visible', timeout: 45_000 })
    assert.equal(a.reloads.length, 0, 'без reload до предложението за връщане в играта')
    await a.page.locator('[data-session-rejoin="1"]').click()
    await wait('игра след възстановяване', async () => (await received<{ roomId: string; game?: unknown }>(a, 'room_snapshot')).some((f) => f.roomId === roomId && f.game), 45_000).catch(async (error) => {
      const frames = await ev<Array<{ type: string; message?: string; code?: string; roomId?: string }>>(a, '__w.received.map((f) => ({ type: f.type, message: f.message, code: f.code, roomId: f.roomId }))')
      const sent = await ev<string[]>(a, '__w.sent.map((m) => m.type + (m.__open ? "" : "(closed)"))')
      throw new Error(`${error instanceof Error ? error.message : String(error)} · получени: ${JSON.stringify(frames.slice(-10))} · изпратени: ${sent.join()} · екран: ${await count(a, OVERLAY)} · reload: ${a.reloads.join()}`)
    })
    await wait('екранът изчезва', async () => (await count(a, OVERLAY)) === 0, 20_000)
    await settle(1500)
    assert.equal(a.reloads.length, 0, 'без reload и при активна игра')
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    assert.equal(await maxLive(a), 1)
    assert.equal((await received(a, 'connected')).length, 1)
  })

  await check('[N7] аварийно изключване: флаг 0 по време на цикъла не го прекъсва (без reload); следващият boot е досегашният (reload)', async () => {
    const a = await mk('n7')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    await setFlags({}) // аварийно изключване, докато страницата е в цикъл (още не го знае)
    await settle(5_000)
    assert.equal(a.reloads.length, 0, 'работещият цикъл не е прекъснат')
    allow(a)
    await wait('възстановено', async () => (await liveSockets(a)) === 1 && (await count(a, OVERLAY)) === 0, 45_000)
    await wait('новото състояние на флаговете', async () => (await received<{ netFlags?: { flags?: Record<string, number> } }>(a, 'connected')).some((f) => (f.netFlags?.flags?.firstConnectNoReload ?? 0) === 0), 15_000)
    await settle(1500)
    assert.equal(a.reloads.length, 0, 'цикълът в ход завърши без reload')
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    const saved = JSON.parse((await storage(a, LAST_KNOWN)) ?? 'null') as { flags: Record<string, number> } | null
    assert.deepEqual(saved?.flags, {}, 'запомненото състояние е обновено (kill switch)')
    // следващият boot със спрян сървър: флагът вече е 0 → досегашният път (reload при възстановяване)
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    allow(a)
    await wait('legacy reload', async () => a.reloads.length >= 1, 45_000)
    assert.ok(['ws', 'health'].includes(viaOf(a.reloads[0]!) ?? ''), `via: ${a.reloads[0]}`)
    await setFlags({ firstConnectNoReload: 100 })
  })

  await check('[N9] състезанието преди първото затваряне: екран + /health OK (×2) БЕЗ reload; сокетът се отваря → екранът изчезва; начално състояние веднъж', async () => {
    const a = await mk('n9')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    await bootOfflineScreenRace(a, 9_500)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 10_000)
    await wait('два /health при още несъздаден сокет', async () => apiCalls(a, '/health') >= 2, 15_000) // досега: reload via=health след първия
    await settle(400)
    assert.equal(a.reloads.length, 0, `без reload преди първото затваряне: ${a.reloads.join()}`)
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    assert.equal(await socketsTotal(a), 0, 'boot още не е свързал (гост статусът е бавен) — /health не изпреварва свързването')
    await wait('boot свързването', async () => (await liveSockets(a)) === 1, 20_000)
    await wait('екранът изчезва', async () => (await count(a, OVERLAY)) === 0, 20_000)
    await settle(2_500)
    assert.equal(a.reloads.length, 0)
    assert.equal(await ev<string>(a, 'window.__marker'), 'boot-doc')
    assert.equal(await socketsTotal(a), 1, 'един сокет (без допълнителни опити)')
    assert.equal(await maxLive(a), 1)
    assert.equal((await received(a, 'connected')).length, 1)
    assert.equal(apiCalls(a, '/api/auth/me'), 2, 'boot + начално състояние (точно веднъж)')
    assert.equal(apiCalls(a, '/api/settings/public'), 2, 'boot + начално състояние (точно веднъж)')
    assert.equal(apiCalls(a, '/api/guest/trial-status'), 1, 'boot (регистриран: без гост refresh)')
    await endOfflineScreenRace(a)
  })

  await check('[N10] връщане от Stripe / чакаща поръчка → досегашният защитен път: reload при възстановяване (без цикъл на първото свързване)', async () => {
    const a = await mk('n10')
    await gotoLobby(a)
    await wait('флаг от сървъра', async () => await flagReceived(a, 100), 15_000)
    // (а) връщане от Stripe: адресът носи payment=success&session_id
    a.net.blocked = true
    a.reloads.length = 0
    await a.page.goto(`${origin}/lobby?payment=success&session_id=cs_e2e_first_connect`, { waitUntil: 'domcontentloaded' })
    await acceptConsent(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    await settle(4_500) // здрав /health докато сокетът е затворен
    allow(a)
    await wait('досегашният reload (Stripe)', async () => a.reloads.length >= 1, 45_000)
    assert.ok(['ws', 'health'].includes(viaOf(a.reloads[0]!) ?? ''), `via: ${a.reloads[0]}`)
    await liveSocketReady(a)
    // (б) чакаща поръчка за персонализация от предишно посещение
    // Реална чакаща поръчка (забавен webhook / временна грешка) остава запомнена; несъществуващ id би бил изчистен от попъпа
    // още при boot проверката („не е намерена“ → markResultShown) — затова проверката на поръчката връща временна грешка.
    await a.page.route('**/api/profile-customization**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"ok":false}' }))
    await ev(a, "localStorage.setItem('pika.profileCustomization.pendingCheckout', 'cs_e2e_pending')")
    await bootDown(a)
    await wait('екран', async () => (await count(a, OVERLAY)) === 1, 15_000)
    allow(a)
    await wait('досегашният reload (чакаща поръчка)', async () => a.reloads.length >= 1, 45_000)
    assert.ok(['ws', 'health'].includes(viaOf(a.reloads[0]!) ?? ''), `via: ${a.reloads[0]}`)
    await ev(a, "localStorage.removeItem('pika.profileCustomization.pendingCheckout')").catch(() => undefined)
  })

  await check('[N8] без JS грешки по време на сценариите', async () => {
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

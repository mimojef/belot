/**
 * checkPwaSafeAppE2E.ts — S2В (net-recovery): окабеляването на `pwaSafe` в РЕАЛНОТО приложение (Chromium + изолиран бекенд + продукционен bundle).
 *
 * Истинският main.ts: слушателят на `vite:preloadError` → ReloadGate (`chunk_failure`) → презареждане на ТЕКУЩИЯ адрес. Флагът `pwaSafe` се
 * включва през ИСТИНСКИЯ файл `database/diagnostics/net-flags.json` (клас B — моментален). Истинският Service Worker (смяна на контролера
 * между табове) е в checkPwaSafeE2E.ts; тук Service Worker-ът не може да бъде сменян (bundle-ът е един).
 *
 *  [A1] флагът по подразбиране (няма файл): vite:preloadError не прави нищо (досега няма handler)
 *  [A2] pwaSafe = 100, чисто лоби: reload на ТЕКУЩИЯ адрес (не /lobby?offlineReload=…); handler-ът не вика preventDefault; повторен след reload → спрян (1/10 мин)
 *  [A3] pwaSafe = 100, неизпратена чернова: без reload и БЕЗ лента „Презареди страницата“; след изчистване + скрита страница → reload
 *  [A4] без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkPwaSafeAppE2E.ts [--skip-build]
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
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// `__w.shiftMs` измества Date.now() на страницата (дълго отсъствие); `maxLive` = най-много едновременно живи (CONNECTING/OPEN) сокети.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], received: [], doc: Math.random().toString(36).slice(2), maxLive: 0, shiftMs: 0 }; globalThis.__w = W;
const realNow = Date.now.bind(Date); Date.now = () => realNow() + W.shiftMs;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  W.maxLive = Math.max(W.maxLive, W.sockets.filter((s) => s.readyState <= 1).length);
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (f.type === 'net_flags' || f.type === 'connected' || /^ludo_/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
// Видимостта на страницата може да се подмени от теста (в headless всички страници са „видими“).
globalThis.__setHidden = (hidden) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') }); document.dispatchEvent(new Event('visibilitychange')); };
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
const HOUR = 3_600_000
type Net = { blocked: boolean; opened: number; all: Set<{ page: WebSocketRoute; server: WebSocketRoute }>; holdAuth: Promise<void> | null; releaseAuth: (() => void) | null; authRequests: number }
type Tab = { page: Page; errors: string[]; reloads: string[] }
type Peer = { tag: string; id: string; cookie: string; context: BrowserContext; tabs: Tab[]; net: Net }
const OVERLAY = '[data-offline-overlay="1"]'
const PILL = '[data-connection-recovering-banner="1"]'
const BTN = '#offline-retry-btn'
const BAR = '[data-lobby-connection-bar="1"]'
const HELD_BAR = '[data-lobby-connection-bar="1"][data-lobby-bar-kind="reloadHeld"]'
const HELD_BTN = '[data-lobby-bar-action="reload"]'
const LUDO_HELD_BAR = '[data-ludo-connection-bar="1"][data-ludo-bar-kind="reloadHeld"]'
const LUDO_HELD_BTN = '[data-ludo-bar-action="reload"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'
const HELD_BASE = 'Страницата трябва да се презареди.'
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))
const DRAFT = 'Недовършено съобщение преди прекъсването'

async function newTab(p: Pick<Peer, 'context'>): Promise<Tab> {
  const page = await p.context.newPage()
  const tab: Tab = { page, errors: [], reloads: [] }
  page.on('pageerror', (e) => tab.errors.push(e.message))
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) tab.reloads.push(req.url()) })
  return tab
}
async function acceptConsent(page: Page): Promise<void> { await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {}) }
async function gotoLobby(tab: Tab): Promise<void> {
  await tab.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
  await acceptConsent(tab.page)
  await tab.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  await wait('live socket', async () => await tab.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
async function peer(tag: string, tabCount = 1): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `reload-policy-${tag}-${randomUUID()}@example.test`, password: 'ReloadPol1!', displayName: `RP${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  // Лоби чатът е само за екипа: роля pika_team отключва писането (чернова в лоби чата е нужна за сценариите).
  db((d) => d.prepare("UPDATE accounts SET role = 'pika_team' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  // Стая на „Човече“ изисква баланс (като в lobby E2E); лоби чатът — роля pika_team.
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const net: Net = { blocked: false, opened: 0, all: new Set(), holdAuth: null, releaseAuth: null, authRequests: 0 }
  const context = await browser.newContext({ viewport: DESKTOP })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  // Проверката на сесията (/api/auth/me) може да се задържи — за сценария „синхронизацията е в ход, докато минава времето“.
  await context.route('**/api/auth/me', async (route) => {
    net.authRequests += 1
    if (net.holdAuth !== null) await net.holdAuth
    await route.continue()
  })
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    const server = ws.connectToServer()
    const entry = { page: ws, server }
    net.all.add(entry)
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => ws.send(m))
    ws.onClose(() => { net.all.delete(entry); server.close() })
    server.onClose(() => { net.all.delete(entry); try { ws.close() } catch { /* вече затворена */ } })
  })
  await context.addInitScript(INIT_SCRIPT)
  const p: Peer = { tag, id, cookie, context, tabs: [], net }
  for (let i = 0; i < tabCount; i++) { const tab = await newTab(p); p.tabs.push(tab); await gotoLobby(tab) }
  return p
}

const ev = <T>(t: Tab, expr: string) => t.page.evaluate(expr) as Promise<T>
const count = (t: Tab, selector: string) => t.page.locator(selector).count()
const docOf = (t: Tab) => ev<string>(t, '__w.doc')
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const hasFlag = (t: Tab, name: string, value: number) => ev<boolean>(t, `__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`)
const storageGet = (t: Tab, area: 'local' | 'session', key: string) => ev<string | null>(t, `${area}Storage.getItem(${JSON.stringify(key)})`)
const LOOP_KEY = 'pika.net.reload.log'
const CHUNK_KEY = 'pika.net.chunk.reload.log'
const typeDraft = async (t: Tab, text = DRAFT): Promise<void> => { const input = t.page.locator(CHAT_INPUT).first(); await input.click(); await input.fill(''); await input.type(text, { delay: 3 }); await settle(700) }
/** Истинското събитие, което Vite изпраща при недостъпен chunk; true = никой не е извикал preventDefault. */
const chunkFail = (t: Tab) => ev<boolean>(t, "window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))")
const waitFlag = (t: Tab, value: number) => wait('флаг при клиента', async () => await hasFlag(t, 'pwaSafe', value), 20_000)
const waitNewDocument = (t: Tab, previous: string) => wait('нов документ (reload)', async () => { try { return (await docOf(t)) !== previous } catch { return false } }, 30_000)
const blurAll = (t: Tab) => ev(t, 'document.activeElement && document.activeElement.blur()')

console.log('\ncheckPwaSafeAppE2E\n')
try {
  const all: Peer[] = []
  const mk = async (tag: string, tabs = 1) => { const p = await peer(tag, tabs); all.push(p); return p }

  await check('[A1] флагът по подразбиране: vite:preloadError не презарежда (няма handler досега)', async () => {
    const p = await mk('a1'); const t = p.tabs[0]!
    const doc = await docOf(t)
    assert.equal(await chunkFail(t), true)
    await settle(3_000)
    assert.equal(await docOf(t), doc, 'същият документ'); assert.equal(t.reloads.length, 0)
    assert.equal(await storageGet(t, 'session', CHUNK_KEY), null); assert.equal(await storageGet(t, 'session', LOOP_KEY), null)
  })

  await setFlags({ pwaSafe: 100 })
  await settle(1500) // fs.watch → net_flags

  await check('[A2] pwaSafe=100, чисто лоби: reload на ТЕКУЩИЯ адрес; без preventDefault; повторен след reload → спрян', async () => {
    const p = await mk('a2'); const t = p.tabs[0]!
    await waitFlag(t, 100)
    await blurAll(t)
    const doc = await docOf(t)
    assert.equal(await chunkFail(t), true, 'handler-ът не вика preventDefault')
    await waitNewDocument(t, doc)
    await t.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    assert.equal(new URL(t.page.url()).pathname, '/lobby', 'същият адрес')
    assert.equal(t.reloads.length, 0, 'без /lobby?offlineReload=… — това не е reload заради прекъсване')
    assert.equal(JSON.parse((await storageGet(t, 'session', CHUNK_KEY))!).length, 1, 'chunk журналът е записан')
    assert.equal(JSON.parse((await storageGet(t, 'session', LOOP_KEY))!).length, 1, 'общият loop guard е записан')
    // същият chunk пак липсва → без втори reload
    const doc2 = await docOf(t)
    await waitFlag(t, 100); await blurAll(t)
    await chunkFail(t)
    await settle(3_000)
    assert.equal(await docOf(t), doc2, 'повторен chunk_failure за 10 мин не върти страницата'); assert.equal(t.reloads.length, 0)
  })

  await check('[A3] pwaSafe=100, чернова в лоби чата: без reload и без лента „Презареди страницата“; изчистена + скрита → reload', async () => {
    const p = await mk('a3'); const t = p.tabs[0]!
    await waitFlag(t, 100)
    await typeDraft(t)
    const doc = await docOf(t)
    await chunkFail(t)
    await settle(3_000)
    assert.equal(await docOf(t), doc, 'без reload'); assert.equal(await count(t, HELD_BAR), 0, 'отложеното обновяване не показва „Презареди страницата“')
    assert.equal(await count(t, OVERLAY), 0); assert.equal(await count(t, PILL), 0)
    assert.equal(await t.page.locator(CHAT_INPUT).first().inputValue(), DRAFT, 'написаното е на място')
    // скрита страница, но чернова още има → пак чака
    await ev(t, '__setHidden(true)'); await settle(1_500)
    assert.equal(await docOf(t), doc, 'скрита, но с чернова → чака')
    assert.equal(await count(t, HELD_BAR), 0, 'и при повторния преглед (скрита страница) няма лента „Презареди страницата“ — обновяването не е прекъсване на връзката')
    assert.equal(await count(t, OVERLAY), 0)
    await ev(t, '__setHidden(false)')
    await t.page.locator(CHAT_INPUT).first().fill(''); await settle(700); await blurAll(t)
    await ev(t, '__setHidden(true)')
    await waitNewDocument(t, doc)
    assert.equal(t.reloads.length, 0, 'без /lobby?offlineReload=…')
  })

  await check('[A4] без JS грешки', async () => {
    for (const p of all) for (const t of p.tabs) assert.equal(t.errors.length, 0, `${p.tag}: ${t.errors.join(' | ')}`)
  })
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

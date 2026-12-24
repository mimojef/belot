/**
 * checkShopBannerOffersBootstrapBrowser.ts
 *
 * „Празнични оферти“ — банерът при ОТВАРЯНЕ на сайта: без изкуствено забавяне (2,5 s) и без HTTP заявка —
 * офертата идва по WebSocket със самото свързване. РЕАЛНИЯТ клиент (Vite) в Chromium срещу РЕАЛНИЯ сървър.
 *
 *   L1. има оферта → банерът се показва веднага след появата на лобито (< 1,5 s), без GET за списъка
 *   L2. няма оферта → лобито се появява нормално, без банер и без GET за списъка
 *   L3. администраторски преглед запазва приоритета си пред публичната оферта (идва с bootstrap-а)
 *   G1. първите 800 ms банерът НЕ отваря потвърждение (клик в момента на появата); след 800 ms — отваря
 *   G2. ✕ работи веднага (клик в момента на появата затваря)
 *   N1. мрежов проблем (WS не се свързва): лобито не се блокира; закъсняла оферта не изскача върху лобито,
 *       а чака безопасно връщане в лобито (магазин → лоби)
 *   N2. няма JS грешки
 *
 * Изисква свободни портове 3001 и 5173.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type TestUser,
} from './shopHttpHarness.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOffersBootstrapBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const users = {
  l1: await registerUser(server.port, root.databaseFile, 'l1'),
  l2: await registerUser(server.port, root.databaseFile, 'l2'),
  g1: await registerUser(server.port, root.databaseFile, 'g1'),
  g2: await registerUser(server.port, root.databaseFile, 'g2'),
  n1: await registerUser(server.port, root.databaseFile, 'n1'),
}
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/><text x="450" y="250" font-family="Arial" font-size="64" text-anchor="middle" fill="#fde68a" font-weight="bold">ПРАЗНИЧНА ОФЕРТА</text></svg>`)).png().toBuffer()).toString('base64')}`

async function createOffer(name: string, priority: number, activate: boolean): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency: 'every_session' })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })
  if (image.status !== 200) throw new Error(`offer image: ${image.status}`)
  if (activate) {
    const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
    if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  }
  return id
}
const stopOffer = async (id: string) => { const r = await adminApi('POST', `/offers/${id}/stop`, {}); if (r.status !== 200) throw new Error(`stop: ${r.status}`) }

const vite: ChildProcess = spawn(process.execPath, [resolve(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(WEB_PORT), '--strictPort', '--host', 'localhost'], {
  cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'],
})
let viteOutput = ''
vite.stdout?.on('data', (chunk) => { viteOutput += String(chunk) })
vite.stderr?.on('data', (chunk) => { viteOutput += String(chunk) })
{
  const deadline = Date.now() + 60_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    try { ready = (await fetch(`${WEB}/`)).status === 200 } catch { await sleep(300) }
  }
  if (!ready) throw new Error(`Vite не стартира: ${viteOutput.slice(-800)}`)
}
const browser = await chromium.launch({ headless: true })
const problems: string[] = []

type Session = {
  page: Page
  requests: Array<{ method: string; path: string }>
  setLink: (up: boolean) => void
  pushesSeen: () => number
}
async function openSession(user: TestUser, opts: { linkUp?: boolean; initScript?: string; connectDelayMs?: number } = {}): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = user.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  if (opts.initScript !== undefined) await page.addInitScript(opts.initScript)
  const requests: Array<{ method: string; path: string }> = []
  let pushes = 0
  let linkUp = opts.linkUp ?? true
  const open: Array<{ client: import('playwright').WebSocketRoute; upstream: import('playwright').WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    // Бавна мрежа: връзката със сървъра се установява едва след connectDelayMs; дотогава съобщенията на страницата се пазят.
    const pending: Array<string | Buffer> = []
    let upstream: import('playwright').WebSocketRoute | null = null
    client.onMessage((message) => { if (upstream === null) pending.push(message); else upstream.send(message) })
    client.onClose(() => { void upstream?.close() })
    const connect = (): void => {
      const up = client.connectToServer()
      upstream = up
      up.onMessage((message) => {
        try {
          if ((JSON.parse(String(message)) as { type?: string }).type === 'shop_banner_offers') pushes += 1
        } catch { /* не е JSON */ }
        client.send(message)
      })
      up.onClose(() => { void client.close() })
      for (const message of pending.splice(0)) up.send(message)
      open.push({ client, upstream: up })
    }
    if ((opts.connectDelayMs ?? 0) > 0) setTimeout(connect, opts.connectDelayMs)
    else connect()
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port === String(API_PORT) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname })
  })
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return {
    page, requests, pushesSeen: () => pushes,
    setLink: (up) => { linkUp = up; if (!up) for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() } },
  }
}
async function waitFor(label: string, probe: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await sleep(100)
  }
  throw new Error(`Изтече времето: ${label}`)
}
const listRequests = (s: Session) => s.requests.filter((r) => r.method === 'GET' && r.path.includes('/banner-offers')).length
const bannerCount = (s: Session) => s.page.locator('[data-banner-offer-open]').count()
const shownOfferId = (s: Session) => s.page.locator('[data-banner-offer-open]').first().getAttribute('data-banner-offer-open')

/** Кликва автоматично в МОМЕНТА на появата на елемента (MutationObserver) и записва времената. */
const autoClickScript = (selector: string) => `(function () {
  window.__autoClick = { at: null, shownAt: null };
  var obs = new MutationObserver(function () {
    var el = document.querySelector(${JSON.stringify(selector)});
    var banner = document.querySelector('[data-banner-offer-open]');
    if (banner && window.__autoClick.shownAt === null) window.__autoClick.shownAt = performance.now();
    if (el && window.__autoClick.at === null) { window.__autoClick.at = performance.now(); el.click(); }
  });
  obs.observe(document, { childList: true, subtree: true });
})();`

const offerL1 = await createOffer('Зареждане Л1', 10, true)

await t.check('[L1] оферта има → банерът се показва веднага след лобито (< 1,5 s), без GET за списъка', async () => {
  const s = await openSession(users.l1)
  await s.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  const lobbyAt = Date.now()
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 10_000 })
  const delay = Date.now() - lobbyAt
  t.assertEqual(await shownOfferId(s), offerL1, 'показва се офертата')
  t.assert(delay < 1500, `банерът се появява ${delay} ms след лобито (беше ≥ 2,5 s)`)
  await sleep(1500)
  t.assertEqual(listRequests(s), 0, 'без HTTP заявка за списъка при зареждане')
  await s.page.context().close()
})

await t.check('[L3] администраторски преглед запазва приоритета си пред публичната оферта (идва с bootstrap-а, без HTTP)', async () => {
  const draft = await createOffer('Преглед П', 1, false)
  const preview = await adminApi('PUT', '/preview', { discountCampaignId: null, offerIds: [draft] })
  t.assertEqual(preview.status, 200, 'преглед на оферта')
  const s = await openSession(admin)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), draft, 'първо се показва прегледът (приоритет 1), не публичната (10)')
  t.assertEqual(await s.page.locator('[data-banner-offer-preview="1"]').count(), 1, 'лента „ПРЕГЛЕД“')
  await sleep(1500)
  t.assertEqual(listRequests(s), 0, 'без HTTP заявка за списъка')
  await s.page.context().close()
  await adminApi('DELETE', '/preview')
  await adminApi('DELETE', `/offers/${draft}`)
})

await t.check('[G1] първите 800 ms банерът не отваря потвърждение; след това отваря', async () => {
  const s = await openSession(users.g1, { initScript: autoClickScript('[data-banner-offer-open]') })
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await sleep(150)
  const clicked = await s.page.evaluate('window.__autoClick') as { at: number | null; shownAt: number | null }
  t.assert(clicked.at !== null && clicked.shownAt !== null && clicked.at - clicked.shownAt < 800, 'автоматичният клик е в първите 800 ms')
  t.assertEqual(await s.page.locator('[data-banner-offer-buy]').count(), 0, 'потвърждение за покупка не се отваря')
  t.assertEqual(await bannerCount(s), 1, 'банерът остава')
  await sleep(1000)
  await s.page.locator('[data-banner-offer-open]').first().click()
  await s.page.locator('[data-banner-offer-buy]').first().waitFor({ timeout: 5000 })
  await s.page.context().close()
})

await t.check('[G2] ✕ работи веднага (клик в момента на появата затваря банера)', async () => {
  const s = await openSession(users.g2, { initScript: autoClickScript('[data-banner-offer-close]') })
  await waitFor('автоматичният клик на ✕', async () => ((await s.page.evaluate('window.__autoClick')) as { at: number | null }).at !== null, 60_000)
  await sleep(300)
  const clicked = await s.page.evaluate('window.__autoClick') as { at: number | null; shownAt: number | null }
  t.assert(clicked.shownAt !== null && clicked.at !== null && clicked.at - clicked.shownAt < 800, 'клик на ✕ в първите 800 ms')
  t.assertEqual(await bannerCount(s), 0, '✕ затвори банера веднага')
  await s.page.context().close()
})

await t.check('[N1] бавна мрежа: лобито не се блокира; закъсняла оферта не изскача върху лобито, а чака безопасно връщане', async () => {
  // WebSocket-ът се свързва едва след 5 s (> 3 s прозорец от стартирането на лобито); дотогава лобито е налично.
  const s = await openSession(users.n1, { connectDelayMs: 5000 })
  await s.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await bannerCount(s), 0, 'без връзка няма банер, а лобито е налично')
  await waitFor('bootstrap след забавената връзка', () => s.pushesSeen() >= 1, 60_000)
  await sleep(2000)
  t.assertEqual(await bannerCount(s), 0, 'закъсняла оферта не изскача върху вече интерактивното лоби')
  await s.page.locator('[data-lobby-nav-shop]').first().click()
  await s.page.locator('[data-shop-tab="coins"]').first().waitFor({ timeout: 40_000 })
  await s.page.locator('[data-lobby-nav-lobby]').first().click()
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 10_000 })
  t.assertEqual(await shownOfferId(s), offerL1, 'при безопасно връщане в лобито офертата се показва')
  await s.page.context().close()
})

await t.check('[L2] няма оферта → лобито се появява нормално, без банер и без GET за списъка', async () => {
  await stopOffer(offerL1)
  const s = await openSession(users.l2)
  await s.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  await sleep(4000)
  t.assertEqual(await bannerCount(s), 0, 'няма банер')
  t.assertEqual(listRequests(s), 0, 'без HTTP заявка за списъка')
  await s.page.context().close()
})

await t.check('[N2] няма необработени JS грешки', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

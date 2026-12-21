/**
 * checkShopBannerOffersReconnectBrowser.ts
 *
 * „Празнични оферти“ — банер оферти и ПРЕКЪСНАТА WebSocket връзка: РЕАЛНИЯТ клиент (Vite) в Chromium срещу
 * РЕАЛНИЯ сървър. Прекъсването е през Playwright routeWebSocket (връзката се затваря и докато е „down“,
 * новите опити се отказват). Страницата НЕ се презарежда; няма нови заявки за списъка.
 *
 *   C1. оферта СТАРТИРА по време на прекъсване → след възстановяването банерът се показва (синхронизация по WS)
 *   C2. оферта ПРИКЛЮЧВА по време на прекъсване → след възстановяването показаният банер изчезва
 *   C3. остаряло състояние: непоказана оферта приключва по време на прекъсване → връщането в лобито
 *       (докато връзката още е down, и след нея) НЕ я показва
 *   (Закъснял HTTP отговор: началната HTTP проверка е премахната — офертата идва по WebSocket; защитата на HTTP
 *    пътищата (след игра / отваряне на магазина) остава в контролера и е проверена при разработката.)
 *   C4. няма JS грешки; никакви заявки за списъка при reconnect
 *
 * Изисква свободни портове 3001 и 5173.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type Page, type WebSocketRoute } from 'playwright'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type TestUser,
} from './shopHttpHarness.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOffersReconnectBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const buyer = await registerUser(server.port, root.databaseFile, 'buyer')
const buyer2 = await registerUser(server.port, root.databaseFile, 'buyer2')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/><text x="450" y="250" font-family="Arial" font-size="64" text-anchor="middle" fill="#fde68a" font-weight="bold">ПРАЗНИЧНА ОФЕРТА</text></svg>`)).png().toBuffer()).toString('base64')}`

async function createOffer(name: string, priority: number, frequency: string, activate: boolean): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency })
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
  navigations: () => number
  setLink: (up: boolean) => void
  /** Брой `shop_banner_offers` съобщения, ДОСТАВЕНИ на страницата през ТАЗИ сесия (всички връзки). */
  pushesSeen: () => number
  /** true = push-овете на сървъра не стигат до страницата (за изолиране на HTTP състезание). */
  setDropPushes: (drop: boolean) => void
}
async function openSession(
  user: TestUser,
  opts: { linkUp: boolean; dropPushes?: boolean; beforeGoto?: (page: Page) => Promise<void> },
): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = user.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  const requests: Array<{ method: string; path: string }> = []
  let navigations = 0
  let pushes = 0
  let linkUp = opts.linkUp
  let dropPushes = opts.dropPushes ?? false
  const open: Array<{ client: WebSocketRoute; upstream: WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    const upstream = client.connectToServer()
    upstream.onMessage((message) => {
      try {
        if ((JSON.parse(String(message)) as { type?: string }).type === 'shop_banner_offers') {
          if (dropPushes) return
          pushes += 1
        }
      } catch { /* не е JSON */ }
      client.send(message)
    })
    client.onMessage((message) => upstream.send(message))
    client.onClose(() => { void upstream.close() })
    upstream.onClose(() => { void client.close() })
    open.push({ client, upstream })
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1 })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port === String(API_PORT) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname })
  })
  await opts.beforeGoto?.(page)
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return {
    page, requests, navigations: () => navigations, pushesSeen: () => pushes,
    setDropPushes: (drop) => { dropPushes = drop },
    setLink: (up) => {
      linkUp = up
      if (!up) {
        for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() }
      }
    },
  }
}
async function waitFor(label: string, probe: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await sleep(120)
  }
  throw new Error(`Изтече времето: ${label}`)
}
const count = (s: Session, method: string, part: string) => s.requests.filter((r) => r.method === method && r.path.includes(part)).length
const bannerCount = (s: Session) => s.page.locator('[data-banner-offer-open]').count()
const shownOfferId = (s: Session) => s.page.locator('[data-banner-offer-open]').first().getAttribute('data-banner-offer-open')

let session!: Session
let reconnectListRequests = 0

await t.check('[C1] оферта СТАРТИРА по време на прекъсване → след възстановяването банерът се показва (без презареждане и без HTTP за списъка)', async () => {
  session = await openSession(buyer, { linkUp: true })
  await session.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  await sleep(4000) // първоначалната проверка е минала; няма оферти
  t.assertEqual(await bannerCount(session), 0, 'преди прекъсването няма банер')
  const navBefore = session.navigations()
  const listBefore = count(session, 'GET', '/banner-offers')
  session.setLink(false)
  await sleep(1500)
  const offerA = await createOffer('Reconnect А (стартира при прекъсване)', 10, 'once_per_profile', true)
  await sleep(2500)
  t.assertEqual(await bannerCount(session), 0, 'докато връзката е прекъсната, банер няма как да дойде')
  const pushesBefore = session.pushesSeen()
  session.setLink(true)
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(session), offerA, 'след reconnect се показва стартиралата офeрта')
  t.assertEqual(session.pushesSeen() > pushesBefore, true, 'синхронизацията е станала с push от сървъра при свързване')
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
  reconnectListRequests += count(session, 'GET', '/banner-offers') - listBefore
  t.assertEqual(count(session, 'GET', '/banner-offers'), listBefore, 'без HTTP заявка за списъка при reconnect')
  ;(session as Session & { offerA?: string }).offerA = offerA
})

await t.check('[C2] оферта ПРИКЛЮЧВА по време на прекъсване → след възстановяването показаният банер изчезва', async () => {
  const offerA = (session as Session & { offerA?: string }).offerA as string
  const navBefore = session.navigations()
  const listBefore = count(session, 'GET', '/banner-offers')
  t.assertEqual(await bannerCount(session), 1, 'банерът е показан преди прекъсването')
  session.setLink(false)
  await sleep(1500)
  await stopOffer(offerA)
  await sleep(2000)
  t.assertEqual(await bannerCount(session), 1, 'докато връзката е прекъсната, банерът още стои (клиентът не знае)')
  session.setLink(true)
  await waitFor('банерът изчезна след reconnect', async () => (await bannerCount(session)) === 0, 60_000)
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
  reconnectListRequests += count(session, 'GET', '/banner-offers') - listBefore
  t.assertEqual(count(session, 'GET', '/banner-offers'), listBefore, 'без HTTP заявка за списъка при reconnect')
})

await t.check('[C3] непоказана оферта приключва по време на прекъсване → връщането в лобито не я показва (нито при down, нито след reconnect)', async () => {
  await session.page.locator('[data-lobby-nav-shop]').first().click()
  await session.page.locator('[data-shop-tab="coins"]').first().waitFor({ timeout: 40_000 })
  const offerB = await createOffer('Reconnect Б (приключва при прекъсване)', 10, 'once_per_profile', true)
  await sleep(2500) // push-ът е пристигнал; в магазина не се показва (чака лобито)
  t.assertEqual(await bannerCount(session), 0, 'в магазина банер няма')
  session.setLink(false)
  await sleep(1500)
  await stopOffer(offerB)
  // връщане в лобито, докато връзката е прекъсната: известният (вече остарял) списък не бива да се показва
  await session.page.evaluate(`document.querySelector('[data-lobby-nav-lobby]')?.click()`)
  await sleep(3000)
  t.assertEqual(await bannerCount(session), 0, 'при прекъсната връзка остарялата оферта не се показва')
  const listBefore = count(session, 'GET', '/banner-offers')
  const pushesBefore = session.pushesSeen()
  session.setLink(true)
  await waitFor('синхронизация след reconnect', () => session.pushesSeen() > pushesBefore, 60_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(session), 0, 'след reconnect прекратената оферта не се показва')
  reconnectListRequests += count(session, 'GET', '/banner-offers') - listBefore
})

await t.check('[C4] без JS грешки; при reconnect няма заявки за списъка', () => {
  t.assertEqual(problems, [], 'pageerror')
  t.assertEqual(reconnectListRequests, 0, 'заявки за списъка при reconnect')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

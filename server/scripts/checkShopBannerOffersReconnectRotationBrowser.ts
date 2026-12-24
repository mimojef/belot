/**
 * checkShopBannerOffersReconnectRotationBrowser.ts
 *
 * „Празнични оферти“ — две активни банер оферти, затваряне, прекъсване и възстановяване на WebSocket и
 * НОВА сесия. РЕАЛНИЯТ клиент (Vite) в Chromium срещу РЕАЛНИЯ сървър; прекъсването е през routeWebSocket.
 *
 *   Q1. две активни оферти (X приоритет 10, Y приоритет 20): показва се първата (X)
 *   Q2. потребителят затваря X; WebSocket прекъсва и се възстановява (два пъти) → Y НЕ се появява заради reconnect;
 *       страницата не е презареждана; няма нови „показано“ и заявки за списъка; сървърната история не се променя
 *   Q3. действително нова сесия (ново зареждане на страницата) → показва се втората (Y); следващата сесия → пак X
 *   Q4. администраторски преглед с предимство: след същите reconnect-и прегледът остава пръв при нова сесия
 *   Q5. няма JS грешки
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

const t = createTestRunner('checkShopBannerOffersReconnectRotationBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const user = await registerUser(server.port, root.databaseFile, 'rot')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/></svg>`)).png().toBuffer()).toString('base64')}`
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
const historyRows = (profileId: string): Array<{ offer_id: string; last_shown_at: string }> =>
  db.prepare('SELECT offer_id, last_shown_at FROM shop_banner_offer_frequency WHERE profile_id = ? ORDER BY offer_id').all(profileId) as Array<{ offer_id: string; last_shown_at: string }>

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
  pushesSeen: () => number
  reload: () => Promise<void>
  close: () => Promise<void>
}
async function openSession(who: TestUser): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = who.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  const requests: Array<{ method: string; path: string }> = []
  let navigations = 0
  let pushes = 0
  let linkUp = true
  const open: Array<{ client: WebSocketRoute; upstream: WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    const upstream = client.connectToServer()
    upstream.onMessage((message) => {
      try {
        if ((JSON.parse(String(message)) as { type?: string }).type === 'shop_banner_offers') pushes += 1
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
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return {
    page, requests, navigations: () => navigations, pushesSeen: () => pushes,
    setLink: (up) => { linkUp = up; if (!up) for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() } },
    reload: async () => { await page.reload({ waitUntil: 'domcontentloaded', timeout: 120_000 }) },
    close: () => context.close(),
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
const bannerCount = (s: Session) => s.page.locator('[data-banner-offer-open]').count()
const shownOfferId = (s: Session) => s.page.locator('[data-banner-offer-open]').first().getAttribute('data-banner-offer-open')
const count = (s: Session, method: string, part: string) => s.requests.filter((r) => r.method === method && r.path.includes(part)).length
async function closeBanner(s: Session): Promise<void> {
  await sleep(900) // отчитането „показано“ е пратено и записано
  await s.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('банерът е затворен', async () => (await bannerCount(s)) === 0)
}
async function dropAndRestore(s: Session): Promise<void> {
  const before = s.pushesSeen()
  s.setLink(false)
  await sleep(1500)
  s.setLink(true)
  await waitFor('синхронизация след възстановяване', () => s.pushesSeen() > before, 60_000)
  await sleep(2500)
}

const offerX = await createOffer('Две оферти X', 10, true)
const offerY = await createOffer('Две оферти Y', 20, true)
let session!: Session

await t.check('[Q1] две активни оферти: показва се първата (X)', async () => {
  session = await openSession(user)
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(session), offerX, 'първа е X (невиждана, по-нисък приоритет)')
})

await t.check('[Q2] затваряне + прекъсване/възстановяване на WS (×2): втората не се появява заради reconnect; история и заявки непроменени', async () => {
  await closeBanner(session)
  await waitFor('X записана в историята', () => historyRows(user.profileId).some((row) => row.offer_id === offerX), 10_000)
  const history = JSON.stringify(historyRows(user.profileId))
  const navBefore = session.navigations()
  const shownPostsBefore = count(session, 'POST', '/shown')
  const listBefore = count(session, 'GET', '/banner-offers')
  await dropAndRestore(session)
  t.assertEqual(await bannerCount(session), 0, 'след първия reconnect няма банер (Y не се показва)')
  await dropAndRestore(session)
  t.assertEqual(await bannerCount(session), 0, 'след втория reconnect няма банер')
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
  t.assertEqual(count(session, 'POST', '/shown'), shownPostsBefore, 'reconnect не отчита ново показване')
  t.assertEqual(count(session, 'GET', '/banner-offers'), listBefore, 'без заявка за списъка')
  t.assertEqual(JSON.stringify(historyRows(user.profileId)), history, 'сървърната история на показванията е непроменена')
  t.assertEqual(historyRows(user.profileId).some((row) => row.offer_id === offerY), false, 'Y не е записана като показана')
})

await t.check('[Q3] нова сесия (ново зареждане) → втората (Y); следващата → пак първата (X)', async () => {
  await session.reload()
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(session), offerY, 'в новата сесия се показва Y (X е видяна по-скоро)')
  await closeBanner(session)
  await waitFor('Y записана в историята', () => historyRows(user.profileId).some((row) => row.offer_id === offerY), 10_000)
  await dropAndRestore(session)
  t.assertEqual(await bannerCount(session), 0, 'и тук reconnect не връща оферта')
  await session.reload()
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(session), offerX, 'следващата нова сесия → пак X (кръгова)')
  await session.close()
})

await t.check('[Q4] администраторски преглед с предимство: остава пръв при нова сесия, след reconnect-и', async () => {
  const preview = await createOffer('Преглед П', 900, false) // чернова с лош приоритет
  t.assertEqual((await adminApi('PUT', '/preview', { discountCampaignId: null, offerIds: [preview] })).status, 200, 'преглед')
  const s = await openSession(admin)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), preview, 'прегледът е пръв, независимо от приоритета и редуването')
  t.assertEqual(await s.page.locator('[data-banner-offer-preview="1"]').count(), 1, 'лента „ПРЕГЛЕД“')
  await closeBanner(s)
  await dropAndRestore(s)
  t.assertEqual(await bannerCount(s), 0, 'reconnect не връща нищо')
  await s.reload()
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), preview, 'и в следващата сесия прегледът е пръв')
  await s.close()
  await adminApi('DELETE', '/preview')
})

await t.check('[Q5] няма необработени JS грешки', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

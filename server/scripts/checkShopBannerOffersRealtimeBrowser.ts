/**
 * checkShopBannerOffersRealtimeBrowser.ts
 *
 * „Празнични оферти“ — банер оферти в РЕАЛНО ВРЕМЕ: РЕАЛНИЯТ клиент (Vite, src/main.ts) в Chromium срещу
 * РЕАЛНИЯ сървър (src/index.ts, изолирана временна база). Страницата НЕ се презарежда.
 *
 *   B1. онлайн в лобито → администраторът активира оферта → банерът се появява без презареждане;
 *       списъкът НЕ се иска по HTTP (само първоначалната заявка); „показано“ се отчита (на разпръснат интервал)
 *   B2. показан банер → администраторът прекратява офертата → банерът изчезва без презареждане
 *   B3. затворен банер не се връща: нов push (друга оферта) показва само новата; „веднъж“ не се повтаря
 *   B4. извън лобито (магазин) → няма банер; при връщане в лобито се показва (без заявка за списъка)
 *   B5. насрочена оферта стартира сама (насрочен старт) → банерът се появява без презареждане
 *   B6. няма JS грешки; общ брой заявки за списъка не расте от пушовете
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

const t = createTestRunner('checkShopBannerOffersRealtimeBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const buyer = await registerUser(server.port, root.databaseFile, 'buyer')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
// Банерът изисква запазена прозрачност (закръглени ъгли) — като в checkShopPromotionsShopBrowser.
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/><text x="450" y="250" font-family="Arial" font-size="64" text-anchor="middle" fill="#fde68a" font-weight="bold">ПРАЗНИЧНА ОФЕРТА</text></svg>`)).png().toBuffer()).toString('base64')}`

async function createOffer(name: string, priority: number, frequency: string, activate: boolean, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency, ...extra })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })
  if (image.status !== 200) throw new Error(`offer image: ${image.status} ${JSON.stringify(image.body)}`)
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

type Session = { page: Page; requests: Array<{ method: string; path: string }>; navigations: () => number }
async function openSession(user: TestUser): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = user.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  const requests: Array<{ method: string; path: string }> = []
  let navigations = 0
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1 })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port === String(API_PORT) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname })
  })
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return { page, requests, navigations: () => navigations }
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
let offerA = ''
let offerB = ''

await t.check('[B1] онлайн в лобито: активиране на оферта → банерът се появява БЕЗ презареждане; без HTTP за списъка; „показано“ се отчита', async () => {
  session = await openSession(buyer)
  await session.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  await sleep(4000) // първоначалната проверка (2,5 s след зареждане) е минала; няма оферти
  t.assertEqual(await bannerCount(session), 0, 'преди активирането няма банер')
  const listBefore = count(session, 'GET', '/banner-offers')
  const navBefore = session.navigations()
  offerA = await createOffer('Реално време А', 10, 'once_per_profile', true)
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(session), offerA, 'показва се активираната оферта')
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
  t.assertEqual(count(session, 'GET', '/banner-offers'), listBefore, 'списъкът не е искан по HTTP (получен по WebSocket)')
  // „показано“: до 8 s разпръснато (против едновременен залп при много онлайн)
  await waitFor('отчетено показване', () => count(session, 'POST', `/banner-offers/${offerA}/shown`) === 1, 15_000)
})

await t.check('[B2] прекратяване на показана оферта → банерът изчезва без презареждане', async () => {
  const navBefore = session.navigations()
  await stopOffer(offerA)
  await waitFor('банерът изчезна', async () => (await bannerCount(session)) === 0, 15_000)
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
})

await t.check('[B3] затворен банер не се връща; „веднъж“ не се повтаря; нов push показва само новата оферта', async () => {
  const keep = await createOffer('Реално време К', 10, 'once_per_profile', true)
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(session), keep, 'показва се К')
  await session.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('затворен', async () => (await bannerCount(session)) === 0)
  offerB = await createOffer('Реално време Б', 20, 'once_per_profile', true) // нов push; К е още активна
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(session), offerB, 'показва се само новата (Б), затворената К не се връща')
  await session.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('затворен Б', async () => (await bannerCount(session)) === 0)
  await createOffer('Реално време Г (промяна на набора)', 30, 'once_per_profile', false) // чернова не излъчва
  await stopOffer(keep) // промяна на набора → push; нищо ново за показване
  await sleep(2500)
  t.assertEqual(await bannerCount(session), 0, 'нито К, нито Б се връщат след следващи push-ове')
  await stopOffer(offerB)
})

await t.check('[B4] извън лобито (магазин): без банер; при връщане в лобито се показва — без заявка за списъка', async () => {
  await session.page.locator('[data-lobby-nav-shop]').first().click()
  await session.page.locator('[data-shop-tab="coins"]').first().waitFor({ timeout: 40_000 })
  const listBefore = count(session, 'GET', '/banner-offers')
  const offerC = await createOffer('Реално време В', 10, 'once_per_profile', true)
  await sleep(3000)
  t.assertEqual(await bannerCount(session), 0, 'в магазина банер не се показва')
  await session.page.locator('[data-lobby-nav-lobby]').first().click()
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(session), offerC, 'след връщане в лобито офертата се показва')
  t.assertEqual(count(session, 'GET', '/banner-offers'), listBefore, 'без заявка за списъка')
  await session.page.locator('[data-banner-offer-close="1"]').first().click()
  await stopOffer(offerC)
})

await t.check('[B5] насрочена оферта стартира сама → банерът се появява без презареждане', async () => {
  const startsAt = new Date(Date.now() + 6000).toISOString()
  const endsAt = new Date(Date.now() + 3_600_000).toISOString()
  const scheduled = await createOffer('Реално време Д (насрочена)', 10, 'once_per_profile', true, { startsAt, endsAt })
  await sleep(2000)
  t.assertEqual(await bannerCount(session), 0, 'преди старта няма банер')
  const navBefore = session.navigations()
  await session.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 30_000 })
  t.assertEqual(await shownOfferId(session), scheduled, 'насрочената оферта се показа при старта си')
  t.assertEqual(session.navigations(), navBefore, 'страницата не е презареждана')
})

await t.check('[B6] няма необработени JS грешки', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

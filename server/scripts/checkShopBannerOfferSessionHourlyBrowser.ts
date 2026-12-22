/**
 * checkShopBannerOfferSessionHourlyBrowser.ts
 *
 * „Празнични оферти“ — честота „При всяка сесия и на всеки час“ (session_hourly): РЕАЛНИЯТ клиент (Vite) в Chromium срещу РЕАЛНИЯ
 * сървър (изолирана база). Часовникът на страницата е управляван; „изминалият час“ на сървъра се симулира с изместване на last_shown_at.
 *
 *   B1. правила 1–3: ново зареждане при тичащ интервал → показва се; показването започва НОВ интервал; без презареждане — едва след 60 мин
 *   B2. правило 4 + правило 2: нова комбинирана оферта, активирана по време на сесията, НЕ се показва веднага (интервалът тече); reconnect
 *       не е нова сесия (пак не); след изтичане на интервала — ЕДНО запитване по WebSocket → показва се
 *   B3. смесване с „На всеки час“: часовата показана → ново зареждане показва комбинираната и мести общия интервал; после редуване
 *   B4. защити: фонов режим и модален прозорец — нищо не се показва/отчита до безопасен момент
 *   B5. редуване „При всяка сесия“ ↔ комбинирана по нови зареждания: E → C → E
 *   B6. няма презареждане на страницата и няма JS грешки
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

const t = createTestRunner('checkShopBannerOfferSessionHourlyBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')
const MIN = 60_000

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const users = {
  b1: await registerUser(server.port, root.databaseFile, 'sh1'),
  b2: await registerUser(server.port, root.databaseFile, 'sh2'),
  b3: await registerUser(server.port, root.databaseFile, 'sh3'),
  b4: await registerUser(server.port, root.databaseFile, 'sh4'),
  b5: await registerUser(server.port, root.databaseFile, 'sh5'),
}
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#065f46"/></svg>`)).png().toBuffer()).toString('base64')}`
const createdOffers: string[] = []
async function createOffer(name: string, frequency: string, priority = 10): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  createdOffers.push(id)
  if ((await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })).status !== 200) throw new Error('image')
  const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
const stopOffer = async (offerId: string) => { await adminApi('POST', `/offers/${offerId}/stop`, {}) }
const historyAt = (profileId: string, offerId: string): string | undefined =>
  (db.prepare('SELECT last_shown_at AS at FROM shop_banner_offer_frequency WHERE profile_id = ? AND offer_id = ?').get(profileId, offerId) as { at: string } | undefined)?.at
function ageHistory(profileId: string, offerId: string, minutes: number): void {
  const at = historyAt(profileId, offerId)
  if (at === undefined) throw new Error('няма запис за показване')
  db.prepare('UPDATE shop_banner_offer_frequency SET last_shown_at = ? WHERE profile_id = ? AND offer_id = ?')
    .run(new Date(Date.parse(at) - minutes * MIN).toISOString(), profileId, offerId)
}
const seedHistory = (profileId: string, offerId: string, minutesAgo: number) =>
  db.prepare('INSERT INTO shop_banner_offer_frequency (profile_id, offer_id, last_shown_at) VALUES (?, ?, ?)')
    .run(profileId, offerId, new Date(Date.now() - minutesAgo * MIN).toISOString())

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
const openedSessions: Array<{ close: () => Promise<void> }> = []

type Session = {
  page: Page
  requests: Array<{ method: string; path: string }>
  navigations: () => number
  pushesSeen: () => number
  setLink: (up: boolean) => void
  recheckRequests: () => number
  msSinceLastRecheck: () => number
  close: () => Promise<void>
}
async function openSession(who: TestUser): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = who.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  await page.clock.install()
  const requests: Array<{ method: string; path: string }> = []
  let navigations = 0
  let pushes = 0
  let rechecks = 0
  let lastRecheckAt = 0
  let linkUp = true
  const open: Array<{ client: WebSocketRoute; upstream: WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    const upstream = client.connectToServer()
    open.push({ client, upstream })
    upstream.onMessage((message) => {
      try { if ((JSON.parse(String(message)) as { type?: string }).type === 'shop_banner_offers') pushes += 1 } catch { /* не е JSON */ }
      client.send(message)
    })
    client.onMessage((message) => {
      try { if ((JSON.parse(String(message)) as { type?: string }).type === 'request_shop_banner_offers') { rechecks += 1; lastRecheckAt = Date.now() } } catch { /* не е JSON */ }
      upstream.send(message)
    })
    client.onClose(() => { void upstream.close() })
    upstream.onClose(() => { void client.close() })
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1 })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port === String(API_PORT) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname })
  })
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  const session: Session = {
    page, requests, navigations: () => navigations, pushesSeen: () => pushes, recheckRequests: () => rechecks, msSinceLastRecheck: () => Date.now() - lastRecheckAt,
    setLink: (up) => { linkUp = up; if (!up) for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() } },
    close: async () => { await context.close() },
  }
  openedSessions.push(session)
  return session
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
const waitShownReport = (s: Session, offerId: string, n = 1) => waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offerId}/shown`) === n, 20_000)
async function closeBanner(s: Session): Promise<void> {
  // 800 ms защита + отчитането „показано“ при push е разпръснато до 8 s на ЧАСОВНИКА на страницата — изчаква се, за да е записано
  // преди „изминалия час“ на сървъра.
  await s.page.clock.runFor(9000)
  await sleep(700)
  await s.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('банерът е затворен', async () => (await bannerCount(s)) === 0)
}
/** Сървърът позволява едно запитване на 15 s на връзка (реално време); часовникът на страницата е бърз. */
async function waitRequestGap(s: Session): Promise<void> {
  const wait = 15_500 - s.msSinceLastRecheck()
  if (wait > 0) await sleep(wait)
}
const advance = async (s: Session, minutes: number) => { await waitRequestGap(s); await s.page.clock.fastForward(minutes * MIN) }
const setVisibility = (s: Session, visible: boolean) => s.page.evaluate(`(function () {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return ${visible ? "'visible'" : "'hidden'"}; } });
  document.dispatchEvent(new Event('visibilitychange'));
})()`)
/** Всеки сценарий се чисти сам (сесии и оферти), за да не влияе на следващия при неуспех. */
async function scenario(label: string, fn: () => Promise<void>): Promise<void> {
  await t.check(label, async () => {
    try { await fn() } finally {
      for (const s of openedSessions.splice(0)) await s.close().catch(() => undefined)
      for (const id of createdOffers.splice(0)) await stopOffer(id).catch(() => undefined)
    }
  })
}

await scenario('[B1] ново зареждане при тичащ интервал → показва се; показването започва нов интервал; без презареждане — едва след 60 мин', async () => {
  const offer = await createOffer('Комбинирана B1', 'session_hourly')
  seedHistory(users.b1.profileId, offer, 10) // интервалът тече (видяна преди 10 мин)
  const seeded = historyAt(users.b1.profileId, offer)!
  const s = await openSession(users.b1)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), offer, 'правило 1: показва се при ново зареждане, макар интервалът да тече')
  await s.page.clock.runFor(9000)
  await waitShownReport(s, offer)
  t.assert(Date.parse(historyAt(users.b1.profileId, offer)!) > Date.parse(seeded) + 9 * MIN, 'правило 3: показването започва НОВ интервал (last_shown_at е обновена)')
  await closeBanner(s)
  const navBefore = s.navigations()
  // без презареждане: преди изтичането на новия интервал — нищо
  await sleep(2500)
  t.assertEqual(s.recheckRequests(), 0, 'интервалът тече — без запитване')
  t.assertEqual(await bannerCount(s), 0, 'и без банер')
  ageHistory(users.b1.profileId, offer, 61)
  await advance(s, 62)
  await waitFor('запитване по WebSocket', () => s.recheckRequests() === 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), offer, 'правило 2: след 60 мин без презареждане се показва пак')
  t.assertEqual(s.recheckRequests(), 1, 'точно едно запитване')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  t.assertEqual(count(s, 'GET', '/banner-offers'), 0, 'без HTTP заявка за списъка')
  await closeBanner(s)
})

await scenario('[B2] нова комбинирана оферта по време на сесията не се показва веднага; reconnect не е нова сесия; след интервала — показва се', async () => {
  const first = await createOffer('Комбинирана B2-1', 'session_hourly', 10)
  const s = await openSession(users.b2)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), first, 'първата се показва при зареждане')
  await waitShownReport(s, first)
  await closeBanner(s)
  const navBefore = s.navigations()
  // активиране по време на сесията: интервалът (от първото показване) още тече → не се показва веднага
  const pushesBefore = s.pushesSeen()
  const second = await createOffer('Комбинирана B2-2', 'session_hourly', 20)
  await waitFor('push за новата оферта', () => s.pushesSeen() > pushesBefore, 15_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'правило 2: нова комбинирана оферта не се показва преди края на интервала')
  // reconnect не е нова сесия
  const afterPush = s.pushesSeen()
  s.setLink(false)
  await sleep(1500)
  s.setLink(true)
  await waitFor('синхронизация след reconnect', () => s.pushesSeen() > afterPush, 60_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'правило 4: reconnect не е ново зареждане — пак няма банер')
  t.assertEqual(count(s, 'POST', `/banner-offers/${second}/shown`), 0, 'и няма отчитане за втората')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  // след изтичане на интервала → ЕДНО запитване → показва се невиждан втората
  ageHistory(users.b2.profileId, first, 61)
  await advance(s, 62)
  await waitFor('запитване по WebSocket', () => s.recheckRequests() >= 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), second, 'след интервала се показва новата (невиждана) комбинирана')
  await closeBanner(s)
})

await scenario('[B3] с „На всеки час“: часовата показана → ново зареждане показва комбинираната и мести общия интервал; после редуване по най-отдавна видяна', async () => {
  const hourly = await createOffer('Часова B3', 'hourly', 10)
  const combined = await createOffer('Комбинирана B3', 'session_hourly', 20)
  const s1 = await openSession(users.b3)
  await s1.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s1), hourly, 'първо зареждане: часовата (по-малък приоритет, невиждана)')
  await s1.page.clock.runFor(9000)
  await waitShownReport(s1, hourly)
  await closeBanner(s1)
  await s1.close()
  // ново зареждане (нова сесия): часовата е блокирана от интервала, комбинираната е допустима при ново зареждане
  const s2 = await openSession(users.b3)
  await s2.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s2), combined, 'ново зареждане: показва се комбинираната (правило 1), часовата чака интервала')
  await s2.page.clock.runFor(9000)
  await waitShownReport(s2, combined)
  await closeBanner(s2)
  await sleep(2500)
  t.assertEqual(await bannerCount(s2), 0, 'в същата страница часовата не се показва през интервала')
  t.assert(historyAt(users.b3.profileId, combined) !== undefined, 'показването на комбинираната е записано (нов общ интервал)')
  // след интервала: часовата (най-отдавна видяна) е първа
  ageHistory(users.b3.profileId, hourly, 61)
  ageHistory(users.b3.profileId, combined, 61)
  await advance(s2, 62)
  await waitFor('запитване по WebSocket', () => s2.recheckRequests() >= 1, 20_000)
  await s2.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s2), hourly, 'редуване: най-отдавна видяната (часовата) е първа')
  await closeBanner(s2)
})

await scenario('[B4] защити: фонов режим и модален прозорец — без запитване/банер/отчитане до безопасен момент', async () => {
  const offer = await createOffer('Комбинирана B4', 'session_hourly')
  const s = await openSession(users.b4)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await waitShownReport(s, offer)
  await closeBanner(s)
  // фонов режим
  ageHistory(users.b4.profileId, offer, 61)
  const shownBefore = count(s, 'POST', '/shown')
  await setVisibility(s, false)
  await advance(s, 75)
  await sleep(2000)
  t.assertEqual(s.recheckRequests(), 0, 'във фонов режим няма запитване')
  t.assertEqual(await bannerCount(s), 0, 'във фонов режим няма банер')
  t.assertEqual(count(s, 'POST', '/shown'), shownBefore, 'във фонов режим няма отчитане')
  await setVisibility(s, true)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(s.recheckRequests(), 1, 'при преден план — едно запитване')
  await closeBanner(s)
  // модален прозорец
  ageHistory(users.b4.profileId, offer, 61)
  await s.page.evaluate(`(function () {
    var el = document.createElement('div');
    el.id = 'fake-payment-modal'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    el.style.cssText = 'position:fixed;inset:0;z-index:13700;background:rgba(0,0,0,.5);';
    document.body.appendChild(el);
  })()`)
  const shownBeforeModal = count(s, 'POST', '/shown')
  await advance(s, 75)
  await waitFor('запитване при отворен прозорец', () => s.recheckRequests() >= 2, 20_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'върху модален прозорец няма банер')
  t.assertEqual(count(s, 'POST', '/shown'), shownBeforeModal, 'и няма отчитане')
  await s.page.evaluate(`document.getElementById('fake-payment-modal').remove(); window.dispatchEvent(new Event('pageshow'));`)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  await closeBanner(s)
})

await scenario('[B5] редуване „При всяка сесия“ ↔ комбинирана по нови зареждания (в рамките на часа): E → C → E', async () => {
  const everySession = await createOffer('Всяка сесия B5', 'every_session', 10)
  const combined = await createOffer('Комбинирана B5', 'session_hourly', 11)
  const order: string[] = []
  for (let i = 0; i < 3; i += 1) {
    const s = await openSession(users.b5)
    await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
    const id = await shownOfferId(s)
    order.push(id === everySession ? 'E' : id === combined ? 'C' : '?')
    await s.page.clock.runFor(9000)
    await waitShownReport(s, id!)
    await closeBanner(s)
    await s.close()
  }
  t.assertEqual(order, ['E', 'C', 'E'], 'автоматичното редуване е запазено при нови зареждания')
})

await t.check('[B6] няма JS грешки', () => {
  t.assertEqual(problems, [], `pageerror: ${problems.join(' | ')}`)
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

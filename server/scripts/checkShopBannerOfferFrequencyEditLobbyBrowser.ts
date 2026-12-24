/**
 * checkShopBannerOfferFrequencyEditLobbyBrowser.ts
 *
 * „Празнични оферти“ — смяна на честотата на вече публикувана оферта, видяна от ОНЛАЙН играч: РЕАЛНИЯТ клиент (Vite) в Chromium срещу
 * РЕАЛНИЯ сървър (изолирана база). Часовникът на страницата е управляван (Playwright clock); „изминалият час“ на сървъра се симулира с
 * изместване на last_shown_at във временната база. Смяната е през админ API → WebSocket push към страницата (без презареждане).
 *
 *   L1. „При всяка сесия“ → „На всеки час“ след показване на страницата: няма веднага показване; интервалът се брои от РЕАЛНОТО показване
 *       (last_shown_at не се нулира) → след часа ЕДНО запитване по WebSocket → банерът пак се показва
 *   L2. „На всеки час“ → „При всяка сесия“: няма повторно показване в същата страница (дори след часа и спрялото часово състояние)
 *   L3. „Веднъж за профил“ (видяна в по-ранна сесия) → „При всяка сесия“: влиза в сила веднага за онлайн играча — показва се без презареждане
 *   L4. отворен банер при смяна на честотата: остава отворен (не се затваря), след затваряне не се връща
 *   L5. „Веднъж дневно“ (видяна преди 10 мин) → „На всеки час“: last_shown_at непроменена; чака до 60 мин от показването, после се показва
 *   L6. няма презареждане на страницата и няма JS грешки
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

const t = createTestRunner('checkShopBannerOfferFrequencyEditLobbyBrowser')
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
  l1: await registerUser(server.port, root.databaseFile, 'fq1'),
  l2: await registerUser(server.port, root.databaseFile, 'fq2'),
  l3: await registerUser(server.port, root.databaseFile, 'fq3'),
  l4: await registerUser(server.port, root.databaseFile, 'fq4'),
  l5: await registerUser(server.port, root.databaseFile, 'fq5'),
}
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#1e3a8a"/></svg>`)).png().toBuffer()).toString('base64')}`
async function createOffer(name: string, frequency: string): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority: 10, frequency })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  createdOffers.push(id)
  if ((await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })).status !== 200) throw new Error('image')
  const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
const changeFrequency = async (offerId: string, frequency: string) => {
  const r = await adminApi('PUT', `/offers/${offerId}/frequency`, { frequency })
  if (r.status !== 200) throw new Error(`смяна на честотата: ${r.status} ${JSON.stringify(r.body)}`)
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
const createdOffers: string[] = []

type Session = {
  page: Page
  requests: Array<{ method: string; path: string }>
  navigations: () => number
  pushesSeen: () => number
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
  await page.routeWebSocket(/:3001/, (client) => {
    const upstream = client.connectToServer()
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
/** Изчаква нов `shop_banner_offers` push към страницата след действие. */
/** Всеки сценарий се чисти сам (сесии и оферти), за да не влияе на следващия при неуспех. */
async function scenario(label: string, fn: () => Promise<void>): Promise<void> {
  await t.check(label, async () => {
    try { await fn() } finally {
      for (const s of openedSessions.splice(0)) await s.close().catch(() => undefined)
      for (const id of createdOffers.splice(0)) await stopOffer(id).catch(() => undefined)
    }
  })
}
async function afterPush(s: Session, action: () => Promise<void>): Promise<void> {
  const before = s.pushesSeen()
  await action()
  await waitFor('push след смяна на честотата', () => s.pushesSeen() > before, 15_000)
}

await scenario('[L1] „При всяка сесия“ → „На всеки час“ (вече показана): без веднага; интервалът от РЕАЛНОТО показване; след часа ЕДНО запитване → пак се показва', async () => {
  const offer = await createOffer('Оферта L1', 'every_session')
  const s = await openSession(users.l1)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), offer, 'показва се при зареждане')
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 15_000)
  await closeBanner(s)
  const shownAt = historyAt(users.l1.profileId, offer)
  t.assert(shownAt !== undefined, 'историята е записана')
  const navBefore = s.navigations()
  await afterPush(s, () => changeFrequency(offer, 'hourly'))
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'смяната на честотата сама по себе си не връща банера')
  t.assertEqual(historyAt(users.l1.profileId, offer), shownAt, 'last_shown_at не е нулирана')
  t.assertEqual(s.recheckRequests(), 0, 'интервалът още тече — без запитване')
  ageHistory(users.l1.profileId, offer, 61) // сървърът вижда изминал час от реалното показване
  await advance(s, 62)
  await waitFor('запитване по WebSocket', () => s.recheckRequests() === 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), offer, 'след часа се показва пак')
  t.assertEqual(s.recheckRequests(), 1, 'точно едно запитване')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  t.assertEqual(count(s, 'GET', '/banner-offers'), 0, 'без HTTP заявка за списъка')
  await closeBanner(s)
  await s.close()
  await stopOffer(offer)
})

await scenario('[L2] „На всеки час“ → „При всяка сесия“: без повторно показване в същата страница, дори след часа', async () => {
  const offer = await createOffer('Оферта L2', 'hourly')
  const s = await openSession(users.l2)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 15_000)
  await closeBanner(s)
  const shownAt = historyAt(users.l2.profileId, offer)
  const navBefore = s.navigations()
  await afterPush(s, () => changeFrequency(offer, 'every_session'))
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'при всяка сесия: не се връща в същата страница')
  t.assertEqual(historyAt(users.l2.profileId, offer), shownAt, 'last_shown_at не е пипана')
  // часовият таймер, заложен при показването, още е жив: стига до сървъра, но не връща банера
  ageHistory(users.l2.profileId, offer, 61)
  await advance(s, 75)
  await sleep(3000)
  t.assertEqual(await bannerCount(s), 0, 'след часа: пак няма повторно показване')
  t.assertEqual(count(s, 'POST', '/shown'), 1, 'и няма ново отчитане')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  await s.close()
  await stopOffer(offer)
})

await scenario('[L3] „Веднъж за профил“ (видяна в по-ранна сесия) → „При всяка сесия“: влиза в сила веднага — показва се без презареждане', async () => {
  const offer = await createOffer('Оферта L3', 'once_per_profile')
  seedHistory(users.l3.profileId, offer, 24 * 60)
  const seeded = historyAt(users.l3.profileId, offer)
  const s = await openSession(users.l3)
  await waitFor('bootstrap push', () => s.pushesSeen() >= 1, 60_000)
  await sleep(3500)
  t.assertEqual(await bannerCount(s), 0, 'преди смяната: видяна → не се показва')
  const navBefore = s.navigations()
  await afterPush(s, () => changeFrequency(offer, 'every_session'))
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), offer, 'показва се веднага след смяната')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 15_000)
  t.assert(historyAt(users.l3.profileId, offer) !== seeded, 'реалното показване обновява историята (по нормалния път)')
  await closeBanner(s)
  await s.close()
  await stopOffer(offer)
})

await scenario('[L4] отворен банер при смяна на честотата: остава отворен; след затваряне не се връща', async () => {
  const offer = await createOffer('Оферта L4', 'every_session')
  const s = await openSession(users.l4)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), offer, 'банерът е отворен')
  await afterPush(s, () => changeFrequency(offer, 'hourly'))
  await sleep(1500)
  t.assertEqual(await bannerCount(s), 1, 'банерът остава отворен след смяната')
  t.assertEqual(await shownOfferId(s), offer, 'същата оферта')
  await closeBanner(s)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'след затваряне не се връща')
  await s.close()
  await stopOffer(offer)
})

await scenario('[L5] „Веднъж дневно“ (видяна преди 10 мин) → „На всеки час“: историята не се пипа; показва се 60 мин след реалното показване', async () => {
  const offer = await createOffer('Оферта L5', 'daily')
  seedHistory(users.l5.profileId, offer, 10)
  const seeded = historyAt(users.l5.profileId, offer)
  const s = await openSession(users.l5)
  await waitFor('bootstrap push', () => s.pushesSeen() >= 1, 60_000)
  await sleep(3500)
  t.assertEqual(await bannerCount(s), 0, 'дневна: видяна днес → не')
  await afterPush(s, () => changeFrequency(offer, 'hourly'))
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'часова: още е в интервала от реалното показване (остават ~50 мин)')
  t.assertEqual(historyAt(users.l5.profileId, offer), seeded, 'last_shown_at не е нулирана от смяната')
  t.assertEqual(s.recheckRequests(), 0, 'още няма запитване')
  ageHistory(users.l5.profileId, offer, 51) // общо 61 мин от показването
  await advance(s, 52)
  await waitFor('запитване по WebSocket', () => s.recheckRequests() === 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), offer, 'след 60 мин от реалното показване се показва')
  await closeBanner(s)
  await s.close()
  await stopOffer(offer)
})

await t.check('[L6] няма JS грешки', () => {
  t.assertEqual(problems, [], `pageerror: ${problems.join(' | ')}`)
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

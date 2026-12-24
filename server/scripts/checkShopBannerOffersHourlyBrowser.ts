/**
 * checkShopBannerOffersHourlyBrowser.ts
 *
 * „Празнични оферти“ — честота „На всеки час“: РЕАЛНИЯТ клиент (Vite) в Chromium срещу РЕАЛНИЯ сървър. Часовникът на
 * страницата е управляван (Playwright clock), а „изминалият час“ на сървъра се симулира с изместване на last_shown_at в
 * временната база (сървърът решава допустимостта; клиентът само пита по WebSocket след изтичане на интервала).
 *
 *   K1. показва се при зареждане; затваряне; reconnect в интервала НЕ я връща (нито заявка/показано), без заявка за списъка
 *   K2. след 60 минути (един таймер на страницата) → ЕДНА заявка по WebSocket → банерът се показва пак, без презареждане; „показано“ се отчита
 *   K3. фонов режим (PWA/мобилно): таймерът изтича, но няма заявка, банер и отчитане; при връщане на преден план → проверка → банер
 *   K4. активен модален прозорец: банерът не се показва върху него; след затваряне се показва
 *   K5. активна игра (Белот): интервалът изтича → няма заявка/банер; при излизане от играта → проверка → банер
 *   K6. запазени защити: затваряне само с ✕, защита 800 ms; няма JS грешки
 *
 * Изисква свободни портове 3001 и 5173.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import WebSocket from 'ws'
import { chromium, type Page, type WebSocketRoute } from 'playwright'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type TestUser,
} from './shopHttpHarness.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOffersHourlyBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')
const MIN = 60_000

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const user = await registerUser(server.port, root.databaseFile, 'hourly')
const mates = [
  await registerUser(server.port, root.databaseFile, 'mate1'),
  await registerUser(server.port, root.databaseFile, 'mate2'),
  await registerUser(server.port, root.databaseFile, 'mate3'),
]
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/></svg>`)).png().toBuffer()).toString('base64')}`
async function createOffer(name: string, priority: number, frequency: string): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })
  if (image.status !== 200) throw new Error(`offer image: ${image.status}`)
  const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
/** Симулира „минал час“ на сървъра: last_shown_at на профила за офертата се мести назад. */
function ageHistory(profileId: string, offerId: string, minutes: number): void {
  const row = db.prepare('SELECT last_shown_at AS at FROM shop_banner_offer_frequency WHERE profile_id = ? AND offer_id = ?').get(profileId, offerId) as { at: string } | undefined
  if (row === undefined) throw new Error('няма запис за показване')
  db.prepare('UPDATE shop_banner_offer_frequency SET last_shown_at = ? WHERE profile_id = ? AND offer_id = ?')
    .run(new Date(Date.parse(row.at) - minutes * MIN).toISOString(), profileId, offerId)
}
const shownRows = (profileId: string) => db.prepare('SELECT offer_id, last_shown_at FROM shop_banner_offer_frequency WHERE profile_id = ?').all(profileId)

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
  /** Брой `request_shop_banner_offers`, пратени от страницата към сървъра. */
  recheckRequests: () => number
  /** Реално време от последното запитване (сървърът позволява едно на 15 s на връзка). */
  msSinceLastRecheck: () => number
  /** Праща съобщение към сървъра през връзката на страницата (като клиентско действие). */
  sendAsClient: (message: unknown) => void
  lastRoomId: () => string | null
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
  let roomId: string | null = null
  const open: Array<{ client: WebSocketRoute; upstream: WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    const upstream = client.connectToServer()
    upstream.onMessage((message) => {
      try {
        const parsed = JSON.parse(String(message)) as { type?: string; roomId?: string; room?: { roomId?: string } }
        if (parsed.type === 'shop_banner_offers') pushes += 1
        const rid = parsed.roomId ?? parsed.room?.roomId
        if (typeof rid === 'string' && parsed.type !== undefined && /room/.test(parsed.type)) roomId = rid
      } catch { /* не е JSON */ }
      client.send(message)
    })
    client.onMessage((message) => {
      try { if ((JSON.parse(String(message)) as { type?: string }).type === 'request_shop_banner_offers') { rechecks += 1; lastRecheckAt = Date.now() } } catch { /* не е JSON */ }
      upstream.send(message)
    })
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
    page, requests, navigations: () => navigations, pushesSeen: () => pushes, recheckRequests: () => rechecks, msSinceLastRecheck: () => Date.now() - lastRecheckAt,
    setLink: (up) => { linkUp = up; if (!up) for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() } },
    sendAsClient: (message) => { const last = open[open.length - 1]; if (last === undefined) throw new Error('няма връзка'); last.upstream.send(JSON.stringify(message)) },
    lastRoomId: () => roomId,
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
  // 800 ms защита + отчитането „показано“ при push е на разпръснат интервал до 8 s на ЧАСОВНИКА на страницата — изчаква се, за да е
  // записано преди „изминалия час“ на сървъра (иначе по-късното отчитане би изместило историята напред).
  await s.page.clock.runFor(9000)
  await sleep(700)
  await s.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('банерът е затворен', async () => (await bannerCount(s)) === 0)
}
/** Часовникът на страницата върви напред (таймерът за повторна проверка изтича); без реално чакане. */
/** Сървърът ограничава запитванията до едно на 15 s на връзка (реално време) — тестът го изчаква, часовникът на страницата е бърз. */
async function waitRequestGap(s: Session): Promise<void> {
  const wait = 15_500 - s.msSinceLastRecheck()
  if (wait > 0) await sleep(wait)
}
const advance = async (s: Session, minutes: number) => { await waitRequestGap(s); await s.page.clock.fastForward(minutes * MIN) }
const setVisibility = (s: Session, visible: boolean) => s.page.evaluate(`(function () {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return ${visible ? "'visible'" : "'hidden'"}; } });
  document.dispatchEvent(new Event('visibilitychange'));
})()`)

const hourly = await createOffer('Часова оферта', 10, 'hourly')
let s!: Session

await t.check('[K1] показва се при зареждане; затваряне; reconnect в интервала не я връща (без заявка и без показано)', async () => {
  s = await openSession(user)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), hourly, 'показва се часовата оферта')
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${hourly}/shown`) === 1, 15_000)
  await closeBanner(s)
  const navBefore = s.navigations()
  const pushesBefore = s.pushesSeen()
  s.setLink(false)
  await sleep(1500)
  s.setLink(true)
  await waitFor('синхронизация след reconnect', () => s.pushesSeen() > pushesBefore, 60_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'reconnect в интервала не връща банера')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  t.assertEqual(count(s, 'POST', '/shown'), 1, 'без ново отчитане')
  t.assertEqual(count(s, 'GET', '/banner-offers'), 0, 'без заявка за списъка')
  t.assertEqual(s.recheckRequests(), 0, 'без запитване по WebSocket (интервалът още тече)')
  // и по-малко от час: часовникът върви, но няма показване
  await advance(s, 30)
  await sleep(1500)
  t.assertEqual(await bannerCount(s), 0, 'след 30 минути — още не')
  t.assertEqual(s.recheckRequests(), 0, 'още няма запитване')
})

await t.check('[K2] след 60 минути: ЕДНО запитване по WebSocket → банерът се показва пак без презареждане; „показано“ се отчита', async () => {
  ageHistory(user.profileId, hourly, 61) // сървърът вижда изминал час
  const navBefore = s.navigations()
  await advance(s, 40) // общо > 60 минути + разсип от таймера
  await waitFor('запитване по WebSocket', () => s.recheckRequests() === 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), hourly, 'часовата оферта се показва пак')
  t.assertEqual(s.recheckRequests(), 1, 'точно едно запитване')
  t.assertEqual(s.navigations(), navBefore, 'без презареждане')
  t.assertEqual(count(s, 'GET', '/banner-offers'), 0, 'без HTTP заявка за списъка')
  await waitFor('второ отчитане „показано“', () => count(s, 'POST', `/banner-offers/${hourly}/shown`) === 2, 15_000)
  await closeBanner(s)
})

await t.check('[K3] фонов режим: таймерът изтича, но без заявка/банер/отчитане; при преден план → проверка → банер', async () => {
  ageHistory(user.profileId, hourly, 61)
  const recheckBefore = s.recheckRequests()
  const shownBefore = count(s, 'POST', '/shown')
  await setVisibility(s, false)
  await advance(s, 75)
  await sleep(2000)
  t.assertEqual(s.recheckRequests(), recheckBefore, 'във фонов режим няма запитване')
  t.assertEqual(await bannerCount(s), 0, 'във фонов режим няма банер')
  t.assertEqual(count(s, 'POST', '/shown'), shownBefore, 'във фонов режим няма отчитане на показване')
  await setVisibility(s, true)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(s.recheckRequests(), recheckBefore + 1, 'при връщане на преден план — едно запитване')
  await waitFor('отчитане при преден план', () => count(s, 'POST', '/shown') === shownBefore + 1, 15_000)
  await closeBanner(s)
})

await t.check('[K4] активен модален прозорец: банерът не се показва върху него; след затваряне се показва', async () => {
  ageHistory(user.profileId, hourly, 61)
  const shownBefore = count(s, 'POST', '/shown')
  await s.page.evaluate(`(function () {
    var el = document.createElement('div');
    el.id = 'fake-payment-modal'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    el.style.cssText = 'position:fixed;inset:0;z-index:13700;background:rgba(0,0,0,.5);';
    document.body.appendChild(el);
  })()`)
  await advance(s, 75)
  await waitFor('запитване при отворен прозорец е допустимо', () => s.recheckRequests() >= 1, 15_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'върху прозореца няма банер')
  t.assertEqual(count(s, 'POST', '/shown'), shownBefore, 'и няма отчитане')
  await s.page.evaluate(`document.getElementById('fake-payment-modal').remove(); window.dispatchEvent(new Event('pageshow'));`)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  await closeBanner(s)
})

await t.check('[K5] активна игра (Белот): интервалът изтича без заявка/банер; при излизане от играта → проверка → банер', async () => {
  // Истинска игра през интерфейса: страницата натиска „ИГРАЙ“, три други профила влизат в същата опашка (по WebSocket)
  const STAKE = 5000
  const mateSockets = mates.map((mate) => {
    const ws = new WebSocket(`ws://127.0.0.1:${API_PORT}/ws`, { headers: { Cookie: mate.cookie } })
    ws.on('error', () => undefined)
    return ws
  })
  await Promise.all(mateSockets.map((ws) => new Promise<void>((resolveOpen, rejectOpen) => { ws.on('open', () => resolveOpen()); ws.on('error', rejectOpen) })))
  await s.page.locator('[data-lobby-stake-card="5000"]').first().click()
  await sleep(1500)
  for (const ws of mateSockets) ws.send(JSON.stringify({ type: 'join_matchmaking', stake: STAKE }))
  await waitFor('играта е започнала', () => s.lastRoomId() !== null, 60_000)
  await sleep(3000)
  t.assertEqual(await s.page.locator('[data-lobby-nav-shop]').count(), 0, 'страницата е в играта (лобито не се вижда)')
  ageHistory(user.profileId, hourly, 61)
  const recheckBefore = s.recheckRequests()
  await advance(s, 75)
  await sleep(2500)
  t.assertEqual(s.recheckRequests(), recheckBefore, 'в игра няма запитване')
  t.assertEqual(await bannerCount(s), 0, 'в игра няма банер')
  await waitRequestGap(s)
  s.sendAsClient({ type: 'leave_active_room', roomId: s.lastRoomId(), acceptPenalty: true })
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 40_000 })
  t.assertEqual(await shownOfferId(s), hourly, 'след излизане от играта банерът се показва')
  t.assertEqual(s.recheckRequests() > recheckBefore, true, 'проверката е по WebSocket при излизане')
  await closeBanner(s)
  for (const ws of mateSockets) ws.close()
})

await t.check('[K6] запазени защити: затваряне само с ✕ (клик извън не прави нищо), 800 ms защита; няма JS грешки', async () => {
  ageHistory(user.profileId, hourly, 61)
  await advance(s, 75)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  await s.page.mouse.click(5, 5)
  await sleep(300)
  t.assertEqual(await bannerCount(s), 1, 'клик извън банера не го затваря')
  t.assertEqual(await s.page.locator('[data-banner-offer-buy]').count(), 0, 'без потвърждение за покупка')
  await closeBanner(s)
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

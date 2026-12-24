/**
 * checkShopBannerOffersHourlyRecheckBrowser.ts
 *
 * „Празнични оферти“ — „На всеки час“: РЕАЛНИЯТ клиент (Vite) в Chromium срещу РЕАЛНИЯ сървър; часовникът на страницата е
 * управляван (Playwright clock), „изминалият час“ на сървъра — чрез изместване на last_shown_at.
 *
 *   V1. две часови оферти A и B: „18:00“ показва A; „18:15“ нова сесия (ново зареждане) НЕ показва B; „19:00“ показва B;
 *       „20:00“ показва A (разсейването 10–70 s на таймера е допустимо)
 *   V2. часът настъпва при отворен модален прозорец: след затварянето му (клик, без презареждане и без смяна на екран)
 *       банерът се показва
 *   V3. ограничението от 15 s: (а) много задействания подред (преден план/прерисуване) не пращат повече от едно запитване на
 *       16 s; (б) запитване/отговор, изгубени (сървърът го е пренебрегнал), се повтарят еднократно след 20 s — следващото
 *       показване не се пропуска; няма повече от 3 повторения
 *   V5. изгубено запитване без други задействания → еднократният повтарящ опит след 20 s възстановява показването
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

const t = createTestRunner('checkShopBannerOffersHourlyRecheckBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')
const MIN = 60_000

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const userV1 = await registerUser(server.port, root.databaseFile, 'v1')
const userV2 = await registerUser(server.port, root.databaseFile, 'v2')
const userV3 = await registerUser(server.port, root.databaseFile, 'v3')
const userV5 = await registerUser(server.port, root.databaseFile, 'v5')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/></svg>`)).png().toBuffer()).toString('base64')}`
async function createOffer(name: string, priority: number): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency: 'hourly' })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })
  if (image.status !== 200) throw new Error(`offer image: ${image.status}`)
  const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
/** Мести назад ВСИЧКИ показвания на профила (симулира изминали минути на сървъра). */
function ageAll(profileId: string, minutes: number): void {
  const rows = db.prepare('SELECT offer_id, last_shown_at AS at FROM shop_banner_offer_frequency WHERE profile_id = ?').all(profileId) as Array<{ offer_id: string; at: string }>
  for (const row of rows) {
    db.prepare('UPDATE shop_banner_offer_frequency SET last_shown_at = ? WHERE profile_id = ? AND offer_id = ?')
      .run(new Date(Date.parse(row.at) - minutes * MIN).toISOString(), profileId, row.offer_id)
  }
}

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
  recheckRequests: () => number
  msSinceLastRecheck: () => number
  /** Колко от следващите `request_shop_banner_offers` да се „изгубят“ (не стигат до сървъра — като пренебрегнати от ограничението). */
  swallowNextRequests: (count: number) => void
  reload: () => Promise<void>
  close: () => Promise<void>
}
async function openSession(who: TestUser): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = who.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  await page.clock.install()
  let rechecks = 0
  let lastRecheckAt = 0
  let swallow = 0
  await page.routeWebSocket(/:3001/, (client) => {
    const upstream: WebSocketRoute = client.connectToServer()
    upstream.onMessage((message) => client.send(message))
    client.onMessage((message) => {
      let isRecheck = false
      try { isRecheck = (JSON.parse(String(message)) as { type?: string }).type === 'request_shop_banner_offers' } catch { /* не е JSON */ }
      if (isRecheck) {
        rechecks += 1
        lastRecheckAt = Date.now()
        if (swallow > 0) { swallow -= 1; return }
      }
      upstream.send(message)
    })
    client.onClose(() => { void upstream.close() })
    upstream.onClose(() => { void client.close() })
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return {
    page, recheckRequests: () => rechecks, msSinceLastRecheck: () => Date.now() - lastRecheckAt,
    swallowNextRequests: (count) => { swallow = count },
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
async function closeBanner(s: Session): Promise<void> {
  // Отчитането „показано“ при push е на разпръснат интервал до 8 s на ЧАСОВНИКА на страницата — изчаква се, за да е записано преди „изминалия час“.
  await s.page.clock.runFor(9000)
  await sleep(700)
  await s.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('банерът е затворен', async () => (await bannerCount(s)) === 0)
}
/** Сървърът приема едно запитване на 15 s (реално време) — тестът го изчаква, часовникът на страницата е бърз. */
async function waitRequestGap(s: Session): Promise<void> {
  const wait = 15_500 - s.msSinceLastRecheck()
  if (wait > 0) await sleep(wait)
}
const advance = async (s: Session, minutes: number) => { await waitRequestGap(s); await s.page.clock.fastForward(minutes * MIN) }

const offerA = await createOffer('Часова А', 10)
const offerB = await createOffer('Часова Б', 20)

await t.check('[V1] две часови оферти: 18:00 → A; 18:15 нова сесия → нищо; 19:00 → B; 20:00 → A', async () => {
  // 18:00 — нова сесия: показва A
  let s = await openSession(userV1)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), offerA, '18:00: показва се A')
  await sleep(900)
  await closeBanner(s)
  // 18:15 — нова сесия (ново зареждане): сървърът вижда 15 минути от показването на A
  ageAll(userV1.profileId, 15)
  await s.reload()
  await s.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  await sleep(3000)
  t.assertEqual(await bannerCount(s), 0, '18:15: нова сесия НЕ показва B (общ часови прозорец)')
  t.assertEqual(s.recheckRequests(), 0, '18:15: още няма запитване')
  // 19:00 — настъпва часът (45 минути по-късно): един таймер → едно запитване → B
  ageAll(userV1.profileId, 45)
  await advance(s, 47)
  await waitFor('19:00: банер B', async () => (await bannerCount(s)) === 1, 25_000)
  t.assertEqual(await shownOfferId(s), offerB, '19:00: показва се B')
  t.assertEqual(s.recheckRequests(), 1, 'едно запитване')
  await closeBanner(s)
  // 20:00 — още час: показва A
  ageAll(userV1.profileId, 61)
  await advance(s, 75)
  await waitFor('20:00: банер A', async () => (await bannerCount(s)) === 1, 25_000)
  t.assertEqual(await shownOfferId(s), offerA, '20:00: показва се A')
  await closeBanner(s)
  await s.close()
})

await t.check('[V2] часът настъпва при отворен модален прозорец: след затварянето му банерът се показва без презареждане/смяна на екран', async () => {
  const s = await openSession(userV2)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await sleep(900)
  await closeBanner(s)
  ageAll(userV2.profileId, 61)
  const navUrl = s.page.url()
  await s.page.evaluate(`(function () {
    var el = document.createElement('div');
    el.id = 'ext-modal'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    el.style.cssText = 'position:fixed;inset:0;z-index:13700;background:rgba(0,0,0,.5);';
    el.innerHTML = '<button id="ext-modal-close" style="position:absolute;top:20px;left:20px;width:100px;height:40px;">Затвори</button>';
    document.body.appendChild(el);
    document.getElementById('ext-modal-close').addEventListener('click', function () { el.remove(); });
  })()`)
  await advance(s, 75)
  await waitFor('запитване при отворен прозорец', () => s.recheckRequests() === 1, 20_000)
  await sleep(2000)
  t.assertEqual(await bannerCount(s), 0, 'върху прозореца няма банер')
  // потребителят затваря прозореца (клик) — без прерисуване на лобито и без смяна на екран
  await s.page.locator('#ext-modal-close').click()
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 10_000 })
  t.assertEqual(s.page.url(), navUrl, 'без смяна на екран/адрес')
  t.assertEqual(await s.page.locator('#ext-modal').count(), 0, 'прозорецът е затворен')
  await closeBanner(s)
  await s.close()
})

await t.check('[V3] ограничението от 15 s: без залпове (≤1 запитване на 16 s); изгубено запитване се повтаря еднократно и показването не се пропуска', async () => {
  const s = await openSession(userV3)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await sleep(900)
  await closeBanner(s)
  ageAll(userV3.profileId, 61)
  // първото запитване се „губи“ (като пренебрегнато от сървъра) → отговор няма
  s.swallowNextRequests(1)
  await advance(s, 75)
  await waitFor('първо запитване', () => s.recheckRequests() === 1, 20_000)
  // много задействания подред (преден план/прерисуване) в рамките на 16 s на страницата → без нови запитвания
  for (let i = 0; i < 6; i++) {
    await s.page.evaluate(`window.dispatchEvent(new Event('pageshow')); document.dispatchEvent(new Event('visibilitychange'));`)
    await s.page.clock.runFor(1000)
  }
  t.assertEqual(s.recheckRequests(), 1, 'залпът от задействания не праща повече запитвания в първите 16 s')
  t.assertEqual(await bannerCount(s), 0, 'още няма банер (отговор не е идвал)')
  // еднократен повтарящ опит след 20 s (на страницата): стига до сървъра → показването не се пропуска
  await waitRequestGap(s)
  await s.page.clock.runFor(21_000)
  await waitFor('повторно запитване', () => s.recheckRequests() === 2, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 20_000 })
  t.assertEqual(s.recheckRequests(), 2, 'точно едно повторение')
  await closeBanner(s)
  await s.close()
})

await t.check('[V5] изгубено запитване БЕЗ други задействания: еднократен повтарящ опит след 20 s → показването не се пропуска', async () => {
  const s = await openSession(userV5)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await sleep(900)
  await closeBanner(s)
  ageAll(userV5.profileId, 61)
  s.swallowNextRequests(1) // първото запитване не стига до сървъра (както при пренебрегнато от ограничението)
  await advance(s, 75)
  await waitFor('първо запитване', () => s.recheckRequests() === 1, 20_000)
  await sleep(1500)
  t.assertEqual(await bannerCount(s), 0, 'без отговор няма банер')
  await waitRequestGap(s)
  await s.page.clock.runFor(21_000) // само изтичане на времето — никакво друго задействане
  await waitFor('повторно запитване', () => s.recheckRequests() === 2, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 20_000 })
  await closeBanner(s)
  await s.close()
})

await t.check('[V4] няма необработени JS грешки', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

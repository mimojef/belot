/**
 * checkShopBannerOfferPauseBrowser.ts
 *
 * „Празнични оферти“ — Пауза / Продължи и автоматично редуване през РЕАЛНИЯ клиент (Vite) в Chromium срещу
 * РЕАЛНИЯ сървър. Страниците на играчите НЕ се презареждат при пауза/продължи.
 *
 *   U1. админ панел: активна оферта има „Пауза“; паузираната — значка „Паузирана“ и „Продължи“; прекратяване остава достъпно
 *   U2. онлайн играч: „Пауза“ → показаният банер изчезва без презареждане; нов играч при пауза не вижда банер;
 *       „Продължи“ → играч, който е в лобито, го получава веднага (без презареждане); затворен банер не се връща в същата страница
 *   U3. редуване при зареждане: невиждана → най-отдавна видяна (R1 → R2 → R1); след затваряне на първата втората НЕ се показва
 *       като опашка в същата страница; нова оферта (push) се показва
 *   U4. няма JS грешки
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

const t = createTestRunner('checkShopBannerOfferPauseBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const players = {
  live: await registerUser(server.port, root.databaseFile, 'live'),
  late: await registerUser(server.port, root.databaseFile, 'late'),
  rot: await registerUser(server.port, root.databaseFile, 'rot'),
}
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/></svg>`)).png().toBuffer()).toString('base64')}`
async function createOffer(name: string, priority: number, activate = true): Promise<string> {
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

type Session = { page: Page; navigations: () => number; close: () => Promise<void> }
async function openSession(user: TestUser): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = user.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  let navigations = 0
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1 })
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return { page, navigations: () => navigations, close: () => context.close() }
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

let offerP = ''
let adminSession!: Session
let live!: Session

await t.check('[U1] админ панел: „Пауза“ за активна; „Паузирана“ + „Продължи“ за паузирана; прекратяване остава', async () => {
  offerP = await createOffer('Пауза П', 10)
  adminSession = await openSession(admin)
  // администраторът също е онлайн клиент: затваря банера, за да достъпи лобито
  await adminSession.page.locator('[data-banner-offer-close="1"]').first().waitFor({ timeout: 60_000 })
  await adminSession.page.locator('[data-banner-offer-close="1"]').first().click()
  await adminSession.page.locator('[data-lobby-nav-admin-toggle="1"]').first().click()
  await adminSession.page.locator('[data-lobby-nav-admin-shop-promotions="1"]').first().click()
  const panel = adminSession.page.locator('#admin-shop-promotions-panel')
  await panel.waitFor({ timeout: 30_000 })
  await panel.locator('[data-asp-tab="offers"]').click()
  const card = panel.locator(`[data-asp-card="offer"][data-asp-id="${offerP}"]`)
  await card.waitFor({ timeout: 15_000 })
  t.assertEqual(await card.locator('[data-asp-action="pause"]').count(), 1, 'активна: има „Пауза“')
  t.assertEqual(await card.locator('[data-asp-action="resume"]').count(), 0, 'активна: няма „Продължи“')
  t.assertEqual(await card.locator('[data-asp-action="stop"]').count(), 1, 'активна: има „Прекрати“')
  t.assertEqual(await card.locator('[data-asp-action="edit"]').count(), 0, 'активна не се редактира')
  // играч онлайн в лобито
  live = await openSession(players.live)
  await live.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(live), offerP, 'играчът вижда офертата')
  // Пауза от панела
  await card.locator('[data-asp-action="pause"]').click()
  await waitFor('значка „Паузирана“', async () => (await card.locator('[data-asp-paused="1"]').count()) === 1)
  t.assertEqual(await card.locator('[data-asp-paused="1"]').innerText(), 'Паузирана', 'значка')
  t.assertEqual(await card.locator('[data-asp-action="resume"]').count(), 1, 'паузирана: има „Продължи“')
  t.assertEqual(await card.locator('[data-asp-action="pause"]').count(), 0, 'паузирана: няма „Пауза“')
  t.assertEqual(await card.locator('[data-asp-action="stop"]').count(), 1, 'паузирана: може да се прекрати')
  t.assertEqual(await card.locator('[data-asp-action="edit"]').count(), 0, 'паузирана не се редактира')
})

await t.check('[U2] онлайн: пауза → банерът изчезва без презареждане; пристигащ при пауза не вижда; „Продължи“ → получава го веднага', async () => {
  const navBefore = live.navigations()
  await waitFor('банерът на играча изчезна при пауза', async () => (await bannerCount(live)) === 0, 20_000)
  t.assertEqual(live.navigations(), navBefore, 'страницата не е презареждана')
  // нов играч, докато офертата е на пауза
  const late = await openSession(players.late)
  await late.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 60_000 })
  await sleep(2500)
  t.assertEqual(await bannerCount(late), 0, 'на пауза нов играч не получава банер')
  const lateNav = late.navigations()
  // „Продължи“ от панела
  const panel = adminSession.page.locator('#admin-shop-promotions-panel')
  const card = panel.locator(`[data-asp-card="offer"][data-asp-id="${offerP}"]`)
  await card.locator('[data-asp-action="resume"]').click()
  await waitFor('„Пауза“ се връща', async () => (await card.locator('[data-asp-action="pause"]').count()) === 1)
  await late.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(late), offerP, 'играчът в лобито получава офертата веднага след „Продължи“')
  t.assertEqual(late.navigations(), lateNav, 'без презареждане')
  // вече показалият я и затворил/видял: не се връща в същата страница (честота „при всяка сесия“ = веднъж на страница)
  await sleep(1500)
  t.assertEqual(await bannerCount(live), 0, 'в страницата, където вече е била показана, не се връща')
  await late.close()
  await live.close()
  await adminSession.close()
  await stopOffer(offerP)
})

await t.check('[U3] редуване: R1 → R2 → R1 между зарежданията; без опашка в същата страница; нова оферта се показва', async () => {
  const r1 = await createOffer('Редуване 1', 10)
  const r2 = await createOffer('Редуване 2', 20)
  const closeBanner = async (s: Session) => {
    await s.page.locator('[data-banner-offer-close="1"]').first().click()
    await waitFor('затворен', async () => (await bannerCount(s)) === 0)
  }
  const seen: string[] = []
  for (let load = 0; load < 3; load++) {
    const s = await openSession(players.rot)
    await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
    seen.push((await shownOfferId(s))!)
    await sleep(900) // отчитането „показано“ е пратено (keepalive) и записано
    await closeBanner(s)
    if (load === 0) {
      await sleep(2500)
      t.assertEqual(await bannerCount(s), 0, 'втората оферта не излиза като опашка в същата страница')
      // нова оферта по време на сесията → показва се (push)
      const extra = await createOffer('Редуване 3 (нова)', 5)
      await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
      t.assertEqual(await shownOfferId(s), extra, 'нова оферта по време на сесията се показва')
      await sleep(900)
      await closeBanner(s)
      await stopOffer(extra)
    }
    await s.close()
    await sleep(300)
  }
  t.assertEqual(seen, [r1, r2, r1], 'невиждана → най-отдавна видяна: R1, R2, пак R1')
  await stopOffer(r1)
  await stopOffer(r2)
})

await t.check('[U4] няма необработени JS грешки', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

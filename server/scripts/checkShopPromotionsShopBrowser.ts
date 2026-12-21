/**
 * checkShopPromotionsShopBrowser.ts
 *
 * „Празнични оферти“, Етап 4 — РЕАЛНИЯТ клиент (Vite dev, src/main.ts) в
 * Chromium срещу РЕАЛНИЯ сървър (src/index.ts, порт 3001, изолирана временна
 * база) и локален Stripe mock. Без външна мрежа, без реални плащания.
 *
 *   A. Магазин с активна кампания: заглавен блок с КВАДРАТНО изображение; цена с
 *      намаление (стара избледняла + зачеркната с ЧЕРВЕНА линия, нова ясно видима) за
 *      монети, VIP и пакети; продукт без намаление остава непроменен; мобилен вид
 *   B. expectedPriceCents във ВСЕКИ платежен сценарий: монети, VIP, пакет, подарък,
 *      оферта; сумата в Stripe е точно показаната
 *   C. Остаряла цена и в двете посоки (кампания спряна / стартирана след зареждане):
 *      409 price_changed → нова сесия НЕ се създава, магазинът се обновява, нова покупка
 *   D. Режим „Преглед“ (само администрация): бележка, покупка невъзможна, играчът не го вижда
 *   E. Банер оферти: статичен кликаем банер, потвърждение, честота, непубликувана оферта
 *      не се купува, успех след плащане
 *   F. Изключени промоции: магазинът работи както досега
 *
 * Изисква свободни портове 3001 и 5173 и актуален dist (--server-root).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, paidSessionPayload, postWebhookEvent, registerUser, sleep, startShopServer,
  type RunningServer, type TestUser,
} from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsShopBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const repoRoot = resolve(process.cwd(), '..')
const shotDir = process.env.ASP_SCREENSHOT_DIR

const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl, PORT: String(API_PORT) }
let server: RunningServer = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const buyer = await registerUser(server.port, root.databaseFile, 'buyer')
const friend = await registerUser(server.port, root.databaseFile, 'friend')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)
{
  const [lower, higher] = [buyer.profileId, friend.profileId].sort() as [string, string]
  db.prepare(`INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status, kind)
              VALUES (?, ?, ?, ?, ?, 'accepted', 'friend')`).run(randomUUID(), buyer.profileId, friend.profileId, lower, higher)
}

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const asUser = (user: TestUser, method: string, path: string, body?: unknown) => httpJson(API_PORT, method, path, { cookie: user.cookie, body })

const png = (size: number, r: number, g: number, b: number) =>
  sharp({ create: { width: size, height: size, channels: 4, background: { r, g, b, alpha: 0.6 } } }).png().toBuffer()
void png
const svgPng = async (svg: string): Promise<string> => `data:image/png;base64,${(await sharp(Buffer.from(svg)).png().toBuffer()).toString('base64')}`
// Общо тематично КВАДРАТНО изображение (закръглени, прозрачни ъгли) и банер (900×450).
const SQUARE_IMAGE = await svgPng(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f766e"/><stop offset="1" stop-color="#7f1d1d"/></linearGradient></defs><rect width="256" height="256" rx="36" fill="url(#g)"/><text x="128" y="150" font-family="Arial" font-size="110" text-anchor="middle" fill="#fde68a" font-weight="bold">%</text><text x="128" y="215" font-family="Arial" font-size="34" text-anchor="middle" fill="#ffffff" font-weight="bold">ОФЕРТИ</text></svg>`)
const BANNER_IMAGE = await svgPng(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7f1d1d"/><stop offset="1" stop-color="#0f766e"/></linearGradient></defs><rect width="900" height="450" rx="40" fill="url(#g)"/><text x="450" y="170" font-family="Arial" font-size="64" text-anchor="middle" fill="#fde68a" font-weight="bold">ПРАЗНИЧНА ОФЕРТА</text><text x="450" y="265" font-family="Arial" font-size="52" text-anchor="middle" fill="#ffffff" font-weight="bold">500 000 жълтици + 7 дни VIP</text><text x="450" y="360" font-family="Arial" font-size="72" text-anchor="middle" fill="#fde68a" font-weight="bold">само 4,99 €</text></svg>`)

// ─── Каталог и данни ─────────────────────────────────────────────────────────
const catalog = ((await adminApi('GET', '')).body as { catalog: Array<{ category: string; productId: string; title: string; regularPriceCents: number }> }).catalog
const coins = catalog.filter((p) => p.category === 'coins')
const COIN_PROMO = coins[0]!
const COIN_PLAIN = coins[1]!
let bundleId = ''
{
  const created = await httpJson(API_PORT, 'POST', '/api/admin/bundle-packages', {
    cookie: admin.cookie,
    body: { packageKey: 'e2e-bundle', title: 'Тест пакет', description: 'd', yellowCoinsAmount: 700_000, vipDays: 20, priceCents: 1500, currency: 'EUR', status: 'active', sortOrder: 9 },
  })
  if (created.status !== 200) throw new Error(`bundle: ${created.status} ${JSON.stringify(created.body)}`)
  bundleId = created.body.package.packageId as string
}
// ФИКСТУРА: система, внедрена преди 40 дни с непроменени цени. На production историята на
// цените започва от деня на миграцията и 30-дневното покритие се трупа с времето; тук то се
// симулира изрично, за да се види потвърденото сравнение. Историята НЕ се измисля от кода.
db.prepare('UPDATE shop_price_history SET recorded_at = ?').run(new Date(Date.now() - 40 * 86_400_000).toISOString())

async function createDiscount(name: string, rules: unknown, activate: boolean): Promise<string> {
  const created = await adminApi('POST', '/discounts', { name, rules })
  if (created.status !== 200) throw new Error(`discount: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.campaignId as string
  const image = await adminApi('PUT', `/discounts/${id}/image`, { imageDataUrl: SQUARE_IMAGE })
  if (image.status !== 200) throw new Error(`discount image: ${image.status} ${JSON.stringify(image.body)}`)
  if (activate) {
    const activated = await adminApi('POST', `/discounts/${id}/activate`, { confirm: true })
    if (activated.status !== 200) throw new Error(`activate: ${activated.status} ${JSON.stringify(activated.body)}`)
  }
  return id
}
const PROMO_RULES = () => ({
  categoryPercent: { coins: 20 },
  products: [
    { category: 'coins', productId: COIN_PLAIN.productId, excluded: true },
    { category: 'vip', productId: 'vip_30', fixedPriceCents: 500 },
    { category: 'bundle', productId: bundleId, percent: 25 },
  ],
})
async function createOffer(name: string, priority: number, frequency: string, activate: boolean, coinsAmount = 500_000, vipDays = 7, priceCents = 499): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount, vipDays, priceCents, priority, frequency })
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
const stopDiscount = (id: string) => adminApi('POST', `/discounts/${id}/stop`, {})
const stopOffer = (id: string) => adminApi('POST', `/offers/${id}/stop`, {})

/** Цената, която сървърът показва на играч (истина за сравнение с UI). */
async function publicSalePrice(category: string, productId: string): Promise<number | null> {
  const view = await asUser(buyer, 'GET', '/api/shop/promotions')
  const items = (view.body.discount?.items ?? []) as Array<{ category: string; productId: string; salePriceCents: number }>
  return items.find((item) => item.category === category && item.productId === productId)?.salePriceCents ?? null
}
const regularPrice = (category: string, productId: string): number => catalog.find((p) => p.category === category && p.productId === productId)!.regularPriceCents
const euro = (cents: number): string => new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(cents / 100)

// ─── Vite + браузър ──────────────────────────────────────────────────────────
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

type CapturedRequest = { method: string; path: string; body: Record<string, any> | null; status: number | null }
type Session = { context: BrowserContext; page: Page; requests: CapturedRequest[] }

async function openSession(user: TestUser | null, path: string, viewport = { width: 1366, height: 900 }): Promise<Session> {
  const context = await browser.newContext({ viewport })
  if (user !== null) {
    const [name, ...rest] = user.cookie.split('=')
    await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  }
  // Stripe Checkout е външна страница — подменяме я с празна, за да не излиза от теста.
  await context.route('https://checkout.mock.test/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>mock checkout</body></html>' }))
  const page = await context.newPage()
  const requests: CapturedRequest[] = []
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port !== String(API_PORT) || !url.pathname.startsWith('/api/')) return
    let body: Record<string, any> | null = null
    try { body = request.postDataJSON() as Record<string, any> } catch { body = null }
    requests.push({ method: request.method(), path: url.pathname, body, status: null })
  })
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (url.port !== String(API_PORT)) return
    const entry = [...requests].reverse().find((r) => r.path === url.pathname && r.method === response.request().method() && r.status === null)
    if (entry !== undefined) entry.status = response.status()
  })
  await page.goto(`${WEB}${path}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return { context, page, requests }
}

async function waitFor(label: string, probe: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await sleep(120)
  }
  throw new Error(`Изтече времето: ${label}`)
}
const bodyText = (page: Page) => page.locator('body').innerText()
const lastRequest = (s: Session, method: string, pathPart: string): CapturedRequest | undefined =>
  [...s.requests].reverse().find((r) => r.method === method && r.path.includes(pathPart))
const countRequests = (s: Session, method: string, pathPart: string) => s.requests.filter((r) => r.method === method && r.path.includes(pathPart)).length
async function shot(session: Session, name: string): Promise<void> {
  if (shotDir !== undefined) await session.page.screenshot({ path: resolve(shotDir, `shop-${name}.png`) }).catch(() => undefined)
}

async function openShopTab(session: Session, tab: 'coins' | 'vip' | 'bundle'): Promise<void> {
  const button = session.page.locator(`[data-shop-tab="${tab}"]`).first()
  await button.waitFor({ state: 'visible', timeout: 40_000 })
  await button.click()
}
async function waitShop(session: Session): Promise<void> {
  await session.page.locator(`[data-lobby-shop-package="${COIN_PROMO.productId}"]`).first().waitFor({ state: 'visible', timeout: 60_000 })
}
/** Покупка на монети през реалния UI: Купи → потвърждение (условия) → Плати. */
async function buyCoinViaUi(session: Session, productId: string): Promise<void> {
  await session.page.locator(`[data-lobby-shop-package="${productId}"]`).first().click()
  const check = session.page.locator('[data-shop-purchase-confirm-check="1"]').first()
  await check.waitFor({ state: 'visible', timeout: 10_000 })
  await check.check()
  await session.page.locator('[data-shop-purchase-confirm-submit="1"]').first().click()
}
const newestSessionAmount = (): number => [...mock.sessions.values()].at(-1)!.amount_total
const sessionCount = (): number => mock.createCalls.length

let campaignA = ''
let campaignASalePrice = 0

// ═══ A. Магазин с активна кампания ═══
await t.check('[A1] монети: заглавен блок с квадратно изображение; намален продукт — стара зачеркната червено + нова ярка; продукт без намаление — непроменен', async () => {
  campaignA = await createDiscount('Празнична кампания', PROMO_RULES(), true)
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  const header = s.page.locator('[data-shop-promo-header="1"]')
  await header.waitFor({ timeout: 20_000 })
  const image = header.locator('[data-shop-promo-image="1"]')
  await waitFor('изображение на кампанията', async () => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
  const box = await image.boundingBox()
  t.assert(box !== null && Math.abs(box.width - box.height) <= 1 && box.width >= 64, `изображението е квадратно: ${JSON.stringify(box)}`)
  t.assert((await header.innerText()).includes('Специални цени'), 'текст на заглавния блок')
  t.assertEqual(await header.locator('[data-shop-promo-preview]').count(), 0, 'публична кампания: без бележка за преглед')

  const sale = (await publicSalePrice('coins', COIN_PROMO.productId))!
  campaignASalePrice = sale
  t.assert(sale < COIN_PROMO.regularPriceCents, 'сървърът дава по-ниска цена')
  const card = s.page.locator('article, div').filter({ has: s.page.locator(`[data-lobby-shop-package="${COIN_PROMO.productId}"]`) }).last()
  const old = card.locator('[data-shop-price-old="1"]').first()
  const fresh = card.locator('[data-shop-price-new="1"]').first()
  await old.waitFor({ timeout: 10_000 })
  const oldStyle = await old.evaluate((el) => { const c = getComputedStyle(el); return { line: c.textDecorationLine, color: c.textDecorationColor, opacity: c.opacity, size: parseFloat(c.fontSize), tag: el.tagName } })
  t.assert(oldStyle.line.includes('line-through') && oldStyle.tag === 'S', `старата цена е зачеркната: ${JSON.stringify(oldStyle)}`)
  t.assertEqual(oldStyle.color, 'rgb(229, 56, 59)', 'червена линия')
  t.assert(Number(oldStyle.opacity) <= 0.55, 'избледняла')
  const newStyle = await fresh.evaluate((el) => { const c = getComputedStyle(el); return { line: c.textDecorationLine, opacity: c.opacity, size: parseFloat(c.fontSize), weight: c.fontWeight, color: c.color } })
  t.assert(!newStyle.line.includes('line-through') && newStyle.opacity === '1', 'новата цена не е зачеркната/избледняла')
  t.assert(newStyle.size > oldStyle.size, 'новата е по-едра от старата')
  t.assert(Number(newStyle.weight) >= 800, 'новата е удебелена')
  t.assert(await fresh.isVisible() && (await fresh.innerText()).includes(euro(sale).replace(/ /g, ' ').trim().slice(0, 4)), `нова цена видима: ${await fresh.innerText()}`)
  t.assert((await old.innerText()).replace(/\s/g, '') === euro(COIN_PROMO.regularPriceCents).replace(/\s/g, ''), 'старата цена = най-ниската за 30 дни преди старта (тук непроменената редовна)')
  t.assert(await header.locator('xpath=self::*[@data-shop-promo-claims-discount="1"]').count() === 1, 'потвърдено сравнение → заглавието говори за намаления')
  // Продукт без намаление: никакви значки/зачертаване.
  const plainCard = s.page.locator('article, div').filter({ has: s.page.locator(`[data-lobby-shop-package="${COIN_PLAIN.productId}"]`) }).last()
  t.assertEqual(await plainCard.locator('[data-shop-price-old]').count(), 0, 'продуктът без намаление няма стара цена')
  t.assert((await plainCard.innerText()).replace(/\s/g, '').includes(euro(COIN_PLAIN.regularPriceCents).replace(/\s/g, '')), 'продуктът без намаление показва редовната цена')
  await shot(s, 'coins')
  await s.context.close()
})

await t.check('[A2] VIP (ръчна цена) и пакет (процент): намаление; останалите VIP пакети без намаление', async () => {
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await openShopTab(s, 'vip')
  const vipCard = s.page.locator('article').filter({ has: s.page.locator('[data-vip-purchase-package="vip_30"]') }).first()
  await vipCard.locator('[data-shop-price-old="1"]').waitFor({ timeout: 15_000 })
  const vipNew = (await vipCard.locator('[data-shop-price-new="1"]').innerText()).replace(/\s/g, '')
  t.assertEqual(vipNew, euro(500).replace(/\s/g, ''), 'ръчна цена 5,00 €')
  t.assertEqual(await s.page.locator('article').filter({ has: s.page.locator('[data-vip-purchase-package="vip_180"]') }).first().locator('[data-shop-price-old]').count(), 0, 'vip_180 без намаление')
  t.assert(await s.page.locator('[data-shop-promo-header="1"]').isVisible(), 'заглавният блок е и в VIP таба')
  await shot(s, 'vip')
  await openShopTab(s, 'bundle')
  const bundleCard = s.page.locator('article').filter({ has: s.page.locator(`[data-bundle-purchase-package="${bundleId}"]`) }).first()
  await bundleCard.locator('[data-shop-price-old="1"]').waitFor({ timeout: 15_000 })
  const bundleNew = (await bundleCard.locator('[data-shop-price-new="1"]').innerText()).replace(/\s/g, '')
  t.assertEqual(bundleNew, euro(1125).replace(/\s/g, ''), 'пакет −25%: 15,00 € → 11,25 €')
  // Върху златната „четка“ новата цена е тъмна (контраст), старата — зачеркната.
  const brushNewColor = await bundleCard.locator('[data-shop-price-new="1"]').evaluate((el) => getComputedStyle(el).color)
  t.assertEqual(brushNewColor, 'rgb(127, 29, 29)', 'върху четката — тъмнo червена нова цена')
  await shot(s, 'bundle')
  await s.context.close()
})

await t.check('[A3] мобилен изглед (390 px): намалена цена, заглавен блок, без хоризонтален скрол', async () => {
  const s = await openSession(buyer, '/shop', { width: 390, height: 844 })
  await s.page.locator('[data-shop-promo-header="1"]').first().waitFor({ state: 'visible', timeout: 60_000 })
  await s.page.locator('[data-shop-price-old="1"]').first().waitFor({ timeout: 15_000 })
  const overflow = (await s.page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')) as number
  t.assert(overflow <= 1, `без хоризонтален излишък: ${overflow}`)
  const imageBox = await s.page.locator('[data-shop-promo-image="1"]').first().boundingBox()
  t.assert(imageBox !== null && Math.abs(imageBox.width - imageBox.height) <= 1, 'квадратно и на телефон')
  await shot(s, 'mobile')
  await s.context.close()
})

await t.check('[A4] гост (без вход), светъл мобилен магазин: намалена цена и заглавен блок се виждат; без грешки', async () => {
  const s = await openSession(null, '/shop', { width: 390, height: 844 })
  await s.page.locator('[data-shop-price-old="1"]').first().waitFor({ state: 'visible', timeout: 60_000 })
  t.assert(await s.page.locator('[data-shop-promo-header="1"]').first().isVisible(), 'заглавен блок')
  const style = await s.page.locator('[data-shop-price-old="1"]').first().evaluate((el) => { const c = getComputedStyle(el); return { line: c.textDecorationLine, color: c.textDecorationColor } })
  t.assert(style.line.includes('line-through') && style.color === 'rgb(229, 56, 59)', `зачертана с червена линия: ${JSON.stringify(style)}`)
  const newColor = await s.page.locator('[data-shop-price-new="1"]').first().evaluate((el) => getComputedStyle(el).color)
  t.assertEqual(newColor, 'rgb(217, 45, 32)', 'светъл фон: ярка червена нова цена')
  await shot(s, 'guest-mobile')
  await s.context.close()
})

// ═══ B. expectedPriceCents във всички платежни сценарии ═══
await t.check('[B1] монети: expectedPriceCents = показаната промо цена; Stripe таксува точно нея', async () => {
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await s.page.locator('[data-shop-price-old]').first().waitFor({ timeout: 15_000 })
  const sale = (await publicSalePrice('coins', COIN_PROMO.productId))!
  const before = sessionCount()
  await s.page.locator(`[data-lobby-shop-package="${COIN_PROMO.productId}"]`).first().click()
  const confirm = s.page.locator('[data-shop-purchase-confirm-root="1"]').first()
  await confirm.waitFor({ timeout: 10_000 })
  t.assert((await confirm.locator('[data-shop-price-old="1"]').count()) === 1 && (await confirm.locator('[data-shop-price-new="1"]').count()) === 1, 'потвърждението показва стара зачеркната и нова цена')
  await s.page.locator('[data-shop-purchase-confirm-check="1"]').first().check()
  await s.page.locator('[data-shop-purchase-confirm-submit="1"]').first().click()
  await waitFor('заявка за checkout', () => lastRequest(s, 'POST', '/api/shop/checkout') !== undefined && sessionCount() === before + 1)
  const body = lastRequest(s, 'POST', '/api/shop/checkout')!.body!
  t.assertEqual(body.expectedPriceCents, sale, 'expectedPriceCents = промо цената')
  t.assertEqual(body.packageId, COIN_PROMO.productId, 'пакетът')
  t.assertEqual(Object.keys(body).sort(), ['expectedPriceCents', 'packageId'], 'без цена/жълтици от клиента')
  t.assertEqual(newestSessionAmount(), sale, 'Stripe: сумата е точно показаната')
  await s.context.close()
})

await t.check('[B2] VIP и пакет: expectedPriceCents = показаната цена; Stripe таксува точно нея', async () => {
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await openShopTab(s, 'vip')
  let before = sessionCount()
  await s.page.locator('[data-vip-purchase-package="vip_30"]').first().click()
  await waitFor('VIP checkout', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s, 'POST', '/api/vip/checkout')!.body!.expectedPriceCents, 500, 'VIP: 500 цента')
  t.assertEqual(newestSessionAmount(), 500, 'VIP: Stripe 500')
  await s.context.close()
  const s2 = await openSession(buyer, '/shop')
  await waitShop(s2)
  await openShopTab(s2, 'bundle')
  before = sessionCount()
  await s2.page.locator(`[data-bundle-purchase-package="${bundleId}"]`).first().click()
  await waitFor('bundle checkout', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s2, 'POST', '/api/shop/bundle-checkout')!.body!.expectedPriceCents, 1125, 'пакет: 1125 цента')
  t.assertEqual(newestSessionAmount(), 1125, 'пакет: Stripe 1125')
  await s2.context.close()
})

await t.check('[B3] подарък през реалния UI (/shop?giftTo=…): получател + expectedPriceCents; плаща се показаната цена', async () => {
  const s = await openSession(buyer, `/shop?giftTo=${friend.profileId}`)
  await waitShop(s)
  await s.page.locator('[data-shop-price-old]').first().waitFor({ timeout: 15_000 })
  const sale = (await publicSalePrice('coins', COIN_PROMO.productId))!
  const before = sessionCount()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('gift checkout', () => sessionCount() === before + 1)
  const body = lastRequest(s, 'POST', '/api/shop/checkout')!.body!
  t.assertEqual([body.recipientProfileId, body.expectedPriceCents], [friend.profileId, sale], 'получател и потвърдена цена')
  t.assertEqual(newestSessionAmount(), sale, 'Stripe: промо цената за подаръка')
  await s.context.close()
})

// ═══ C. Остаряла цена ═══
await t.check('[C1] кампанията спира след зареждане на страницата: 409 → без нова сесия, магазинът се обновява, повторна покупка по редовна цена', async () => {
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await s.page.locator('[data-shop-price-old]').first().waitFor({ timeout: 15_000 })
  const promoPrice = (await publicSalePrice('coins', COIN_PROMO.productId))!
  await stopDiscount(campaignA)
  const before = sessionCount()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('отговор 409', () => lastRequest(s, 'POST', '/api/shop/checkout')?.status === 409)
  t.assertEqual(lastRequest(s, 'POST', '/api/shop/checkout')!.body!.expectedPriceCents, promoPrice, 'клиентът е потвърдил старата (показаната) цена')
  t.assertEqual(sessionCount(), before, 'НЕ е създадена Stripe сесия')
  await waitFor('съобщение', async () => (await bodyText(s.page)).includes('Цената е променена'))
  await waitFor('обновен магазин (без намаление)', async () => (await s.page.locator('[data-shop-price-old], [data-shop-price-current]').count()) === 0)
  t.assertEqual(await s.page.locator('[data-shop-promo-header]').count(), 0, 'заглавният блок е изчезнал')
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('нова покупка', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s, 'POST', '/api/shop/checkout')!.body!.expectedPriceCents, COIN_PROMO.regularPriceCents, 'новата заявка потвърждава редовната цена')
  t.assertEqual(newestSessionAmount(), COIN_PROMO.regularPriceCents, 'Stripe: редовната цена')
  await s.context.close()
})

await t.check('[C2] кампанията стартира след зареждане: клиентът потвърждава редовната → 409 → показва промо цената → нова покупка по нея', async () => {
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  t.assertEqual(await s.page.locator('[data-shop-price-old]').count(), 0, 'още няма кампания')
  const campaignB = await createDiscount('Втора кампания', PROMO_RULES(), true)
  const before = sessionCount()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('отговор 409', () => lastRequest(s, 'POST', '/api/shop/checkout')?.status === 409)
  t.assertEqual(lastRequest(s, 'POST', '/api/shop/checkout')!.body!.expectedPriceCents, COIN_PROMO.regularPriceCents, 'потвърдена е показаната (редовна) цена')
  t.assertEqual(sessionCount(), before, 'без Stripe сесия по неразпозната цена')
  await waitFor('промо цената се показва', async () => (await s.page.locator('[data-shop-price-current]').count()) > 0)
  // Предишната кампания (същите цени) участва в 30-дневния прозорец → таксуваната цена не е под най-ниската
  // предишна → показва се САМО цената, без зачертаване, процент и заглавие за „намаления“.
  t.assertEqual(await s.page.locator('[data-shop-price-old], [data-shop-price-percent]').count(), 0, 'без зачертана цена и процент (няма реално намаление спрямо предишната промоция)')
  t.assertEqual(await s.page.locator('[data-shop-promo-claims-discount="1"]').count(), 0, 'заглавието не твърди намаления')
  t.assert(!(await s.page.locator('[data-shop-promo-header]').innerText()).includes('Намаления'), 'неутрален текст на заглавния блок')
  const sale = (await publicSalePrice('coins', COIN_PROMO.productId))!
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('покупка по промо цената', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s, 'POST', '/api/shop/checkout')!.body!.expectedPriceCents, sale, 'потвърдена е новата цена')
  t.assertEqual(newestSessionAmount(), sale, 'Stripe: промо цената')
  await s.context.close()
  await stopDiscount(campaignB)
})

await t.check('[C3] M1: вече започната валидна Stripe сесия се плаща и изпълнява по записаните условия СЛЕД края на промоцията; нова сесия по старата цена е невъзможна', async () => {
  const campaign = await createDiscount('Кампания за M1', PROMO_RULES(), true)
  const promoPrice = (await publicSalePrice('coins', COIN_PROMO.productId))!
  const coinAmount = Number(db.prepare('SELECT yellow_coins_amount AS n FROM coin_packages WHERE package_id = ?').get(COIN_PROMO.productId)?.['n'])
  const balance = async (): Promise<number> => Number((db.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(buyer.profileId) as { b: number } | undefined)?.b ?? 0)
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await s.page.locator('[data-shop-price-current], [data-shop-price-old]').first().waitFor({ timeout: 15_000 })
  const before = sessionCount()
  const balanceBefore = await balance()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('сесия по промо цена', () => sessionCount() === before + 1)
  const session = [...mock.sessions.values()].at(-1)!
  t.assertEqual(session.amount_total, promoPrice, 'сесията е по промо цената')
  await s.context.close()
  // Промоцията приключва (ръчно прекратяване) — сесията още е отворена в Stripe.
  t.assertEqual((await stopDiscount(campaign)).status, 200, 'кампанията е прекратена')
  t.assertEqual(await publicSalePrice('coins', COIN_PROMO.productId), null, 'публично вече няма промо цена')
  // Нова сесия по старата (промо) цена е невъзможна — сървърът отказва, без Stripe сесия.
  const newSessionsBefore = sessionCount()
  const stale = await asUser(buyer, 'POST', '/api/shop/checkout', { packageId: COIN_PROMO.productId, expectedPriceCents: promoPrice })
  t.assertEqual([stale.status, stale.body.code], [409, 'price_changed'], 'нова покупка по приключилата цена е отказана')
  t.assertEqual(sessionCount(), newSessionsBefore, 'без нова Stripe сесия по приключилата цена')
  t.assertEqual(session.status, 'open', 'старата сесия е още отворена')
  // Плащането по вече започнатата сесия се приема и изпълнява по ЗАПИСАНИТЕ условия.
  mock.setSessionStatus(session.id, 'complete', 'paid')
  t.assertEqual(await postWebhookEvent(API_PORT, paidSessionPayload(mock.sessions.get(session.id)!)), 200, 'webhook приет')
  const row = db.prepare('SELECT status, price_cents, regular_price_cents, promotion_id, yellow_coins_amount FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?').get(session.id) as Record<string, any>
  t.assertEqual([row.status, row.price_cents, row.promotion_id], ['paid', promoPrice, campaign], 'ledger: платена по записаната промо цена и кампания')
  t.assertEqual(row.regular_price_cents, COIN_PROMO.regularPriceCents, 'ledger: пази и редовната цена')
  t.assertEqual(await balance(), balanceBefore + coinAmount, 'жълтиците са начислени точно веднъж по записаното количество')
  // Повторен webhook — без двойно начисляване.
  await postWebhookEvent(API_PORT, paidSessionPayload(mock.sessions.get(session.id)!))
  t.assertEqual(await balance(), balanceBefore + coinAmount, 'повторен webhook не начислява втори път')
})

// ═══ D. Режим „Преглед“ ═══
await t.check('[D1] „Преглед“: админът вижда непубликуваната кампания (бележка), покупка е невъзможна; играчът не я вижда', async () => {
  const draft = await createDiscount('Чернова за преглед', { globalPercent: 30 }, false)
  const set = await adminApi('PUT', '/preview', { discountCampaignId: draft, offerIds: [] })
  t.assertEqual(set.status, 200, 'преглед зададен')
  const s = await openSession(admin, '/shop')
  await waitShop(s)
  const header = s.page.locator('[data-shop-promo-header="1"]')
  await header.waitFor({ timeout: 20_000 })
  t.assert((await header.innerText()).includes('ПРЕГЛЕД'), 'бележка „ПРЕГЛЕД“')
  await s.page.locator('[data-shop-price-old]').first().waitFor({ timeout: 10_000 })
  const before = sessionCount()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('отказ preview_mode', () => lastRequest(s, 'POST', '/api/shop/checkout')?.status === 409)
  await waitFor('съобщение', async () => (await bodyText(s.page)).includes('Преглед'))
  t.assertEqual(sessionCount(), before, 'без Stripe сесия в режим „Преглед“')
  await shot(s, 'preview')
  await s.context.close()
  const p = await openSession(buyer, '/shop')
  await waitShop(p)
  await sleep(1500)
  t.assertEqual(await p.page.locator('[data-shop-promo-header]').count(), 0, 'играчът не вижда прегледа')
  t.assertEqual(await p.page.locator('[data-shop-price-old]').count(), 0, 'играчът не вижда промо цени от чернова')
  await p.context.close()
  await adminApi('DELETE', '/preview')
  await adminApi('DELETE', `/discounts/${draft}`)
})

// ═══ E. Банер оферти ═══
let offerA = ''
let offerAName = 'Новогодишна оферта'
await t.check('[E1] банер: статичен кликаем банер → потвърждение → покупка с expectedPriceCents; „само карта“; показването се отчита', async () => {
  offerA = await createOffer(offerAName, 10, 'once_per_profile', true)
  const s = await openSession(buyer, '/lobby')
  const root = s.page.locator('[data-banner-offer-root="1"]')
  await root.waitFor({ timeout: 40_000 })
  const image = root.locator('[data-banner-offer-image="1"]')
  await waitFor('банер изображение', async () => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
  t.assertEqual(await root.locator('[data-banner-offer-buy]').count(), 0, 'банерът е само изображение (без бутон за покупка)')
  await waitFor('отчетено показване', () => countRequests(s, 'POST', `/banner-offers/${offerA}/shown`) === 1)
  await shot(s, 'banner')
  await sleep(900) // защита от неволно докосване: първите 800 ms след появата банерът не отваря потвърждение
  await root.locator('[data-banner-offer-open]').click()
  const confirm = s.page.locator('[data-banner-offer-root="1"]')
  await confirm.locator('[data-banner-offer-content]').waitFor()
  const content = await confirm.locator('[data-banner-offer-content]').innerText()
  t.assert(content.includes('жълтици') && content.includes('7 дни VIP'), `съдържание: ${content}`)
  t.assert((await confirm.locator('[data-banner-offer-price]').innerText()).replace(/\s/g, '') === euro(499).replace(/\s/g, ''), 'цена 4,99 €')
  t.assert((await confirm.innerText()).includes('само с банкова карта'), '„само с карта“')
  await shot(s, 'banner-confirm')
  const before = sessionCount()
  await confirm.locator(`[data-banner-offer-buy="${offerA}"]`).click()
  await waitFor('offer checkout', () => sessionCount() === before + 1)
  const body = lastRequest(s, 'POST', '/api/shop/offer-checkout')!.body!
  t.assertEqual(body, { offerId: offerA, expectedPriceCents: 499 }, 'само offerId и потвърдена цена')
  const session = [...mock.sessions.values()].at(-1)!
  t.assertEqual(session.amount_total, 499, 'Stripe: 4,99 €')
  t.assertEqual(session.payment_method_types, ['card'], 'само карта')
  await s.context.close()
  // успех: webhook → връщане от Stripe → popup с реалните данни от ledger-а
  const status = await postWebhookEvent(API_PORT, paidSessionPayload(session))
  t.assertEqual(status, 200, 'webhook приет')
  const back = await openSession(buyer, `/lobby?payment=success&session_id=${session.id}`)
  const popup = back.page.locator('[data-vip-purchase-success-popup-root="1"]')
  await popup.waitFor({ timeout: 40_000 })
  await waitFor('success popup', async () => (await popup.innerText()).includes('Успешна покупка'))
  const text = await popup.innerText()
  t.assert(text.includes(offerAName) && /500\D*000/.test(text) && text.includes('7 дни VIP'), `успех: ${text.replace(/\s+/g, ' ')}`)
  await back.context.close()
})

await t.check('[E2] честота: „веднъж за профил“ не се показва пак; „всяка сесия“ — при всяко зареждане', async () => {
  const offerB = await createOffer('Всяка сесия', 20, 'every_session', true, 100_000, 0, 299)
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await openSession(buyer, '/lobby')
    const open = s.page.locator('[data-banner-offer-open]')
    await open.waitFor({ timeout: 40_000 })
    t.assertEqual(await open.getAttribute('data-banner-offer-open'), offerB, `зареждане ${attempt + 1}: показва се „всяка сесия“, не „веднъж“`)
    await s.context.close()
  }
  {
    const m = await openSession(buyer, '/lobby', { width: 390, height: 844 })
    const open = m.page.locator('[data-banner-offer-open]')
    await open.waitFor({ timeout: 40_000 })
    await waitFor('банер (телефон)', async () => m.page.locator('[data-banner-offer-image="1"]').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    const box = await m.page.locator('[data-banner-offer-image="1"]').boundingBox()
    t.assert(box !== null && box.width <= 390 && box.x >= 0, `банерът се побира на телефон: ${JSON.stringify(box)}`)
    await shot(m, 'banner-mobile')
    await sleep(900) // защита от неволно докосване (800 ms)
    await open.click()
    await m.page.locator('[data-banner-offer-content]').waitFor()
    await shot(m, 'banner-mobile-confirm')
    await m.context.close()
  }
  await stopOffer(offerB)
  const s = await openSession(buyer, '/lobby')
  await s.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 40_000 })
  await sleep(6000)
  t.assertEqual(await s.page.locator('[data-banner-offer-root]').count(), 0, 'спряна/вече показана оферта не излиза')
  await s.context.close()
})

await t.check('[E3] непубликувана оферта (преглед, само администрация): банер с лента „ПРЕГЛЕД“, „Купи“ изключен, заявка не се праща; сървърът също отказва', async () => {
  const draft = await createOffer('Чернова оферта', 1, 'every_session', false)
  t.assertEqual((await adminApi('PUT', '/preview', { discountCampaignId: null, offerIds: [draft] })).status, 200, 'преглед на оферта')
  const s = await openSession(admin, '/lobby')
  const root = s.page.locator('[data-banner-offer-root="1"]')
  await root.waitFor({ timeout: 40_000 })
  t.assertEqual(await root.locator('[data-banner-offer-preview="1"]').count(), 1, 'лента „ПРЕГЛЕД“')
  await sleep(900) // защита от неволно докосване: първите 800 ms след появата банерът не отваря потвърждение
  await root.locator('[data-banner-offer-open]').click()
  const buy = s.page.locator('[data-banner-offer-buy]').first()
  await buy.waitFor()
  t.assert(await buy.isDisabled(), '„Купи“ е изключен')
  await buy.click({ force: true }).catch(() => undefined)
  await sleep(500)
  t.assertEqual(countRequests(s, 'POST', '/api/shop/offer-checkout'), 0, 'клиентът не праща заявка за покупка')
  const direct = await httpJson(API_PORT, 'POST', '/api/shop/offer-checkout', { cookie: admin.cookie, body: { offerId: draft, expectedPriceCents: 499 } })
  t.assertEqual([direct.status, direct.body.code], [409, 'preview_mode'], 'сървърът отказва покупка в преглед')
  const publicSee = await asUser(buyer, 'GET', '/api/shop/promotions/banner-offers')
  t.assert(!(publicSee.body.offers as Array<{ offerId: string }>).some((o) => o.offerId === draft), 'играчът не получава непубликувана оферта')
  const playerDirect = await asUser(buyer, 'POST', '/api/shop/offer-checkout', { offerId: draft, expectedPriceCents: 499 })
  t.assertEqual([playerDirect.status, playerDirect.body.code], [409, 'offer_unavailable'], 'играч не може да купи непубликувана оферта')
  await s.context.close()
  await adminApi('DELETE', '/preview')
  await adminApi('DELETE', `/offers/${draft}`)
})

// ═══ A5. Сравнителна цена: непълна история и предишна промоция ═══
await t.check('[A5] H1: зачертава се най-ниската предишна цена (не редовната); при непълна история — само таксуваната цена, без сравнение и процент', async () => {
  // vip_30: историята му започва едва преди 5 дни (непълна за 30-дневния прозорец).
  db.prepare("UPDATE shop_price_history SET recorded_at = ? WHERE category = 'vip' AND product_id = 'vip_30' AND event_kind = 'baseline'").run(new Date(Date.now() - 5 * 86_400_000).toISOString())
  const rules = {
    categoryPercent: { coins: 30 },
    products: [{ category: 'coins', productId: COIN_PLAIN.productId, excluded: true }, { category: 'vip', productId: 'vip_30', percent: 10 }],
  }
  const campaign = await createDiscount('Сравнителна цена', rules, true)
  const view = (await asUser(buyer, 'GET', '/api/shop/promotions')).body.discount.items as Array<{ category: string; productId: string; salePriceCents: number; comparison: { referencePriceCents: number; percent: number | null } | null }>
  const coin = view.find((i) => i.category === 'coins' && i.productId === COIN_PROMO.productId)!
  const vip = view.find((i) => i.category === 'vip' && i.productId === 'vip_30')!
  // Най-ниската цена за 30 дни е предишната промоция A (не редовната): зачертава се тя.
  t.assertEqual(coin.comparison?.referencePriceCents, campaignASalePrice, 'сървърът: сравнителната цена е най-ниската предишна (кампания A), не редовната')
  t.assertEqual(vip.comparison, null, 'сървърът: непълна история → без сравнение')
  t.assert(vip.salePriceCents === 710, `vip_30 се таксува 7,10: ${vip.salePriceCents}`)

  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  const coinCard = s.page.locator('article, div').filter({ has: s.page.locator(`[data-lobby-shop-package="${COIN_PROMO.productId}"]`) }).last()
  const old = coinCard.locator('[data-shop-price-old="1"]').first()
  await old.waitFor({ timeout: 15_000 })
  t.assertEqual((await old.innerText()).replace(/\s/g, ''), euro(campaignASalePrice).replace(/\s/g, ''), 'зачертана е най-ниската предишна цена')
  t.assert((await old.innerText()).replace(/\s/g, '') !== euro(COIN_PROMO.regularPriceCents).replace(/\s/g, ''), 'не е редовната цена')
  const expectedPercent = Math.floor(((campaignASalePrice - coin.salePriceCents) * 100) / campaignASalePrice)
  t.assertEqual((await coinCard.locator('[data-shop-price-percent="1"]').first().innerText()).replace(/\s/g, ''), `−${expectedPercent}%`, 'процентът е спрямо сравнителната цена (закръглен надолу)')

  await openShopTab(s, 'vip')
  const vipCard = s.page.locator('article').filter({ has: s.page.locator('[data-vip-purchase-package="vip_30"]') }).first()
  await vipCard.locator('[data-shop-price-current="1"]').waitFor({ timeout: 15_000 })
  t.assertEqual(await vipCard.locator('[data-shop-price-old], [data-shop-price-percent], s').count(), 0, 'непълна история: без зачертана цена и процент')
  t.assertEqual((await vipCard.locator('[data-shop-price-current="1"]').innerText()).replace(/\s/g, ''), euro(710).replace(/\s/g, ''), 'само таксуваната цена 7,10')
  // Покупката потвърждава ТОЧНО показаната (таксуваната) цена — платежната архитектура е непроменена.
  const before = sessionCount()
  await vipCard.locator('[data-vip-purchase-package="vip_30"]').click()
  await waitFor('VIP сесия', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s, 'POST', '/api/vip/checkout')!.body!.expectedPriceCents, 710, 'expectedPriceCents = показаната таксувана цена')
  t.assertEqual(newestSessionAmount(), 710, 'Stripe: 7,10')
  await shot(s, 'compare-vip')
  await s.context.close()
  await stopDiscount(campaign)
})

// ═══ F. Изключени промоции ═══
await t.check('[F1] изключени промоции: магазинът работи както досега — редовни цени, без блокове; покупка по редовна цена; без банер', async () => {
  const campaign = await createDiscount('Преди изключване', PROMO_RULES(), true)
  const offer = await createOffer('Преди изключване', 5, 'every_session', true)
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '' })
  const s = await openSession(buyer, '/shop')
  await waitShop(s)
  await sleep(1500)
  t.assertEqual(await s.page.locator('[data-shop-promo-header]').count(), 0, 'без заглавен блок')
  t.assertEqual(await s.page.locator('[data-shop-price-old]').count(), 0, 'без зачеркнати цени')
  t.assertEqual(await s.page.locator('[data-shop-price-discounted], [data-shop-price-current]').count(), 0, 'без промо цени')
  const plainCard = s.page.locator('article, div').filter({ has: s.page.locator(`[data-lobby-shop-package="${COIN_PROMO.productId}"]`) }).last()
  t.assert((await plainCard.innerText()).replace(/\s/g, '').includes(euro(COIN_PROMO.regularPriceCents).replace(/\s/g, '')), 'редовната цена')
  const before = sessionCount()
  await buyCoinViaUi(s, COIN_PROMO.productId)
  await waitFor('покупка по редовна цена', () => sessionCount() === before + 1)
  t.assertEqual(lastRequest(s, 'POST', '/api/shop/checkout')!.body!.expectedPriceCents, COIN_PROMO.regularPriceCents, 'потвърдена е редовната цена')
  t.assertEqual(newestSessionAmount(), COIN_PROMO.regularPriceCents, 'Stripe: редовна цена')
  await s.context.close()
  const lobby = await openSession(buyer, '/lobby')
  await lobby.page.locator('[data-lobby-nav-shop]').first().waitFor({ timeout: 40_000 })
  await sleep(6000)
  t.assertEqual(await lobby.page.locator('[data-banner-offer-root]').count(), 0, 'без банер при изключен флаг')
  const direct = await asUser(buyer, 'POST', '/api/shop/offer-checkout', { offerId: offer, expectedPriceCents: 499 })
  t.assertEqual([direct.status, direct.body.code], [409, 'offer_unavailable'], 'оферта не се купува при изключен флаг')
  await lobby.context.close()
  void campaign
})

await t.check('[G] няма необработени JS грешки в страниците', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
await mock.close()
db.close()
await root.cleanup()
t.finish()

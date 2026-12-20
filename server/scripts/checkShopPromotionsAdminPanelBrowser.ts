/**
 * checkShopPromotionsAdminPanelBrowser.ts
 *
 * „Празнични оферти“, Етап 3 — РЕАЛЕН браузър (Chromium през Playwright) върху
 * административния панел, свързан с РЕАЛНИЯ сървър (src/index.ts, изолирана
 * временна база). Без мрежа извън loopback, без реални плащания, без
 * production ключове/база.
 *
 * Панелът се компилира от изходния код (esbuild) и се зарежда в празна
 * страница на http://localhost:5173; заявките към /api/ се препращат към
 * реалния сървър с бисквитката на съответния профил (route proxy) — така се
 * тества точно кодът, който ще се отваря от менюто, срещу истинското API.
 *
 *   A. Отваряне, празно състояние, клиентска валидация (без заявка)
 *   B. Кампания: създаване, правила по продукт, авторитетен преглед на цените,
 *      изображение, активиране с потвърждение (отказ → непроменена), публичен ефект
 *   C. Припокриване (съобщение от сървъра), прекратяване, архив, график + връщане в чернова
 *   D. Банер оферти: създаване, активиране без изображение (отказ), с изображение, публичен ефект
 *   E. Режим „Преглед“, журнал (+филтър), история на цените (честна „потвърдена“)
 *   F. Сигурност: XSS в имена, играч без достъп, мобилен изглед без хоризонтален скрол
 *   G. Изключен флаг: панелът е само за четене и прекратяване
 */
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import sharp from 'sharp'
import { httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type RunningServer } from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsAdminPanelBrowser')
const ORIGIN = 'http://localhost:5173'
const ADMIN_API = '/api/admin/shop-promotions'

// ─── Компилиране на панела от изходния код ──────────────────────────────────
const bundle = await build({
  entryPoints: [resolve(process.cwd(), '..', 'src', 'app', 'adminShopPromotions', 'showAdminShopPromotionsPanel.ts')],
  bundle: true,
  format: 'iife',
  globalName: 'ASP',
  platform: 'browser',
  target: 'es2022',
  write: false,
  logLevel: 'silent',
})
const bundleJs = bundle.outputFiles[0]!.text
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>asp</title></head><body style="margin:0;background:#000"><script>${bundleJs.replace(/<\/script>/gi, '<\\/script>')}</script></body></html>`

// ─── Среда ──────────────────────────────────────────────────────────────────
const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl }
let server: RunningServer = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const player = await registerUser(server.port, root.databaseFile, 'player')
{
  const db = new DatabaseSync(root.databaseFile)
  db.exec('PRAGMA busy_timeout = 5000;')
  db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)
  db.close()
}

const adminApi = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const playerApi = (method: string, path: string, body?: unknown) => httpJson(server.port, method, path, { cookie: player.cookie, body })

const PNG = await sharp({ create: { width: 96, height: 96, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 0.6 } } }).png().toBuffer()

// ─── Браузър с препращане на /api към реалния сървър ───────────────────────
const browser = await chromium.launch({ headless: true })
const OPEN_PANEL_JS = `(() => { if (window.__panel) window.__panel.close(); window.__panel = window.ASP.showAdminShopPromotionsPanel({ getApiBaseUrl: () => '' }); })()`
const requestLog: Array<{ method: string; path: string; status: number }> = []
const consoleProblems: string[] = []

async function newContext(cookie: string, viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport })
  // tsx (esbuild keepNames) вмъква __name() във функциите за page.evaluate/locator.evaluate — в страницата го няма.
  await context.addInitScript('window.__name = (target) => target')
  await context.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === '/') {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE_HTML })
      return
    }
    if (!url.pathname.startsWith('/api/')) {
      await route.fulfill({ status: 404, body: 'not found' })
      return
    }
    const headers: Record<string, string> = { Cookie: cookie, Connection: 'close' }
    const contentType = request.headers()['content-type']
    if (contentType !== undefined) headers['Content-Type'] = contentType
    const body = request.postDataBuffer()
    // Само GET се повтаря при прекъсната връзка (идемпотентно); мутациите — не.
    let upstream: Response | null = null
    for (let attempt = 0; upstream === null; attempt++) {
      try {
        upstream = await fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, { method: request.method(), headers, body: body === null ? undefined : new Uint8Array(body) })
      } catch (error) {
        if (request.method() !== 'GET' || attempt >= 2) throw error
        await sleep(150)
      }
    }
    requestLog.push({ method: request.method(), path: url.pathname + url.search, status: upstream.status })
    await route.fulfill({
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' },
      body: Buffer.from(await upstream.arrayBuffer()),
    })
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => consoleProblems.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('Failed to load resource')) consoleProblems.push(`console.error: ${message.text()}`)
  })
  await page.goto(`${ORIGIN}/`)
  return { context, page }
}

async function waitUntil(label: string, probe: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await sleep(60)
  }
  throw new Error(`Изтече времето: ${label}`)
}

const { context: adminContext, page } = await newContext(admin.cookie)
const panel = page.locator('#admin-shop-promotions-panel')
const noticeText = async (): Promise<string> => ((await panel.locator('[data-asp-notice]').textContent()) ?? '').trim()
const noticeVisible = async (): Promise<boolean> => panel.locator('[data-asp-notice]').isVisible()
const card = (kind: 'discount' | 'offer', name: string) => panel.locator(`[data-asp-card="${kind}"]`, { hasText: name })
const tab = (key: string) => panel.locator(`[data-asp-tab="${key}"]`)

async function openPanel(targetPage: Page = page): Promise<void> {
  await targetPage.evaluate(OPEN_PANEL_JS)
  await targetPage.locator('#admin-shop-promotions-panel [data-asp-tabs] button').first().waitFor({ timeout: 8000 })
  await waitUntil('първоначално зареждане', async () => !(await targetPage.locator('#admin-shop-promotions-panel [data-asp-body]').innerText()).includes('Зареждане…'))
}

async function clickAction(action: string, kind?: string, name?: string): Promise<void> {
  if (name !== undefined && kind !== undefined) {
    await card(kind as 'discount' | 'offer', name).locator(`[data-asp-action="${action}"]`).click()
  } else {
    await panel.locator(`[data-asp-action="${action}"]`).first().click()
  }
}

/** Снимка за ръчен преглед (само ако е зададена папка). */
async function shot(name: string, target: Page = page): Promise<void> {
  const dir = process.env.ASP_SCREENSHOT_DIR
  if (dir === undefined) return
  await target.screenshot({ path: resolve(dir, `asp-${name}.png`), fullPage: false }).catch(() => undefined)
}

const requestsMatching = (method: string, pathPart: string) => requestLog.filter((r) => r.method === method && r.path.includes(pathPart))

// каталог от истинския сървър
const snapshot0 = (await adminApi('GET', '')).body as { catalog: Array<{ category: string; productId: string; title: string; regularPriceCents: number }> }
const catalog = snapshot0.catalog
const coinProduct = catalog.find((p) => p.category === 'coins')!
const vipProduct = catalog.find((p) => p.category === 'vip')!

// ═══ A. Отваряне и валидация ═══
await t.check('[A1] отваряне: панел, табове, празно състояние, без банери; „Нова кампания“ е активна', async () => {
  await openPanel()
  t.assert(await panel.isVisible(), 'панелът е видим')
  t.assertEqual(await panel.locator('[role="dialog"] h2').textContent(), 'Празнични оферти', 'заглавие')
  for (const key of ['discounts', 'offers', 'events', 'prices']) t.assert(await tab(key).isVisible(), `таб ${key}`)
  t.assert((await panel.innerText()).includes('Още няма кампании'), 'празно състояние')
  t.assertEqual(await panel.locator('[data-asp-disabled-banner]').count(), 0, 'без банер „изключена“')
  t.assertEqual(await panel.locator('[data-asp-preview-banner]').count(), 0, 'без банер „преглед“')
  t.assert(await panel.locator('[data-asp-action="new"]').isEnabled(), 'бутонът „Нова кампания“ е активен')
})

await t.check('[A2] клиентска валидация: невалидна форма не изпраща заявка и показва съобщение', async () => {
  await clickAction('new')
  await panel.locator('[data-asp-editor="discount"]').waitFor()
  const before = requestsMatching('POST', '/discounts').length
  await clickAction('save-editor')
  t.assert((await noticeText()).includes('Въведи име'), `съобщение: ${await noticeText()}`)
  await panel.locator('[data-asp-f="name"]').fill('Валидация')
  await panel.locator('[data-asp-f="globalPercent"]').fill('95')
  await clickAction('save-editor')
  t.assert((await noticeText()).includes('от 1 до 90'), `процент: ${await noticeText()}`)
  await panel.locator('[data-asp-f="globalPercent"]').fill('abc')
  await clickAction('save-editor')
  t.assert((await noticeText()).includes('цяло число'), `текст: ${await noticeText()}`)
  t.assertEqual(requestsMatching('POST', '/discounts').length, before, 'нито една заявка до сървъра')
})

// ═══ B. Кампания ═══
await t.check('[B1] създаване на кампания: правила по продукт, запис като чернова, авторитетни цени от сървъра', async () => {
  await panel.locator('[data-asp-f="name"]').fill('Коледно намаление')
  await panel.locator('[data-asp-f="globalPercent"]').fill('10')
  await panel.locator('[data-asp-add-product]').selectOption(`${coinProduct.category}/${coinProduct.productId}`)
  await clickAction('add-product')
  t.assertEqual(await panel.locator('[data-asp-prod-row]').count(), 1, 'едно правило по продукт')
  // Попълнените преди добавяне полета не се губят при прерисуване.
  t.assertEqual(await panel.locator('[data-asp-f="name"]').inputValue(), 'Коледно намаление', 'името оцелява')
  t.assertEqual(await panel.locator('[data-asp-f="globalPercent"]').inputValue(), '10', 'процентът оцелява')
  await panel.locator('[data-asp-prod-mode="0"]').selectOption('fixed')
  await panel.locator('[data-asp-prod-fixed="0"]').fill('1,50')
  await panel.locator('[data-asp-add-product]').selectOption(`${vipProduct.category}/${vipProduct.productId}`)
  await clickAction('add-product')
  await panel.locator('[data-asp-prod-mode="1"]').selectOption('excluded')
  t.assertEqual(await panel.locator('[data-asp-prod-fixed="0"]').inputValue(), '1,50', 'ръчната цена оцелява след смяна на другия ред')
  await clickAction('save-editor')
  await waitUntil('запис', async () => (await card('discount', 'Коледно намаление').count()) === 1)
  t.assert((await noticeText()).includes('Запазено като чернова'), `съобщение: ${await noticeText()}`)
  const saved = ((await adminApi('GET', '')).body.discounts as Array<Record<string, any>>).find((c) => c.name === 'Коледно намаление')!
  t.assertEqual(saved.status, 'draft', 'чернова на сървъра')
  t.assertEqual(saved.rules.globalPercent, 10, 'общ процент записан')
  const coinRule = saved.rules.products.find((r: any) => r.productId === coinProduct.productId)
  t.assertEqual([coinRule.fixedPriceCents, coinRule.percent, coinRule.excluded], [150, null, false], '1,50 € → 150 цента')
  t.assert(saved.rules.products.find((r: any) => r.productId === vipProduct.productId).excluded, 'изключеният продукт е записан')
  // Прегледът на цените идва от сървъра.
  await panel.locator('[data-asp-prices]').waitFor()
  const pricesText = await panel.locator('[data-asp-prices]').innerText()
  t.assert(pricesText.includes('намалени продукти'), 'има обобщение')
  t.assert(/1,50/.test(pricesText), `ръчната цена се вижда в прегледа: ${pricesText.slice(0, 200)}`)
  t.assert(pricesText.includes('изключен'), 'изключеният продукт е означен')
  // H1: админът вижда ДО активиране кои продукти ще покажат зачертана цена и процент (свежа база → историята е непълна → никой).
  t.assert(/сравнителна цена/i.test(pricesText) && pricesText.includes('не е потвърдена') && pricesText.includes('без зачертана цена и процент'), `сравнителната цена е обяснена: ${pricesText.slice(0, 600)}`)
  t.assert(requestsMatching('GET', '/prices').length >= 1, 'цените са поискани от сървъра')
  await panel.locator('[data-asp-prices]').scrollIntoViewIfNeeded()
  await shot('editor-discount')
})

await t.check('[B2] качване на изображение: валидира се, записва се, показва се реално (naturalWidth > 0)', async () => {
  await panel.locator('[data-asp-image-file]').setInputFiles({ name: 'promo.png', mimeType: 'image/png', buffer: PNG })
  await clickAction('upload-image')
  await waitUntil('изображение', async () => (await noticeText()).includes('Изображението е качено'))
  const saved = ((await adminApi('GET', '')).body.discounts as Array<Record<string, any>>).find((c) => c.name === 'Коледно намаление')!
  t.assert(typeof saved.imageId === 'string' && saved.imageId.length > 0, 'imageId на сървъра')
  const img = panel.locator('[data-asp-editor="discount"] img').first()
  await img.waitFor()
  try {
    await waitUntil('зареждане на img', async () => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
  } catch (error) {
    const state = await img.evaluate((el: HTMLImageElement) => [el.src, el.complete, el.naturalWidth])
    throw new Error(`${(error as Error).message}; img=${JSON.stringify(state)}; заявки=${JSON.stringify(requestLog.filter((r) => r.path.includes('/images/')))}`)
  }
  // Грешен тип на клиента → без заявка.
  const before = requestsMatching('PUT', '/image').length
  await panel.locator('[data-asp-image-file]').setInputFiles({ name: 'x.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a') })
  await clickAction('upload-image')
  t.assert((await noticeText()).includes('Само PNG или WebP'), `тип: ${await noticeText()}`)
  t.assertEqual(requestsMatching('PUT', '/image').length, before, 'без заявка за GIF')
  // Фалшив PNG → сървърът отказва, съобщението се показва.
  await panel.locator('[data-asp-image-file]').setInputFiles({ name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from('това не е картинка') })
  await clickAction('upload-image')
  await waitUntil('отказ от сървъра', async () => requestsMatching('PUT', '/image').length === before + 1)
  await waitUntil('съобщение', async () => (await noticeText()).length > 0 && !(await noticeText()).includes('Изображението е качено'))
  t.assert(await panel.locator('[data-asp-notice]').evaluate((el: HTMLElement) => el.style.color === 'rgb(254, 202, 202)'), 'съобщението за грешка е в тон „грешка“')
})

await t.check('[B3] активиране: диалог с потвърждение; „Отказ“ не променя нищо; „Да, активирай“ активира', async () => {
  await clickAction('cancel-editor')
  await clickAction('activate', 'discount', 'Коледно намаление')
  const dialog = panel.locator('[data-asp-confirm="activate"]')
  await dialog.waitFor()
  t.assert((await dialog.innerText()).includes('не може да се редактира'), 'предупреждение за заключване')
  const before = requestsMatching('POST', '/activate').length
  await dialog.locator('[data-asp-action="confirm-cancel"]').click()
  t.assertEqual(await panel.locator('[data-asp-confirm]').count(), 0, 'диалогът се затваря')
  t.assertEqual(requestsMatching('POST', '/activate').length, before, 'отказ → без заявка')
  t.assertEqual(((await adminApi('GET', '')).body.discounts as Array<Record<string, any>>)[0]!.status, 'draft', 'още е чернова')
  await clickAction('activate', 'discount', 'Коледно намаление')
  await dialog.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('активна', async () => (await card('discount', 'Коледно намаление').innerText()).includes('Активна'))
  const cardEl = card('discount', 'Коледно намаление')
  t.assertEqual(await cardEl.locator('[data-asp-action="edit"]').count(), 0, 'активна: без „Редактирай“')
  t.assertEqual(await cardEl.locator('[data-asp-action="delete"]').count(), 0, 'активна: без „Изтрий“')
  t.assertEqual(await cardEl.locator('[data-asp-action="activate"]').count(), 0, 'активна: без „Активирай“')
  t.assert(await cardEl.locator('[data-asp-action="stop"]').isVisible(), 'има „Прекрати“')
  t.assert((await cardEl.innerText()).includes('Платени покупки: 0'), 'статистика')
  // Публичен ефект (като играч, през реалния сървър).
  const publicView = await playerApi('GET', '/api/shop/promotions')
  t.assertEqual(publicView.body.enabled, true, 'флагът е включен')
  t.assert(publicView.body.discount !== null, 'играчът вижда активната кампания')
  await shot('discount-active')
})

// ═══ C. Припокриване, прекратяване, архив, график ═══
await t.check('[C1] втора кампания не може да се активира едновременно — съобщението е от сървъра', async () => {
  await clickAction('new', 'discount')
  await panel.locator('[data-asp-f="name"]').fill('Втора кампания')
  await panel.locator('[data-asp-f="globalPercent"]').fill('5')
  await clickAction('save-editor')
  await waitUntil('втора чернова', async () => (await card('discount', 'Втора кампания').count()) === 1)
  await clickAction('cancel-editor')
  await clickAction('activate', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('отказ за припокриване', async () => (await noticeText()).includes('припокрива'))
  t.assert((await card('discount', 'Втора кампания').innerText()).includes('Чернова'), 'остава чернова')
})

await t.check('[C2] прекратяване с потвърждение; архивиране; филтър „Покажи архивираните“', async () => {
  await clickAction('stop', 'discount', 'Коледно намаление')
  const dialog = panel.locator('[data-asp-confirm="stop"]')
  await dialog.waitFor()
  t.assert((await dialog.innerText()).includes('24 ч'), 'предупреждение за започнали Stripe сесии')
  await dialog.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('прекратена', async () => (await card('discount', 'Коледно намаление').innerText()).includes('Прекратена'))
  t.assertEqual((await playerApi('GET', '/api/shop/promotions')).body.discount, null, 'играчът вече не вижда кампанията')
  await clickAction('archive', 'discount', 'Коледно намаление')
  await panel.locator('[data-asp-confirm="archive"] [data-asp-action="confirm-ok"]').click()
  await waitUntil('архивирана', async () => (await card('discount', 'Коледно намаление').count()) === 0)
  await panel.locator('[data-asp-show-archived]').check()
  await waitUntil('в архива', async () => (await card('discount', 'Коледно намаление').count()) === 1)
  t.assert((await card('discount', 'Коледно намаление').innerText()).includes('архив'), 'означена като архив')
  await clickAction('unarchive', 'discount', 'Коледно намаление')
  await waitUntil('върната от архив', async () => (await card('discount', 'Коледно намаление').count()) === 0)
  await panel.locator('[data-asp-show-archived]').uncheck()
  await waitUntil('отново в основния списък', async () => (await card('discount', 'Коледно намаление').count()) === 1)
})

await t.check('[C3] график (София): насрочване, „Върни в чернова“, дублиране, изтриване на чернова', async () => {
  await clickAction('edit', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-editor="discount"]').waitFor()
  await panel.locator('[data-asp-f="startsAtLocal"]').fill('2099-07-01T10:00')
  await clickAction('save-editor')
  await waitUntil('запис на график', async () => (await noticeText()).includes('Запазено'))
  const stored = ((await adminApi('GET', '')).body.discounts as Array<Record<string, any>>).find((c) => c.name === 'Втора кампания')!
  t.assertEqual(stored.startsAt, '2099-07-01T07:00:00.000Z', '10:00 Europe/Sofia през лятото = 07:00Z')
  await clickAction('cancel-editor')
  await clickAction('activate', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('насрочена', async () => (await card('discount', 'Втора кампания').innerText()).includes('Насрочена'))
  t.assert(await card('discount', 'Втора кампания').locator('[data-asp-action="unschedule"]').isVisible(), 'има „Върни в чернова“')
  t.assertEqual(await card('discount', 'Втора кампания').locator('[data-asp-action="stop"]').count(), 0, 'насрочената не се „прекратява“')
  await clickAction('unschedule', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-confirm="unschedule"] [data-asp-action="confirm-ok"]').click()
  await waitUntil('отново чернова', async () => (await card('discount', 'Втора кампания').innerText()).includes('Чернова'))
  await clickAction('duplicate', 'discount', 'Втора кампания')
  await waitUntil('копие', async () => (await card('discount', 'Втора кампания (копие)').count()) === 1)
  await clickAction('delete', 'discount', 'Втора кампания (копие)')
  await panel.locator('[data-asp-confirm="delete"] [data-asp-action="confirm-ok"]').click()
  await waitUntil('изтрито', async () => (await card('discount', 'Втора кампания (копие)').count()) === 0)
})

// ═══ D. Банер оферти ═══
await t.check('[D1] оферта: създаване през формата, точни стойности на сървъра; невалидно не се изпраща', async () => {
  await tab('offers').click()
  await clickAction('new', 'offer')
  await panel.locator('[data-asp-editor="offer"]').waitFor()
  const before = requestsMatching('POST', '/offers').length
  await panel.locator('[data-asp-f="name"]').fill('Новогодишна оферта')
  await panel.locator('[data-asp-f="priceEuro"]').fill('4.99')
  await clickAction('save-editor')
  t.assert((await noticeText()).includes('жълтици, VIP дни'), `без съдържание: ${await noticeText()}`)
  t.assertEqual(requestsMatching('POST', '/offers').length, before, 'без заявка при невалидно')
  await panel.locator('[data-asp-f="coinsAmount"]').fill('500000')
  await panel.locator('[data-asp-f="vipDays"]').fill('7')
  await panel.locator('[data-asp-f="priority"]').fill('5')
  await panel.locator('[data-asp-f="frequency"]').selectOption('every_session')
  await clickAction('save-editor')
  await waitUntil('оферта записана', async () => (await card('offer', 'Новогодишна оферта').count()) === 1)
  const offer = ((await adminApi('GET', '')).body.offers as Array<Record<string, any>>).find((o) => o.name === 'Новогодишна оферта')!
  t.assertEqual([offer.coinsAmount, offer.vipDays, offer.priceCents, offer.priority, offer.frequency, offer.status], [500000, 7, 499, 5, 'every_session', 'draft'], 'точни стойности')
  const cardText = await card('offer', 'Новогодишна оферта').innerText()
  t.assert(cardText.includes('500') && cardText.includes('7 дни VIP') && /4,99/.test(cardText), `карта: ${cardText.slice(0, 160)}`)
})

await t.check('[D2] активиране без изображение се отказва от сървъра; с изображение — минава и играчът я вижда', async () => {
  await clickAction('cancel-editor')
  await clickAction('activate', 'offer', 'Новогодишна оферта')
  await panel.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('отказ без картинка', async () => (await noticeText()).toLowerCase().includes('изображение'))
  t.assert((await card('offer', 'Новогодишна оферта').innerText()).includes('Чернова'), 'остава чернова')
  await clickAction('edit', 'offer', 'Новогодишна оферта')
  await panel.locator('[data-asp-image-file]').setInputFiles({ name: 'banner.png', mimeType: 'image/png', buffer: PNG })
  await clickAction('upload-image')
  await waitUntil('банер качен', async () => (await noticeText()).includes('Изображението е качено'))
  await clickAction('cancel-editor')
  await clickAction('activate', 'offer', 'Новогодишна оферта')
  await panel.locator('[data-asp-action="confirm-ok"]').click()
  await waitUntil('оферта активна', async () => (await card('offer', 'Новогодишна оферта').innerText()).includes('Активна'))
  const view = await playerApi('GET', '/api/shop/promotions/banner-offers')
  t.assertEqual((view.body.offers as Array<Record<string, any>>).length, 1, 'играчът вижда офертата')
  await tab('offers').click()
  await shot('offers-list')
})

// ═══ E. Преглед, журнал, история на цените ═══
await t.check('[E1] режим „Преглед“: включва се, банерът е видим, играчът не вижда непубликуваното, изчиства се', async () => {
  await tab('discounts').click()
  await clickAction('preview', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-preview-banner]').waitFor()
  t.assert((await panel.locator('[data-asp-preview-banner]').innerText()).includes('не можеш да купуваш'), 'предупреждение за покупки')
  t.assertEqual((await adminApi('GET', '/preview')).body.preview.discountCampaignId !== null, true, 'преглед на сървъра')
  t.assertEqual((await playerApi('GET', '/api/shop/promotions')).body.discount, null, 'играчът не вижда прегледа')
  t.assertEqual(await card('discount', 'Втора кампания').locator('[data-asp-action="preview"]').getAttribute('aria-pressed'), 'true', 'бутонът е натиснат')
  await clickAction('clear-preview')
  await waitUntil('без банер', async () => (await panel.locator('[data-asp-preview-banner]').count()) === 0)
  t.assertEqual((await adminApi('GET', '/preview')).body.preview.discountCampaignId, null, 'прегледът е изчистен')
  // Публикувана кампания не може да се показва в преглед (няма бутон).
  t.assertEqual(await card('discount', 'Коледно намаление').locator('[data-asp-action="preview"]').count(), 0, 'прекратена: без „преглед“')
  await clickAction('preview', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-preview-banner]').waitFor()
  await shot('preview-on')
  await clickAction('clear-preview')
})

await t.check('[E2] журнал: събития с български етикети и актьор; филтър по вид', async () => {
  await tab('events').click()
  await waitUntil('журнал зареден', async () => (await panel.locator('[data-asp-event]').count()) > 0)
  const text = await panel.locator('[data-asp-body]').innerText()
  for (const label of ['Създадена', 'Активирана', 'Прекратена', 'Дублирана', 'Изтрита']) t.assert(text.includes(label), `липсва „${label}“`)
  t.assert(text.includes('Коледно намаление') && text.includes('Новогодишна оферта'), 'имена на промоциите')
  t.assert(text.includes('Offersadmin'), `актьор (име на админа): ${text.slice(0, 200)}`)
  await panel.locator('[data-asp-events-filter]').selectOption('banner_offer')
  await waitUntil('филтър', async () => !(await panel.locator('[data-asp-body]').innerText()).includes('Коледно намаление'))
  t.assert((await panel.locator('[data-asp-body]').innerText()).includes('Новогодишна оферта'), 'остават офертите')
})

await t.check('[E3] история на цените: избор на продукт, редове, честен етикет за най-ниска цена (не „потвърдена“ при непълна история)', async () => {
  await tab('prices').click()
  await panel.locator('[data-asp-price-product]').selectOption(`${coinProduct.category}/${coinProduct.productId}`)
  await panel.locator('[data-asp-lowest]').waitFor()
  const lowest = await panel.locator('[data-asp-lowest]').innerText()
  const history = ((await adminApi('GET', `/price-history?category=${coinProduct.category}&productId=${coinProduct.productId}`)).body as Record<string, any>)
  t.assertEqual(history.lowestLast30Days.confirmed, false, 'сървърът: историята е твърде млада за потвърждение')
  t.assert(!lowest.includes('(потвърдена)'), `непълна история не се представя като потвърдена: ${lowest}`)
  t.assert(lowest.includes('НЕ може да се показва'), 'ясно предупреждение')
  const tableText = await panel.locator('[data-asp-body] table').innerText()
  t.assert(tableText.includes('Начална стойност'), 'има начален ред')
  t.assert(tableText.includes('Начало на промоция') && tableText.includes('Край на промоция'), 'кампанията е в историята')
})

// ═══ F. Сигурност и оформление ═══
await t.check('[F1] XSS: име с HTML се показва като текст, без изпълнение', async () => {
  await tab('discounts').click()
  await clickAction('new', 'discount')
  const evil = '<img src=x onerror="window.__xss=1"><b>x</b>'
  await panel.locator('[data-asp-f="name"]').fill(evil)
  await panel.locator('[data-asp-f="globalPercent"]').fill('3')
  await clickAction('save-editor')
  await waitUntil('записана', async () => (await panel.locator('[data-asp-card="discount"]').filter({ hasText: '<img src=x' }).count()) === 1)
  await sleep(300)
  t.assertEqual(await page.evaluate('window.__xss'), undefined, 'onerror не се изпълнява')
  t.assertEqual(await panel.locator('[data-asp-card="discount"] b', { hasText: /^x$/ }).count(), 0, 'няма инжектиран <b>x</b>')
  // Журналът и редакторът също са безопасни.
  await clickAction('edit', 'discount', '<img src=x')
  t.assertEqual(await panel.locator('[data-asp-f="name"]').inputValue(), evil, 'полето пази стойността буквално')
  await clickAction('cancel-editor')
  await clickAction('delete', 'discount', '<img src=x')
  await panel.locator('[data-asp-confirm="delete"] [data-asp-action="confirm-ok"]').click()
  await waitUntil('изтрита', async () => (await panel.locator('[data-asp-card="discount"]').filter({ hasText: '<img src=x' }).count()) === 0)
})

await t.check('[F2] клавиатура и достъпност: Escape затваря диалог → редактор → панел; фокусът се връща', async () => {
  await clickAction('new', 'discount')
  await panel.locator('[data-asp-editor]').waitFor()
  await clickAction('activate', 'discount', 'Втора кампания')
  await panel.locator('[data-asp-confirm]').waitFor()
  t.assertEqual(await panel.locator('[role="dialog"]').getAttribute('aria-modal'), 'true', 'aria-modal')
  await page.keyboard.press('Escape')
  t.assertEqual(await panel.locator('[data-asp-confirm]').count(), 0, '1× Escape затваря диалога')
  t.assertEqual(await panel.locator('[data-asp-editor]').count(), 1, 'редакторът още е отворен')
  await page.keyboard.press('Escape')
  t.assertEqual(await panel.locator('[data-asp-editor]').count(), 0, '2× Escape затваря редактора')
  await page.keyboard.press('Escape')
  t.assertEqual(await page.locator('#admin-shop-promotions-panel').count(), 0, '3× Escape затваря панела')
})

await t.check('[F3] мобилен изглед (390 px): без хоризонтален скрол на страницата, редакторът се побира', async () => {
  const { context, page: mobile } = await newContext(admin.cookie, { width: 390, height: 800 })
  await openPanel(mobile)
  const mobilePanel = mobile.locator('#admin-shop-promotions-panel')
  await mobilePanel.locator('[data-asp-action="new"]').click()
  await mobilePanel.locator('[data-asp-editor="discount"]').waitFor()
  await mobilePanel.locator('[data-asp-add-product]').selectOption(`${coinProduct.category}/${coinProduct.productId}`)
  await mobilePanel.locator('[data-asp-action="add-product"]').click()
  const overflow = (await mobile.evaluate(`(() => { const host = document.getElementById('admin-shop-promotions-panel'); return { host: host.scrollWidth - host.clientWidth, doc: document.documentElement.scrollWidth - document.documentElement.clientWidth } })()`)) as { host: number; doc: number }
  t.assert(overflow.host <= 1 && overflow.doc <= 1, `хоризонтален излишък: ${JSON.stringify(overflow)}`)
  await shot('mobile-editor', mobile)
  await context.close()
})

await t.check('[F4] играч (не-админ): панелът показва „Нямаш достъп“, без данни; сървърът връща 403', async () => {
  const { context, page: other } = await newContext(player.cookie)
  await other.evaluate(OPEN_PANEL_JS)
  const otherPanel = other.locator('#admin-shop-promotions-panel')
  await waitUntil('отказ', async () => (await otherPanel.innerText()).includes('Нямаш достъп'))
  t.assertEqual(await otherPanel.locator('[data-asp-card]').count(), 0, 'без карти')
  t.assertEqual(await otherPanel.locator('[data-asp-action="new"]').count(), 0, 'без „Нова“')
  t.assertEqual((await playerApi('GET', ADMIN_API)).status, 403, 'API 403')
  await context.close()
})

// ═══ G. Изключен флаг ═══
await t.check('[G1] изключен флаг: банер, само „Прекрати“ и четене; създаване/активиране недостъпни', async () => {
  await page.evaluate('window.__panel && window.__panel.close()')
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '' })
  await openPanel()
  t.assert(await panel.locator('[data-asp-disabled-banner]').isVisible(), 'банер „изключена“')
  t.assert((await panel.locator('[data-asp-disabled-banner]').innerText()).includes('Функцията е изключена'), 'текст на банера')
  t.assert(!(await panel.locator('[data-asp-action="new"]').isEnabled()), '„Нова кампания“ е недостъпна')
  // Активната оферта от D2 още е активна и може да се прекрати.
  await tab('offers').click()
  const offerCard = card('offer', 'Новогодишна оферта')
  t.assert((await offerCard.innerText()).includes('Активна'), 'оферта още активна')
  for (const action of ['edit', 'activate', 'duplicate', 'delete', 'archive', 'preview']) {
    t.assertEqual(await offerCard.locator(`[data-asp-action="${action}"]`).count(), 0, `при изключен флаг няма „${action}“`)
  }
  await tab('discounts').click()
  t.assertEqual(await card('discount', 'Втора кампания').locator('[data-asp-action]').count(), 0, 'чернова: без действия при изключен флаг')
  await tab('offers').click()
  await offerCard.locator('[data-asp-action="stop"]').click()
  await panel.locator('[data-asp-confirm="stop"] [data-asp-action="confirm-ok"]').click()
  await waitUntil('оферта прекратена', async () => (await offerCard.innerText()).includes('Прекратена'))
  t.assertEqual((await adminApi('GET', '')).body.enabled, false, 'сървърът: флагът е изключен')
  t.assertEqual(((await adminApi('GET', '')).body.offers as Array<Record<string, any>>).find((o) => o.name === 'Новогодишна оферта')!.status, 'stopped', 'на сървъра е прекратена')
})

await t.check('[H] няма JS грешки и необработени отхвърляния по време на целия тест', () => {
  t.assertEqual(consoleProblems, [], 'конзолата е чиста')
})

await browser.close()
await server.stop()
await mock.close?.()
await root.cleanup()
t.finish()

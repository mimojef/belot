/**
 * checkShopBannerOfferFrequencyEditPanelBrowser.ts
 *
 * „Празнични оферти“ — бутон „Редактирай“ за активна / паузирана / насрочена банер оферта в РЕАЛНИЯ админ панел (Chromium през
 * Playwright, панелът е компилиран от изходния код с esbuild) срещу РЕАЛНИЯ сървър (изолирана временна база). Без реални плащания.
 *
 *   P1. бутонът „Редактирай“ (честота) е на активна, паузирана и насрочена; няма го на прекратена; чернова запазва пълния редактор
 *   P2. редакторът на честотата: САМО избор на честота (без име/цена/приоритет/срокове); „Запази“ е изключен без промяна;
 *       запис → заявка PUT …/frequency с тяло само { frequency }; картата показва новата честота; другото непроменено
 *   P3. паузирана (остава на пауза, „Продължи“ е налично) и насрочена; отказ/Escape → без заявка
 *   P4. журналът показва „Променена честота“ със стара → нова стойност
 *   P5. остаряло състояние (офертата е прекратена, докато редакторът е отворен) → ясна грешка, без срив
 *   P6. мобилен изглед без хоризонтален скрол; няма JS грешки
 */
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import sharp from 'sharp'
import { httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type RunningServer } from './shopHttpHarness.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferFrequencyEditPanelBrowser')
const ORIGIN = 'http://localhost:5173'
const ADMIN_API = '/api/admin/shop-promotions'

const bundle = await build({
  entryPoints: [resolve(process.cwd(), '..', 'src', 'app', 'adminShopPromotions', 'showAdminShopPromotionsPanel.ts')],
  bundle: true, format: 'iife', globalName: 'ASP', platform: 'browser', target: 'es2022', write: false, logLevel: 'silent',
})
const bundleJs = bundle.outputFiles[0]!.text
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>asp</title></head><body style="margin:0;background:#000"><script>${bundleJs.replace(/<\/script>/gi, '<\\/script>')}</script></body></html>`

const root = await makeIsolatedServerRoot()
let server: RunningServer = await startShopServer(root, { SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)
const adminApi = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const PNG = await sharp({ create: { width: 96, height: 96, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 0.6 } } }).png().toBuffer()
const IMAGE_DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`

async function createOffer(name: string, frequency: string, mode: 'active' | 'paused' | 'scheduled' | 'draft' | 'stopped'): Promise<string> {
  const created = await adminApi('POST', '/offers', {
    name, coinsAmount: 1_000_000, vipDays: 7, priceCents: 599, frequency, priority: 50,
    ...(mode === 'scheduled' ? { startsAt: new Date(Date.now() + 6 * 3_600_000).toISOString() } : {}),
  })
  if (created.status !== 200) throw new Error(`create: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  if ((await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })).status !== 200) throw new Error('image')
  if (mode !== 'draft' && (await adminApi('POST', `/offers/${id}/activate`, { confirm: true })).status !== 200) throw new Error('activate')
  if (mode === 'paused' && (await adminApi('POST', `/offers/${id}/pause`, {})).status !== 200) throw new Error('pause')
  if (mode === 'stopped' && (await adminApi('POST', `/offers/${id}/stop`, {})).status !== 200) throw new Error('stop')
  return id
}
const offerRow = (id: string) => db.prepare('SELECT * FROM shop_banner_offers WHERE offer_id = ?').get(id) as Record<string, any>
const FIXED = ['offer_id', 'name', 'status', 'coins_amount', 'vip_days', 'price_cents', 'priority', 'starts_at', 'ends_at', 'image_id', 'paused_at', 'created_at']
const fixed = (id: string) => Object.fromEntries(FIXED.map((k) => [k, offerRow(id)[k]]))

const browser = await chromium.launch({ headless: true })
const problems: string[] = []
const frequencyRequests: Array<{ method: string; path: string; body: string | null }> = []
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addInitScript('window.__name = (target) => target')
await context.route(`${ORIGIN}/**`, async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  if (url.pathname === '/') { await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE_HTML }); return }
  if (!url.pathname.startsWith('/api/')) { await route.fulfill({ status: 404, body: 'not found' }); return }
  if (url.pathname.endsWith('/frequency')) frequencyRequests.push({ method: request.method(), path: url.pathname, body: request.postData() })
  const headers: Record<string, string> = { Cookie: admin.cookie, Connection: 'close' }
  const contentType = request.headers()['content-type']
  if (contentType !== undefined) headers['Content-Type'] = contentType
  const body = request.postDataBuffer()
  const upstream = await fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, { method: request.method(), headers, body: body === null ? undefined : new Uint8Array(body) })
  await route.fulfill({
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream', 'cache-control': 'no-store' },
    body: Buffer.from(await upstream.arrayBuffer()),
  })
})
const page: Page = await context.newPage()
page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('Failed to load resource')) problems.push(`console.error: ${message.text()}`) })
await page.goto(`${ORIGIN}/`)

const panel = page.locator('#admin-shop-promotions-panel')
const card = (name: string) => panel.locator('[data-asp-card="offer"]', { hasText: name })
const actions = async (name: string): Promise<string[]> => card(name).locator('[data-asp-action]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.aspAction ?? ''))
async function waitUntil(label: string, probe: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (await probe()) return; await sleep(60) }
  throw new Error(`Изтече времето: ${label}`)
}
async function openPanel(): Promise<void> {
  await page.evaluate(`(() => { if (window.__panel) window.__panel.close(); window.__panel = window.ASP.showAdminShopPromotionsPanel({ getApiBaseUrl: () => '' }); })()`)
  await panel.locator('[data-asp-tabs] button').first().waitFor({ timeout: 8000 })
  await waitUntil('зареждане', async () => !(await panel.locator('[data-asp-body]').innerText()).includes('Зареждане…'))
  await panel.locator('[data-asp-tab="offers"]').click()
}
const notice = async () => ((await panel.locator('[data-asp-notice]').textContent()) ?? '').trim()

const ids = {
  active: await createOffer('Активна оферта', 'every_session', 'active'),
  paused: await createOffer('Паузирана оферта', 'daily', 'paused'),
  scheduled: await createOffer('Насрочена оферта', 'once_per_profile', 'scheduled'),
  draft: await createOffer('Чернова оферта', 'daily', 'draft'),
  stopped: await createOffer('Прекратена оферта', 'daily', 'stopped'),
}

await t.check('[P1] „Редактирай“ е на активна, паузирана и насрочена; няма го на прекратена; чернова пази пълния редактор', async () => {
  await openPanel()
  const a = await actions('Активна оферта')
  t.assert(a.includes('edit_frequency') && a.includes('pause') && a.includes('stop'), `активна: ${a.join(',')}`)
  const p = await actions('Паузирана оферта')
  t.assert(p.includes('edit_frequency') && p.includes('resume'), `паузирана: ${p.join(',')}`)
  const s = await actions('Насрочена оферта')
  t.assert(s.includes('edit_frequency') && s.includes('unschedule'), `насрочена: ${s.join(',')}`)
  const st = await actions('Прекратена оферта')
  t.assert(!st.includes('edit_frequency') && !st.includes('edit'), `прекратена: ${st.join(',')}`)
  const d = await actions('Чернова оферта')
  t.assert(d.includes('edit') && !d.includes('edit_frequency'), `чернова: ${d.join(',')}`)
  for (const name of ['Активна оферта', 'Паузирана оферта', 'Насрочена оферта']) {
    t.assertEqual(await card(name).locator('[data-asp-action="edit_frequency"]').textContent(), 'Редактирай', `${name}: надпис „Редактирай“`)
  }
})

await t.check('[P2] редакторът е САМО за честота; „Запази“ е изключен без промяна; запис → PUT …/frequency само с { frequency }; картата и базата', async () => {
  const before = fixed(ids.active)
  await card('Активна оферта').locator('[data-asp-action="edit_frequency"]').click()
  const editor = panel.locator('[data-asp-editor="offer-frequency"]')
  await editor.waitFor()
  t.assertEqual(await editor.locator('[data-asp-f]').count(), 0, 'няма полета за име/цена/приоритет/срокове')
  t.assertEqual(await editor.locator('select').count(), 1, 'само един избор — честота')
  t.assertEqual(await editor.locator('select option').allTextContents(), ['Веднъж за профил', 'Веднъж дневно (по София)', 'При всяка сесия', 'На всеки час', 'При всяка сесия и на всеки час'], 'петте честоти')
  t.assertEqual(await editor.locator('select').inputValue(), 'every_session', 'текущата честота е предварително избрана')
  t.assert(await editor.locator('[data-asp-action="save-frequency"]').isDisabled(), '„Запази“ е изключен без промяна')
  t.assert(/заключени/.test(await editor.innerText()), 'пише, че останалото е заключено')
  await editor.locator('select').selectOption('hourly')
  t.assert(await editor.locator('[data-asp-action="save-frequency"]').isEnabled(), '„Запази“ е включен след промяна')
  await editor.locator('[data-asp-action="save-frequency"]').click()
  await waitUntil('редакторът се затваря', async () => (await panel.locator('[data-asp-editor="offer-frequency"]').count()) === 0)
  t.assert(/Честотата е променена/.test(await notice()), `съобщение: ${await notice()}`)
  t.assert((await card('Активна оферта').innerText()).includes('На всеки час'), 'картата показва „На всеки час“')
  t.assertEqual(frequencyRequests.length, 1, 'точно една заявка')
  t.assertEqual([frequencyRequests[0]!.method, frequencyRequests[0]!.path.endsWith(`/offers/${ids.active}/frequency`)], ['PUT', true], 'PUT …/frequency')
  t.assertEqual(JSON.parse(frequencyRequests[0]!.body ?? '{}'), { frequency: 'hourly' }, 'тялото съдържа само честотата')
  t.assertEqual(fixed(ids.active), before, 'в базата всичко останало е непроменено')
  const raw = offerRow(ids.active)
  t.assertEqual([raw.frequency, raw.repeat_minutes], ['every_session', 60], 'в базата: hourly')
})

await t.check('[P3] паузирана остава на пауза („Продължи“ налично); насрочена; отказ и Escape → без заявка', async () => {
  const pausedBefore = fixed(ids.paused)
  await card('Паузирана оферта').locator('[data-asp-action="edit_frequency"]').click()
  const editor = panel.locator('[data-asp-editor="offer-frequency"]')
  await editor.waitFor()
  t.assert(/на пауза/.test(await editor.innerText()), 'редакторът отбелязва, че е на пауза')
  await editor.locator('select').selectOption('every_session')
  await editor.locator('[data-asp-action="save-frequency"]').click()
  await waitUntil('затворен', async () => (await panel.locator('[data-asp-editor="offer-frequency"]').count()) === 0)
  t.assertEqual(fixed(ids.paused), pausedBefore, 'паузата и данните са непроменени')
  t.assertEqual(offerRow(ids.paused).frequency, 'every_session', 'нова честота')
  t.assert((await actions('Паузирана оферта')).includes('resume'), '„Продължи“ е налично')
  t.assert((await card('Паузирана оферта').innerText()).includes('При всяка сесия'), 'картата: „При всяка сесия“')

  const scheduledBefore = fixed(ids.scheduled)
  await card('Насрочена оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"] select').selectOption('daily')
  await panel.locator('[data-asp-editor="offer-frequency"] [data-asp-action="save-frequency"]').click()
  await waitUntil('затворен 2', async () => (await panel.locator('[data-asp-editor="offer-frequency"]').count()) === 0)
  t.assertEqual(fixed(ids.scheduled), scheduledBefore, 'насрочената: график и данни непроменени')
  t.assertEqual(offerRow(ids.scheduled).frequency, 'daily', 'нова честота')

  const requestsBefore = frequencyRequests.length
  await card('Активна оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"] select').selectOption('once_per_profile')
  await panel.locator('[data-asp-editor="offer-frequency"] [data-asp-action="cancel-frequency"]').click()
  t.assertEqual(await panel.locator('[data-asp-editor="offer-frequency"]').count(), 0, 'Отказ затваря редактора')
  await card('Активна оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"]').waitFor()
  await page.keyboard.press('Escape')
  t.assertEqual(await panel.locator('[data-asp-editor="offer-frequency"]').count(), 0, 'Escape затваря редактора')
  t.assertEqual(await panel.count(), 1, 'панелът остава отворен')
  t.assertEqual(frequencyRequests.length, requestsBefore, 'без заявка при отказ/Escape')
  t.assertEqual(offerRow(ids.active).frequency, 'every_session', 'активната е непроменена (hourly кодирано)')
})

await t.check('[P4] журналът показва „Променена честота“ със стара → нова стойност', async () => {
  await panel.locator('[data-asp-tab="events"]').click()
  await waitUntil('журнал', async () => (await panel.locator('[data-asp-event]').count()) > 0)
  const text = await panel.locator('[data-asp-body]').innerText()
  t.assert(text.includes('Променена честота'), 'има събитие „Променена честота“')
  t.assert(text.includes('При всяка сесия → На всеки час'), `стара → нова: ${text.slice(0, 400)}`)
  t.assert(text.includes('Веднъж дневно (по София) → При всяка сесия'), 'паузираната: Веднъж дневно → При всяка сесия')
  await panel.locator('[data-asp-tab="offers"]').click()
})

await t.check('[P5] остаряло състояние: офертата е прекратена, докато редакторът е отворен → ясна грешка, без срив', async () => {
  await card('Активна оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"] select').selectOption('daily')
  t.assertEqual((await adminApi('POST', `/offers/${ids.active}/stop`, {})).status, 200, 'междувременно е прекратена')
  await panel.locator('[data-asp-editor="offer-frequency"] [data-asp-action="save-frequency"]').click()
  await waitUntil('грешка', async () => (await notice()).length > 0)
  t.assert(/заключ|прекратена|приключила|променят/i.test(await notice()), `грешка: ${await notice()}`)
  t.assertEqual(offerRow(ids.active).frequency, 'every_session', 'честотата не е сменена')
  t.assertEqual(offerRow(ids.active).repeat_minutes, 60, 'остава часова (както преди опита)')
  t.assertEqual(await panel.count(), 1, 'панелът работи')
})

await t.check('[P7] 5-а честота „При всяка сесия и на всеки час“: при създаване на нова оферта и при редактиране на чернова; надпис на картата; смяна от публикувана', async () => {
  await panel.locator('[data-asp-action="new"][data-asp-kind="offer"]').click()
  const editor = panel.locator('[data-asp-editor="offer"]')
  await editor.waitFor()
  t.assertEqual(await editor.locator('[data-asp-f="frequency"] option').allTextContents(), ['Веднъж за профил', 'Веднъж дневно (по София)', 'При всяка сесия', 'На всеки час', 'При всяка сесия и на всеки час'], 'формата за създаване: петте честоти')
  await editor.locator('[data-asp-f="name"]').fill('Комбинирана нова')
  await editor.locator('[data-asp-f="coinsAmount"]').fill('1000000')
  await editor.locator('[data-asp-f="priceEuro"]').fill('5.99')
  await editor.locator('[data-asp-f="frequency"]').selectOption('session_hourly')
  await editor.locator('[data-asp-action="save-editor"]').click()
  await waitUntil('чернова запазена', async () => (await card('Комбинирана нова').count()) === 1)
  const created = db.prepare("SELECT offer_id, frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE name = 'Комбинирана нова'").get() as { offer_id: string; frequency: string; repeat_minutes: number | null; repeat_on_session: number | null }
  t.assertEqual([created.frequency, created.repeat_minutes, created.repeat_on_session], ['every_session', 60, 1], 'в базата: every_session + 60 + 1')
  t.assert((await card('Комбинирана нова').innerText()).includes('При всяка сесия и на всеки час'), 'картата показва новия надпис')
  // редактиране на чернова: избраната опция се пази; смяна → изчиства флага
  await panel.locator('[data-asp-action="cancel-editor"]').first().click()
  await card('Комбинирана нова').locator('[data-asp-action="edit"]').click()
  await panel.locator('[data-asp-editor="offer"]').waitFor()
  t.assertEqual(await panel.locator('[data-asp-editor="offer"] [data-asp-f="frequency"]').inputValue(), 'session_hourly', 'редакторът на чернова чете session_hourly')
  await panel.locator('[data-asp-editor="offer"] [data-asp-f="frequency"]').selectOption('hourly')
  await panel.locator('[data-asp-editor="offer"] [data-asp-action="save-editor"]').click()
  await waitUntil('запазена като часова', async () => (await card('Комбинирана нова').innerText()).includes('На всеки час') && !(await card('Комбинирана нова').innerText()).includes('сесия и на всеки'))
  t.assertEqual(db.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(created.offer_id), { frequency: 'every_session', repeat_minutes: 60, repeat_on_session: null }, 'флагът е изчистен')
  // публикувана оферта → session_hourly през бутона „Редактирай“ (само честота)
  const before = fixed(ids.paused)
  await panel.locator('[data-asp-action="cancel-editor"]').first().click().catch(() => undefined)
  await card('Паузирана оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"] select').selectOption('session_hourly')
  await panel.locator('[data-asp-editor="offer-frequency"] [data-asp-action="save-frequency"]').click()
  await waitUntil('затворен', async () => (await panel.locator('[data-asp-editor="offer-frequency"]').count()) === 0)
  t.assertEqual(db.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(ids.paused), { frequency: 'every_session', repeat_minutes: 60, repeat_on_session: 1 }, 'паузирана → session_hourly')
  t.assertEqual(fixed(ids.paused), before, 'паузата и данните са непроменени')
  t.assert((await card('Паузирана оферта').innerText()).includes('При всяка сесия и на всеки час'), 'картата: новият надпис')
  const events = (await adminApi('GET', '/events?subjectType=banner_offer&subjectId=' + ids.paused + '&limit=20')).body.events as Array<{ eventType: string; payload: { from: string; to: string } }>
  t.assert(events.some((e) => e.eventType === 'frequency_changed' && e.payload.to === 'session_hourly'), 'журналът пази новата стойност')
})

await t.check('[P6] мобилен изглед: без хоризонтален скрол при отворен редактор; няма JS грешки', async () => {
  await page.setViewportSize({ width: 390, height: 800 })
  await openPanel()
  await card('Паузирана оферта').locator('[data-asp-action="edit_frequency"]').click()
  await panel.locator('[data-asp-editor="offer-frequency"]').waitFor()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1 || (document.getElementById('admin-shop-promotions-panel')?.scrollWidth ?? 0) > window.innerWidth + 1)
  t.assertEqual(overflow, false, 'няма хоризонтален скрол')
  t.assertEqual(problems, [], `няма JS грешки: ${problems.join(' | ')}`)
})

await browser.close()
await server.stop()
db.close()
await root.cleanup()
t.finish()

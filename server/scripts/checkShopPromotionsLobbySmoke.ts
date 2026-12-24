/**
 * checkShopPromotionsLobbySmoke.ts
 *
 * „Празнични оферти“, Етап 3 — целеви smoke през РЕАЛНОТО лоби: истинският
 * клиент (Vite dev сървър, src/main.ts) в Chromium, свързан с истинския
 * сървър (src/index.ts, изолирана временна база, порт 3001 — там го търси
 * клиентът на localhost). Без външна мрежа, без реални плащания.
 *
 *   1. Админ → меню „Админ“ → „Празнични оферти“ отваря панела (флаг включен)
 *   2. Играч (не-админ): няма нито бутон за админ менюто, нито връзка към панела; API → 403
 *   3. Изключен флаг (рестарт): банер „Функцията е изключена“, „Нова кампания“ недостъпна
 *
 * Изисква свободни портове 3001 и 5173 и актуален dist (--server-root).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { chromium, type BrowserContext } from 'playwright'
import { httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type RunningServer } from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsLobbySmoke')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const repoRoot = resolve(process.cwd(), '..')

const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl, PORT: String(API_PORT) }
let server: RunningServer = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const player = await registerUser(server.port, root.databaseFile, 'player')
{
  const db = new DatabaseSync(root.databaseFile)
  db.exec('PRAGMA busy_timeout = 5000;')
  db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)
  db.close()
}

// Истинският клиент през Vite dev сървър.
const vite: ChildProcess = spawn(process.execPath, [resolve(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(WEB_PORT), '--strictPort', '--host', 'localhost'], {
  cwd: repoRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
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

async function openLobbyAs(cookie: string): Promise<{ context: BrowserContext; page: import('playwright').Page }> {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const [name, ...rest] = cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), domain: 'localhost', path: '/' }])
  const page = await context.newPage()
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  return { context, page }
}

async function waitFor(label: string, probe: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe()) return
    await sleep(150)
  }
  throw new Error(`Изтече времето: ${label}`)
}

const shotDir = process.env.ASP_SCREENSHOT_DIR

async function openAdminPanel(page: import('playwright').Page): Promise<void> {
  const toggle = page.locator('[data-lobby-nav-admin-toggle="1"]').first()
  await toggle.waitFor({ state: 'visible', timeout: 40_000 })
  try {
    await toggle.click({ timeout: 10_000 })
  } catch (error) {
    if (shotDir !== undefined) await page.screenshot({ path: resolve(shotDir, 'smoke-click-failed.png') })
    const covering = await page.evaluate('(() => { const el = document.querySelector("[data-lobby-nav-admin-toggle]"); const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return top ? top.outerHTML.slice(0, 300) : null })()')
    throw new Error(`${(error as Error).message.split('\n')[0]}; върху бутона: ${String(covering)}`)
  }
  const entry = page.locator('[data-lobby-nav-admin-shop-promotions="1"]').first()
  await entry.waitFor({ state: 'visible', timeout: 5_000 })
  await entry.click()
  await page.locator('#admin-shop-promotions-panel').waitFor({ timeout: 30_000 })
}

await t.check('[1] админ през реалното лоби: Админ → „Празнични оферти“ отваря панела; флагът е включен', async () => {
  const { context, page } = await openLobbyAs(admin.cookie)
  await openAdminPanel(page)
  const panel = page.locator('#admin-shop-promotions-panel')
  t.assertEqual(await panel.locator('h2').textContent(), 'Празнични оферти', 'заглавие')
  await waitFor('зареждане на панела', async () => !(await panel.innerText()).includes('Зареждане…'))
  t.assert((await panel.innerText()).includes('Още няма кампании'), 'празно състояние (данните са от реалния сървър)')
  t.assertEqual(await panel.locator('[data-asp-disabled-banner]').count(), 0, 'без банер „изключена“')
  t.assert(await panel.locator('[data-asp-action="new"]').isEnabled(), '„Нова кампания“ е активна')
  // Панелът е над лобито и се затваря с Escape; лобито остава непокътнато.
  if (shotDir !== undefined) await page.screenshot({ path: resolve(shotDir, 'smoke-admin-on.png') })
  await page.keyboard.press('Escape')
  t.assertEqual(await page.locator('#admin-shop-promotions-panel').count(), 0, 'Escape затваря панела')
  t.assert(await page.locator('[data-lobby-nav-admin-toggle="1"]').first().isVisible(), 'лобито остава достъпно')
  await context.close()
})

await t.check('[2] права: играч (не-админ) няма админ меню и връзка към панела; API връща 403', async () => {
  const { context, page } = await openLobbyAs(player.cookie)
  // Изчакваме лобито да се изрисува (лента за навигация), после твърдим липса.
  await waitFor('лоби на играча', async () => (await page.locator('[data-lobby-nav-shop]').count()) > 0)
  t.assertEqual(await page.locator('[data-lobby-nav-admin-toggle="1"]').count(), 0, 'без админ бутон')
  t.assertEqual(await page.locator('[data-lobby-nav-admin-shop-promotions="1"]').count(), 0, 'без връзка „Празнични оферти“ в DOM')
  const api = await httpJson(API_PORT, 'GET', '/api/admin/shop-promotions', { cookie: player.cookie })
  t.assertEqual(api.status, 403, 'сървърът отказва на играч')
  const anonymous = await httpJson(API_PORT, 'GET', '/api/admin/shop-promotions')
  t.assertEqual(anonymous.status, 401, 'сървърът отказва без сесия')
  await context.close()
})

await t.check('[3] изключен флаг (рестарт на сървъра): банер, „Нова кампания“ недостъпна, панелът се отваря през лобито', async () => {
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '' })
  const { context, page } = await openLobbyAs(admin.cookie)
  await openAdminPanel(page)
  const panel = page.locator('#admin-shop-promotions-panel')
  await panel.locator('[data-asp-disabled-banner]').waitFor({ timeout: 15_000 })
  t.assert((await panel.locator('[data-asp-disabled-banner]').innerText()).includes('Функцията е изключена'), 'текст на банера')
  t.assert(!(await panel.locator('[data-asp-action="new"]').isEnabled()), '„Нова кампания“ е недостъпна')
  t.assertEqual((await httpJson(API_PORT, 'GET', '/api/admin/shop-promotions', { cookie: admin.cookie })).body.enabled, false, 'сървърът: флагът е изключен')
  t.assertEqual((await httpJson(API_PORT, 'POST', '/api/admin/shop-promotions/discounts', { cookie: admin.cookie, body: { name: 'X', rules: { globalPercent: 10 } } })).status, 403, 'създаване → 403')
  if (shotDir !== undefined) await page.screenshot({ path: resolve(shotDir, 'smoke-admin-off.png') })
  await context.close()
})

await t.check('[4] няма необработени JS грешки в страницата', () => {
  t.assertEqual(problems, [], 'pageerror')
})

await browser.close()
vite.kill()
await server.stop()
await mock.close()
await root.cleanup()
t.finish()

/**
 * checkAdminSettingsFormDraft — целева браузърна проверка за формата „Админ → Настройки“ (РЕАЛЕН Chrome през Playwright → реалният Vite клиент → РЕАЛЕН сървър върху ИЗОЛИРАНА база във
 * временна папка; нищо от production не се докосва).
 *
 * Проблемът: след отваряне на админ екрана лобито зарежда още седем секции (пакети, мисии, поддръжка, маси, Белот визуално, Свара, награди) и ВСЯКО приключило зареждане прерисува лобито.
 * Формата на настройките се чертае наново от последно записаните стойности и няма чернова — затова необработена промяна („Не“ на платените мачове в Домино, цел в точки, ...) тихо се връщаше
 * към старата стойност преди „Запази“ (наблюдавано 27.12.2026 при 2 от 3 пускания на `check:domino-admin-ui-stage10`).
 *
 *   [D1] необработена промяна (избор + число) ОЦЕЛЯВА при прерисуване (доказано, че формата е била прерисувана), нищо не се изпраща към сървъра, преглед „Минути и секунди“ е в съответствие
 *   [D2] „Запази“ изпраща избраното; след успех всяко поле показва ДЕЙСТВИТЕЛНО записаното (сравнено със сървъра), а не черновата
 *   [D3] авариен път: „Не“ на платените мачове оцелява при прерисуване и се записва с една заявка, без диалог
 *   [D4] неуспешен запис не се представя като записан: след грешка полето показва действително записаното (платените мачове остават отворени), със съобщение за грешката
 *   [E]  няма JavaScript грешки в страницата
 *
 * Пускане: npm run check:admin-settings-form-draft (от папка server; ~2 мин; портове 3001 и 5173 трябва да са свободни — спри обичайния dev сървър и Vite; изисква Google Chrome).
 * Влизането тук НЕ пипа бисквитките на твоя dev сървър (отделен контекст на браузъра, адрес 127.0.0.1).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, rmdir, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Browser, type Dialog, type Page } from 'playwright'

let passed = 0
let failed = 0
let diagPage: Page | null = null // при провал се печата състоянието на страницата (какво реално се вижда)
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) {
    failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error)
    if (diagPage !== null) {
      const page = diagPage
      await page.screenshot({ path: join(tmpdir(), 'admin-settings-draft-shots', `fail-${failed}.png`) }).catch(() => {})
      console.error(`    DIAG url=${page.url()} adminNav=${await page.locator('[data-lobby-nav-admin]').count().catch(() => -1)} form=${await page.locator('[data-lobby-admin-settings-form]').count().catch(() => -1)} dominoSection=${await page.locator('[data-lobby-admin-domino-settings]').count().catch(() => -1)} loading=${await page.getByText('Зареждане на настройки').count().catch(() => -1)} body=${JSON.stringify((await page.locator('body').innerText().catch(() => '')).slice(0, 400))}`)
    }
  }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nAdmin settings form — an unsaved change survives background re-renders; after Save the form shows what was really saved\n')

const API_PORT = 3001
const CLIENT_PORT = 5173
const API = `http://127.0.0.1:${API_PORT}`
const APP = `http://127.0.0.1:${CLIENT_PORT}`
const PASSWORD = 'DominoAdmin1!'
const LATE_LOAD_DELAY_MS = 2000 // колко се бави всяко „допълнително“ зареждане на админ екрана — гарантира прерисуване СЛЕД като формата вече е редактирана
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(serverRoot, '..')

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((done) => { const probe = createServer(); probe.once('error', () => done(false)); probe.listen(port, '0.0.0.0', () => probe.close(() => done(true))) })
}
if (!(await isPortFree(API_PORT))) throw new Error(`port ${API_PORT} is busy — stop the usual dev server (the client talks to port ${API_PORT})`)
if (!(await isPortFree(CLIENT_PORT))) throw new Error(`port ${CLIENT_PORT} is busy — stop the usual Vite (npm run dev)`)

const root = await mkdtemp(join(tmpdir(), 'pika-admin-settings-draft-'))
const serverDir = join(root, 'server')
await mkdir(serverDir, { recursive: true })
for (const folder of ['src', 'dist', 'database/migrations']) await cp(join(serverRoot, folder), join(serverDir, folder), { recursive: true, preserveTimestamps: true })
await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
await mkdir(join(serverDir, 'database/data'), { recursive: true })
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
const junctions = [join(serverDir, 'node_modules'), join(root, 'node_modules')]
await symlink(join(serverRoot, 'node_modules'), junctions[0]!, linkType)
await symlink(join(repoRoot, 'node_modules'), junctions[1]!, linkType)
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
function db<T>(fn: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(dbFile)
  try { database.exec('PRAGMA busy_timeout = 5000'); return fn(database) } finally { database.close() }
}
const one = <T>(sql: string, ...params: Array<string | number>): T | undefined => db((d) => d.prepare(sql).get(...params) as T | undefined)
const storedSetting = (key: string): string | undefined => one<{ setting_value: string }>('SELECT setting_value FROM admin_settings WHERE setting_key = ?', key)?.setting_value

let server = null as ChildProcess | null
let vite = null as ChildProcess | null
let out = ''
let serverExit: number | null | 'running' = 'running'
async function startServer(env: Record<string, string>) {
  serverExit = 'running'
  out = ''
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(API_PORT), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'admin-settings-draft-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
  })
  server.stdout!.on('data', (c) => { out += c.toString() })
  server.stderr!.on('data', (c) => { out += c.toString() })
  server.once('exit', (code) => { serverExit = code })
  for (let attempt = 0; attempt < 1500; attempt++) {
    if (serverExit !== 'running') throw new Error(`server exited: ${out.slice(-3000)}`)
    try { const h = await fetch(`${API}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerPool?.state === 'ready' || h.gameWorkerLifecycle?.state === 'ready')) return } catch { /* още не слуша */ }
    await sleep(100)
  }
  throw new Error(`startup timeout: ${out.slice(-3000)}`)
}
async function killServer() {
  if (!server || serverExit !== 'running') return
  const c = server; const exited = new Promise<void>((done) => c.once('exit', () => done()))
  c.kill('SIGKILL'); await exited
}
async function startVite() {
  vite = spawn(process.execPath, [join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(CLIENT_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
  let viteOut = ''
  vite.stdout!.on('data', (c) => { viteOut += c.toString() })
  vite.stderr!.on('data', (c) => { viteOut += c.toString() })
  for (let attempt = 0; attempt < 600; attempt++) {
    try { if ((await fetch(`${APP}/`)).ok) return } catch { await sleep(100) }
  }
  throw new Error(`vite did not start: ${viteOut.slice(-2000)}`)
}

type User = { cookie: string; profileId: string; email: string }
async function registerAdmin(): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `admdraft-${randomUUID()}@example.test`
  const res = await fetch(`${API}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `AD${randomUUID().slice(0, 8)}`, password: PASSWORD, gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run('admin', email))
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email }
}
async function api(method: 'GET' | 'PATCH', cookie: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${API}/api/admin/settings`, { method, headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, body: await res.json() }
}

// ── Браузър ──
const pageErrors: string[] = []
let failNextPatch = false
const dialogs: string[] = []
const patches: Array<{ status: number; body: string }> = []
async function openAdminPage(browser: Browser, user: User): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.addInitScript('window.__name = function (fn) { return fn }') // esbuild (tsx) вкарва __name в сериализираните функции на page.evaluate
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('dialog', (dialog: Dialog) => { dialogs.push(dialog.message()); void dialog.dismiss() })
  page.on('response', (response) => { const request = response.request(); if (request.method() === 'PATCH' && response.url().includes('/api/admin/settings')) patches.push({ status: response.status(), body: request.postData() ?? '' }) })
  // Всичко извън самите настройки идва със закъснение — така допълнителните зареждания (които прерисуват лобито) пристигат СЛЕД като формата е редактирана.
  await page.route('**/api/admin/**', async (route) => {
    const request = route.request()
    try {
      if (request.url().includes('/api/admin/settings')) {
        if (request.method() === 'PATCH' && failNextPatch) { failNextPatch = false; await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, message: 'Тестова грешка при запис.' }) }); return }
        await route.continue(); return
      }
      await sleep(LATE_LOAD_DELAY_MS)
      await route.continue()
    } catch { /* страницата е напусната */ }
  })
  await page.goto(`${APP}/games`, { waitUntil: 'domcontentloaded', timeout: 120_000 }) // студен Vite: първата заявка може да е бавна
  const status = await page.evaluate(async ({ api: base, email, password }) => (await fetch(`${base}/api/auth/login`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, { api: API, email: user.email, password: PASSWORD })
  assert.equal(status, 200, 'login')
  return page
}
async function dismissOverlays(page: Page) {
  for (let i = 0; i < 3; i++) {
    const accept = page.getByRole('button', { name: 'Приеми всички' })
    if (await accept.count()) { await accept.first().click().catch(() => {}); await page.waitForTimeout(300) }
    const notNow = page.locator('[data-voice-prompt] [data-voice-action="not-now"]').first()
    if (await notNow.count()) { await notNow.click({ force: true }).catch(() => {}); await page.waitForTimeout(250) }
  }
}
// Отваря админ настройките и веднага започва да брои прерисуванията на формата (подменен възел във формата = пълен ребилд на лобито).
async function openAdminSettings(page: Page) {
  await page.goto('about:blank') // пресен документ: иначе повторно отваряне на същия адрес може да хване админ секцията на стария документ
  await page.goto(`${APP}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  const toggle = page.locator('[data-lobby-nav-admin-toggle]')
  await toggle.waitFor({ timeout: 60_000 })
  await dismissOverlays(page)
  await toggle.evaluate((el: HTMLElement) => el.click())
  await page.locator('[data-lobby-nav-admin]').evaluate((el: HTMLElement) => el.click())
  try {
    await page.waitForSelector('[data-lobby-admin-domino-settings]', { timeout: 45_000 })
  } catch (error) {
    await page.screenshot({ path: join(shotsDir, 'open-admin-failed.png') }).catch(() => {})
    console.log(`    DIAG url=${page.url()} adminNav=${await page.locator('[data-lobby-nav-admin]').count()} form=${await page.locator('[data-lobby-admin-settings-form]').count()} loading=${await page.getByText('Зареждане на настройки').count()} body=${JSON.stringify((await page.locator('body').innerText().catch(() => '')).slice(0, 300))}`)
    throw error
  }
  await page.evaluate(`(function () {
    window.__formRef = document.querySelector('[data-lobby-admin-settings-form]')
    window.__formReplacements = 0
    new MutationObserver(function () { var now = document.querySelector('[data-lobby-admin-settings-form]'); if (now !== window.__formRef) { window.__formRef = now; window.__formReplacements++ } }).observe(document.body, { childList: true, subtree: true })
  })()`)
}
const formReplacements = (page: Page): Promise<number> => page.evaluate('window.__formReplacements') as Promise<number>
async function until<T>(label: string, fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = await fn(); if (v) return v as T; await sleep(100) }
  throw new Error(`timeout: ${label}`)
}
const field = (page: Page, name: string) => page.locator(`[data-lobby-admin-settings-form] [name="${name}"]`)
const preview = async (page: Page) => (await page.locator('[data-lobby-admin-random-table-wait-preview]').innerText()).trim()
const submit = (page: Page) => page.locator('[data-lobby-admin-settings-form] button[type="submit"]').first().click()
// Какво РЕАЛНО показват всички полета на формата в момента.
const shownValues = (page: Page) => page.evaluate(`(function () { var out = {}; var form = document.querySelector('[data-lobby-admin-settings-form]'); for (var i = 0; i < form.elements.length; i++) { var el = form.elements[i]; if (el.name) out[el.name] = el.value } return out })()`) as Promise<Record<string, string>>

const shotsDir = join(tmpdir(), 'admin-settings-draft-shots')
await mkdir(shotsDir, { recursive: true })

let browser: Browser | null = null
try {
  await startServer({ DOMINO_TEST_ENABLED: '1' })
  await startVite()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const admin = await registerAdmin()
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] })
  let page = await openAdminPage(browser, admin)
  diagPage = page
  // Пресен контекст на браузъра за всяка сцена — като при първото отваряне (повторното зареждане в същия контекст оставя лобито на екран „Маси“ и е друг въпрос).
  const freshPage = async () => { await page.context().close(); page = await openAdminPage(browser!, admin); diagPage = page }

  // Общо състояние между D1 и D2 (D2 продължава със същата чернова).
  let editedPreview = ''
  await check('[D1] необработена промяна (избор + числа) ОЦЕЛЯВА при прерисуване на лобито; нищо не се изпраща към сървъра', async () => {
    await openAdminSettings(page)
    assert.equal(await field(page, 'dominoNewMatchesEnabled').inputValue(), '1')
    assert.equal(await field(page, 'dominoTargetScore2Players').inputValue(), '50')
    const defaultPreview = await preview(page)
    await field(page, 'dominoNewMatchesEnabled').selectOption('0')
    await field(page, 'dominoTargetScore2Players').fill('77')
    await field(page, 'belotRandomTableWaitSeconds').fill('95')
    editedPreview = await preview(page)
    assert.notEqual(editedPreview, defaultPreview, 'the live „минути и секунди“ preview followed the typed value')
    assert.equal(await formReplacements(page), 0, 'the edit was made before the late loads re-rendered the lobby')
    // Прерисуването идва от допълнителните зареждания на екрана (всяко приключило зареждане вика render на лобито).
    await until('the lobby re-rendered the form (a late load finished)', async () => (await formReplacements(page)) >= 1, 15_000)
    await sleep(LATE_LOAD_DELAY_MS) // и останалите зареждания са приключили
    console.log(`    the form node was rebuilt ${await formReplacements(page)} time(s) while the edit was pending`)
    await page.screenshot({ path: join(shotsDir, 'd1-pending-edit-after-rerender.png') })
    assert.equal(await field(page, 'dominoNewMatchesEnabled').inputValue(), '0', 'the selected value was kept')
    assert.equal(await field(page, 'dominoTargetScore2Players').inputValue(), '77', 'the typed number was kept')
    assert.equal(await field(page, 'belotRandomTableWaitSeconds').inputValue(), '95', 'the second typed number was kept')
    assert.equal(await preview(page), editedPreview, 'the live preview still matches the typed value')
    assert.equal(patches.length, 0, 'nothing was sent to the server')
    assert.notEqual(storedSetting('domino_new_matches_enabled'), '0', 'the draft is not stored (new matches)')
    assert.notEqual(storedSetting('domino_target_score_2_players'), '77', 'the draft is not stored (target score)')
  })

  await check('[D2] „Запази“ изпраща избраното; след успех всяко поле показва ДЕЙСТВИТЕЛНО записаното (сравнено със сървъра)', async () => {
    await submit(page)
    await page.getByText('Настройките са запазени.').waitFor({ timeout: 20_000 })
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.status, 200)
    assert.match(patches[0]!.body, /"dominoNewMatchesEnabled":false/)
    assert.match(patches[0]!.body, /"dominoTargetScore2Players":77/)
    assert.match(patches[0]!.body, /"belotRandomTableWaitSeconds":95/)
    assert.equal(dialogs.length, 0, 'no confirmation for this change')
    const server = (await api('GET', admin.cookie)).body.settings as Record<string, unknown>
    assert.equal(server.dominoNewMatchesEnabled, false)
    assert.equal(server.dominoTargetScore2Players, 77)
    const shown = await shownValues(page)
    const mismatches: string[] = []
    for (const [name, value] of Object.entries(shown)) {
      if (name === 'vipCommunicationRestoreAt') continue // формат на дата за показване
      const actual = server[name]
      const expected = typeof actual === 'boolean' ? (actual ? '1' : '0') : String(actual)
      if (value !== expected) mismatches.push(`${name}: shown "${value}" ≠ saved "${expected}"`)
    }
    assert.deepEqual(mismatches, [], 'every field shows exactly what the server stored')
    assert.equal(await preview(page), editedPreview)
    await page.screenshot({ path: join(shotsDir, 'd2-after-save.png') })
  })

  await check('[D3] авариен път: „Не“ на платените мачове оцелява при прерисуване и се записва с една заявка, без диалог', async () => {
    assert.equal((await api('PATCH', admin.cookie, { dominoPaidMatchesEnabled: true })).status, 200)
    assert.equal(storedSetting('domino_paid_matches_enabled'), '1')
    patches.length = 0
    dialogs.length = 0
    await freshPage()
    await openAdminSettings(page)
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '1')
    await field(page, 'dominoPaidMatchesEnabled').selectOption('0')
    assert.equal(await formReplacements(page), 0)
    await until('the lobby re-rendered the form', async () => (await formReplacements(page)) >= 1, 15_000)
    await sleep(LATE_LOAD_DELAY_MS)
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '0', 'the emergency selection was NOT lost')
    assert.equal(storedSetting('domino_paid_matches_enabled'), '1', 'still open before Save')
    await submit(page)
    await until('paid matches are closed', () => storedSetting('domino_paid_matches_enabled') === '0', 15_000)
    await page.getByText('Настройките са запазени.').waitFor({ timeout: 20_000 })
    assert.equal(patches.length, 1, 'exactly one request')
    assert.match(patches[0]!.body, /"dominoPaidMatchesEnabled":false/)
    assert.equal(dialogs.length, 0, 'closing needs no confirmation')
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '0', 'the form shows the saved value')
    assert.match(out, /\[domino-admin\] admin profile=\S+ set paid matches OFF/)
  })

  await check('[D4] неуспешен запис не се представя като записан: след грешка полето показва действително записаното (платените мачове остават отворени)', async () => {
    assert.equal((await api('PATCH', admin.cookie, { dominoPaidMatchesEnabled: true })).status, 200)
    patches.length = 0
    dialogs.length = 0
    await freshPage()
    await openAdminSettings(page)
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '1')
    await field(page, 'dominoPaidMatchesEnabled').selectOption('0')
    await until('the lobby re-rendered the form', async () => (await formReplacements(page)) >= 1, 15_000)
    await sleep(LATE_LOAD_DELAY_MS)
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '0', 'the pending selection survived')
    failNextPatch = true
    await submit(page)
    await page.getByText('Тестова грешка при запис.').waitFor({ timeout: 20_000 })
    assert.equal(storedSetting('domino_paid_matches_enabled'), '1', 'the server still has paid matches OPEN')
    assert.equal(await field(page, 'dominoPaidMatchesEnabled').inputValue(), '1', 'after the failed save the form shows what is really saved — it does not pretend the gate is closed')
    assert.equal(await page.getByText('Настройките са запазени.').count(), 0, 'no success message')
    await page.screenshot({ path: join(shotsDir, 'd4-failed-save.png') })
  })

  await check('[E] няма JavaScript грешки в страницата', () => { assert.deepEqual(pageErrors, []) })
  console.log(`  screenshots: ${shotsDir}`)
} finally {
  await browser?.close().catch(() => {})
  await killServer()
  if (vite) { try { vite.kill('SIGKILL') } catch { /* вече спрян */ } }
  await sleep(500)
  for (const junction of junctions) await rmdir(junction).catch(() => {})
  for (let attempt = 0; attempt < 8; attempt++) { try { await rm(root, { recursive: true, force: true }); break } catch { await sleep(300) } }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

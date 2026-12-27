/**
 * checkTableAdminUiStage10 — Етап 10 (предпусково): включването и изключването на ПЛАТЕНИТЕ мачове на Домино през РЕАЛНИЯ админ интерфейс (РЕАЛЕН Chrome през Playwright → реалният Vite клиент → РЕАЛЕН сървър
 * върху ИЗОЛИРАНА база във временна папка) и ОГРАНИЧЕНИЯТ тестов достъп. За разлика от визуалния тест (`visual:domino-lobby`), преградата в кода НЕ е пипана: платените мачове се отварят само от
 * настройката, както в production. Нищо от production не се докосва (база, .env, порт 3001/5173 са само локални).
 *
 *   [U1] профил БЕЗ служебна роля: картата „Домино“ липсва, /api/games/domino/access → 403, директният адрес не показва лоби
 *   [U2] служебна роля при ЗАТВОРЕНИ платени мачове: лобито се отваря, но създаването на платена маса се отказва със съобщение и нищо не се удържа
 *   [U3] админ → Настройки → Домино: по подразбиране „Не“ (платени и публичен достъп); „Да“ иска потвърждение (отказът не записва нищо, потвърждението — записва); важи веднага; публичният достъп остава „Не“; трайно
 *   [U4] при ОТВОРЕНИ платени мачове достъпът остава ограничен (профил без роля още няма карта); служебна роля създава платена маса през интерфейса; втората роля сяда → реален старт, РЕАЛНИ удръжки
 *   [U5] админ → „Не“ (БЕЗ диалог): нови платени маси се отказват с ясно съобщение; започналият мач продължава (и в двата браузъра), нищо не се удържа допълнително
 *   [U6] без флага `DOMINO_TEST_ENABLED` (рестарт): Домино е недостъпно за ВСИЧКИ — и за админа — картата липсва, достъпът → 404
 *
 * Пускане: npm run check:domino-admin-ui-stage10 (от папка server; ~4–6 мин; портове 3001 и 5173 трябва да са свободни — спри обичайния dev сървър и Vite; изисква Google Chrome).
 * Влизането тук НЕ пипа бисквитките на твоя dev сървър (отделни контексти на браузъра, адрес 127.0.0.1).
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
import { chromium, type Browser, type BrowserContext, type Dialog, type Page } from 'playwright'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
console.log('\nDomino Stage 10 pre-launch — the REAL admin interface (browser) for paid matches and limited test access\n')

const API_PORT = 3001
const CLIENT_PORT = 5173
const API = `http://127.0.0.1:${API_PORT}`
const APP = `http://127.0.0.1:${CLIENT_PORT}`
const PASSWORD = 'DominoAdmin1!'
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(serverRoot, '..')

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((done) => { const probe = createServer(); probe.once('error', () => done(false)); probe.listen(port, '0.0.0.0', () => probe.close(() => done(true))) })
}
if (!(await isPortFree(API_PORT))) throw new Error(`port ${API_PORT} is busy — stop the usual dev server (the client talks to port ${API_PORT})`)
if (!(await isPortFree(CLIENT_PORT))) throw new Error(`port ${CLIENT_PORT} is busy — stop the usual Vite (npm run dev)`)

const root = await mkdtemp(join(tmpdir(), 'pika-domino-admin-ui-'))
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

let server = null as ChildProcess | null
let vite = null as ChildProcess | null
let out = ''
let serverExit: number | null | 'running' = 'running'
async function startServer(env: Record<string, string>) {
  serverExit = 'running'
  out = ''
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(API_PORT), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'domino-admin-ui-secret-2026-1234567890abcdef', BELOT_GAME_WORKER_COUNT: '1', ...env },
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

type User = { cookie: string; profileId: string; email: string; role: string }
async function register(role: string): Promise<User> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `domui-${randomUUID()}@example.test`
  const res = await fetch(`${API}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, displayName: `UI${randomUUID().slice(0, 8)}`, password: PASSWORD, gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  assert.equal(res.status, 200, JSON.stringify(body))
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role = ? WHERE email = ?').run(role, email))
  db((d) => { d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(body.session.profile.profileId, 200_000) })
  return { cookie: res.headers.getSetCookie()[0]!.split(';')[0]!, profileId: body.session.profile.profileId, email, role }
}
async function http(method: string, pathname: string, cookie: string | null): Promise<{ status: number; body: any }> {
  const res = await fetch(`${API}${pathname}`, { method, headers: { ...(cookie === null ? {} : { Cookie: cookie }) } })
  const text = await res.text()
  let parsed: any = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = text }
  return { status: res.status, body: parsed }
}
const balanceOf = (profileId: string): number => Number(one<{ b: number }>('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b ?? -1)

// ── Браузър ──
const shotsDir = join(tmpdir(), 'domino-stage10-ui-shots')
await mkdir(shotsDir, { recursive: true })
const pageErrors = new Map<string, string[]>()
type Session = { user: User; context: BrowserContext; page: Page; dialogs: string[]; dialogPolicy: { accept: boolean }; patches: Array<{ status: number; body: string }>; wsFrames: Array<{ t: number; type: string }> }
async function openAs(browser: Browser, user: User, label: string): Promise<Session> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.addInitScript('window.__fetchLog = []; (function () { var of = window.fetch; window.fetch = function () { var a = arguments; var u = String((a[0] && a[0].url) || a[0]); return of.apply(this, a).then(function (r) { window.__fetchLog.push({ t: Date.now(), url: u }); return r }) } })()')
  await context.addInitScript('window.__name = function (fn) { return fn }') // esbuild (tsx) вкарва __name в сериализираните функции на page.evaluate
  const page = await context.newPage()
  const errors: string[] = []
  pageErrors.set(label, errors)
  page.on('pageerror', (error) => errors.push(error.message))
  const session: Session = { user, context, page, dialogs: [], dialogPolicy: { accept: false }, patches: [], wsFrames: [] }
  // Какво РЕАЛНО излиза от интерфейса към сървъра (доказателство, че отказаното потвърждение не изпраща нищо).
  page.on('response', (response) => { const request = response.request(); if (request.method() === 'PATCH' && response.url().includes('/api/admin/settings')) session.patches.push({ status: response.status(), body: request.postData() ?? '' }) })
  page.on('websocket', (socket) => socket.on('framereceived', (event) => { try { const parsed = JSON.parse(String(event.payload)) as { type?: string }; session.wsFrames.push({ t: Date.now(), type: String(parsed.type) }) } catch { /* не е JSON */ } }))
  page.on('dialog', (dialog: Dialog) => { session.dialogs.push(dialog.message()); void (session.dialogPolicy.accept ? dialog.accept() : dialog.dismiss()) })
  await page.goto(`${APP}/games`, { waitUntil: 'domcontentloaded' })
  const status = await page.evaluate(async ({ api, email, password }) => (await fetch(`${api}/api/auth/login`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, { api: API, email: user.email, password: PASSWORD })
  assert.equal(status, 200, `login ${label}`)
  return session
}
async function dismissOverlays(page: Page) {
  for (let i = 0; i < 3; i++) {
    const accept = page.getByRole('button', { name: 'Приеми всички' })
    if (await accept.count()) { await accept.first().click().catch(() => {}); await page.waitForTimeout(300) }
    const notNow = page.locator('[data-voice-prompt] [data-voice-action="not-now"]').first()
    if (await notNow.count()) { await notNow.click({ force: true }).catch(() => {}); await page.waitForTimeout(250) }
  }
}
async function openGames(page: Page) {
  await page.goto(`${APP}/games`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-more-games-grid]', { timeout: 60_000 })
  await dismissOverlays(page)
}
async function openDominoLobby(page: Page) {
  await openGames(page)
  await page.locator('[data-domino-play-button]').first().click()
  await page.waitForSelector('[data-domino-lobby]', { timeout: 30_000 })
  await page.waitForTimeout(600)
}
async function createTableViaUi(page: Page) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(700)
  await page.evaluate(() => {
    const form = document.querySelector('[data-domino-create-form]')!
    const set = (name: string, want: boolean) => { const el = form.querySelector<HTMLInputElement>(`input[name="${name}"]`); if (el && el.checked !== want) el.click() }
    set('locked', false); set('startMode', false)
    const cap = form.querySelector<HTMLSelectElement>('select[name="capacity"]')!; cap.value = '2'; cap.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.locator('[data-table-create-submit]').click()
}
async function openAdminSettings(page: Page) {
  await page.goto(`${APP}/lobby`, { waitUntil: 'domcontentloaded' })
  const toggle = page.locator('[data-lobby-nav-admin-toggle]')
  await toggle.waitFor({ timeout: 60_000 })
  await dismissOverlays(page)
  await toggle.evaluate((el: HTMLElement) => el.click())
  await page.locator('[data-lobby-nav-admin]').evaluate((el: HTMLElement) => el.click())
  await page.waitForSelector('[data-lobby-admin-domino-settings]', { timeout: 45_000 })
}
async function until<T>(label: string, fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = await fn(); if (v) return v as T; await sleep(100) }
  throw new Error(`timeout: ${label}`)
}

let browser: Browser | null = null
try {
  await startServer({ DOMINO_TEST_ENABLED: '1' })
  await startVite()
  db((d) => d.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run())
  const admin = await register('admin')
  const marketing = await register('marketing')
  const topChat = await register('top_chat_admin')
  const pikaTeam = await register('pika_team')
  const plain = await register('user')
  const overview = () => http('GET', '/api/admin/domino/overview', admin.cookie)
  const paidOpen = async () => (await overview()).body?.settings?.paidMatchesOpen
  await until('domino module ready', async () => (await overview()).body?.module?.state === 'ready', 30_000)

  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] })

  await check('[U1] профил без служебна роля: картата „Домино“ липсва; достъпът → 403; директният адрес не показва лоби', async () => {
    const s = await openAs(browser!, plain, 'plain')
    await openGames(s.page)
    assert.equal(await s.page.locator('[data-domino-play-card]').count(), 0, 'no Domino card')
    const status = await s.page.evaluate(async (api) => (await fetch(`${api}/api/games/domino/access`, { credentials: 'include' })).status, API)
    assert.equal(status, 403)
    await s.page.goto(`${APP}/games/domino`, { waitUntil: 'domcontentloaded' })
    await s.page.waitForTimeout(4000)
    assert.equal(await s.page.locator('[data-domino-lobby]').count(), 0, 'the direct address does not open the lobby')
    await s.context.close()
  })

  const pikaSession = await openAs(browser, pikaTeam, 'pika_team')
  await check('[U2] служебна роля при ЗАТВОРЕНИ платени мачове: лобито се отваря, платената маса се отказва със съобщение, нищо не се удържа', async () => {
    assert.equal(await paidOpen(), false, 'closed by default')
    const before = balanceOf(pikaTeam.profileId)
    await openDominoLobby(pikaSession.page)
    await createTableViaUi(pikaSession.page)
    await pikaSession.page.waitForSelector('[data-table-create-error]', { timeout: 20_000 })
    console.log(`    UI message (closed): ${(await pikaSession.page.locator('[data-table-create-error]').innerText()).trim()}`)
    await pikaSession.page.screenshot({ path: join(shotsDir, 'u2-refused-while-closed.png') })
    assert.equal(await pikaSession.page.locator('[data-domino-waiting]').count(), 0, 'no waiting room was opened')
    assert.equal(balanceOf(pikaTeam.profileId), before, 'nothing was debited')
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_economy_ledger')?.n, 0, 'no money movement at all')
  })

  const adminSession = await openAs(browser, admin, 'admin')
  const submitSettings = async (page: Page) => { await page.locator('[data-lobby-admin-settings-form] button[type="submit"]').first().click() }
  await check('[U3] админ → Настройки → Домино: „Не“ по подразбиране; „Да“ иска потвърждение (отказът не записва); потвърждението записва; важи веднага; публичният достъп остава „Не“; трайно', async () => {
    await openAdminSettings(adminSession.page)
    const paidSelect = adminSession.page.locator('select[name="dominoPaidMatchesEnabled"]')
    assert.equal(await paidSelect.inputValue(), '0', 'paid matches: closed by default')
    assert.equal(await adminSession.page.locator('select[name="dominoPublicAccessEnabled"]').inputValue(), '0', 'public access: off')
    assert.equal(await adminSession.page.locator('select[name="dominoNewMatchesEnabled"]').inputValue(), '1', 'new matches: allowed')
    await adminSession.page.screenshot({ path: join(shotsDir, 'u3-admin-domino-closed.png') })
    // Отказ от потвърждението → нищо не се записва.
    await paidSelect.selectOption('1')
    adminSession.dialogPolicy.accept = false
    await submitSettings(adminSession.page)
    await until('the confirmation dialog appeared', () => adminSession.dialogs.length === 1)
    assert.match(adminSession.dialogs[0]!, /РЕАЛНИ жълтици/, 'the confirmation says that real coins are involved')
    await sleep(1500)
    assert.equal(await paidOpen(), false, 'a declined confirmation writes nothing')
    assert.equal(adminSession.patches.length, 0, 'a declined confirmation sends NO request to the server')
    // Потвърждение → записва, важи веднага.
    adminSession.dialogPolicy.accept = true
    await submitSettings(adminSession.page)
    await until('paid matches are open', async () => (await paidOpen()) === true, 20_000)
    const settings = (await overview()).body.settings
    assert.equal(settings.publicAccessEnabled, false, 'public access stays OFF')
    assert.equal(settings.newMatchesEnabled, true)
    assert.equal(one<{ setting_value: string }>("SELECT setting_value FROM admin_settings WHERE setting_key = 'domino_paid_matches_enabled'")?.setting_value, '1')
    assert.equal(adminSession.dialogs.length, 2, 'exactly one confirmation per attempt')
    assert.equal(adminSession.patches.length, 1, 'exactly one request reached the server (the confirmed one)')
    assert.equal(adminSession.patches[0]!.status, 200)
    assert.match(adminSession.patches[0]!.body, /"dominoPaidMatchesEnabled":true/)
    assert.match(out, /\[domino-admin\] admin profile=\S+ set paid matches ON/)
    assert.ok(!/WARNING paid matches and public access are both ON/.test(out), 'no public-paid warning')
    // Трайност в интерфейса: свежо зареждане на настройките показва „Да“.
    await openAdminSettings(adminSession.page)
    assert.equal(await adminSession.page.locator('select[name="dominoPaidMatchesEnabled"]').inputValue(), '1', 'the setting is shown as ON after a fresh load')
    assert.equal(await adminSession.page.locator('select[name="dominoPublicAccessEnabled"]').inputValue(), '0')
    await adminSession.page.screenshot({ path: join(shotsDir, 'u3-admin-domino-open.png') })
  })

  let matchId = ''
  const marketingSession = await openAs(browser, marketing, 'marketing')
  const topChatSession = await openAs(browser, topChat, 'top_chat_admin')
  await check('[U4] при ОТВОРЕНИ платени мачове достъпът остава ограничен; служебна роля създава платена маса; втората сяда → реален старт и РЕАЛНИ удръжки', async () => {
    const plainSession = await openAs(browser!, plain, 'plain-open')
    await openGames(plainSession.page)
    assert.equal(await plainSession.page.locator('[data-domino-play-card]').count(), 0, 'a profile without a role still has no card while paid matches are open')
    assert.equal(await plainSession.page.evaluate(async (api) => (await fetch(`${api}/api/games/domino/access`, { credentials: 'include' })).status, API), 403)
    await plainSession.context.close()
    await openDominoLobby(marketingSession.page)
    await createTableViaUi(marketingSession.page)
    await marketingSession.page.waitForSelector('[data-domino-waiting]', { timeout: 20_000 })
    const before = { marketing: balanceOf(marketing.profileId), topChat: balanceOf(topChat.profileId) }
    assert.equal(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_economy_ledger')?.n, 0, 'nothing is debited while the table waits')
    await openDominoLobby(topChatSession.page)
    await topChatSession.page.waitForSelector('[data-domino-room-join]', { timeout: 20_000 })
    await topChatSession.page.locator('[data-domino-room-join]').first().click()
    await marketingSession.page.waitForSelector('[data-domino-match]', { timeout: 40_000 })
    await topChatSession.page.waitForSelector('[data-domino-match]', { timeout: 40_000 })
    const terms = await until('financial terms are written', () => one<{ match_id: string; entry_fee: number; paid_entries: number; state: string }>('SELECT match_id, entry_fee, paid_entries, state FROM domino_match_financial_terms'), 20_000)
    matchId = terms.match_id
    assert.deepEqual({ paid_entries: terms.paid_entries, state: terms.state }, { paid_entries: 2, state: 'collected' })
    assert.ok(terms.entry_fee > 0)
    await until('both are debited', () => balanceOf(marketing.profileId) === before.marketing - terms.entry_fee && balanceOf(topChat.profileId) === before.topChat - terms.entry_fee)
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_debit'", matchId)?.n, 2, 'one real debit per participant')
    await marketingSession.page.screenshot({ path: join(shotsDir, 'u4-match-started.png') })
  })

  await check('[U5] админ → „Не“ БЕЗ диалог: нови платени маси се отказват с ясно съобщение; започналият мач продължава и в двата браузъра; нищо не се удържа допълнително', async () => {
    const balances = { marketing: balanceOf(marketing.profileId), topChat: balanceOf(topChat.profileId) }
    await openAdminSettings(adminSession.page)
    assert.equal(await adminSession.page.locator('select[name="dominoPaidMatchesEnabled"]').inputValue(), '1')
    const dialogsBefore = adminSession.dialogs.length
    const patchesBefore = adminSession.patches.length
    adminSession.dialogPolicy.accept = false
    // НАБЛЮДЕНИЕ (не е част от Домино): необработена промяна във формата на настройките се губи, ако лобито се пререндерира преди „Запази“ (формата се чертае наново от последно записаните стойности и няма чернова).
    // Затова изборът се повтаря (до 4 пъти), а всяко връщане се отчита с причината (какво е излязло по WebSocket / fetch в този момент) — вместо да се скрива.
    let reverts = 0
    for (let attempt = 1; attempt <= 4; attempt++) {
      await adminSession.page.evaluate("(function () { window.__formRef = document.querySelector('[data-lobby-admin-settings-form]'); return 1 })()")
      const markedAt = Date.now()
      await adminSession.page.locator('select[name="dominoPaidMatchesEnabled"]').selectOption('0')
      await submitSettings(adminSession.page)
      let closed = false
      try { await until('paid matches are closed', async () => (await paidOpen()) === false, 4000); closed = true } catch { /* връщане — вж. по-долу */ }
      if (closed) break
      reverts++
      const formReplaced = await adminSession.page.evaluate("document.querySelector('[data-lobby-admin-settings-form]') !== window.__formRef")
      const fetches = await adminSession.page.evaluate('window.__fetchLog.map(function (e) { return { t: e.t, url: e.url } })') as Array<{ t: number; url: string }>
      const recentFetches = [...new Set(fetches.filter((entry) => entry.t >= markedAt - 3000).map((entry) => entry.url.replace(API, '')))]
      const recentFrames = [...new Set(adminSession.wsFrames.filter((frame) => frame.t >= markedAt - 3000).map((frame) => frame.type))]
      console.log(`    NOTE attempt ${attempt}: the selection was reverted before Save (select now="${await adminSession.page.locator('select[name="dominoPaidMatchesEnabled"]').inputValue()}", form re-rendered=${formReplaced}, request sent paid=${/"dominoPaidMatchesEnabled":(true|false)/.exec(adminSession.patches.at(-1)?.body ?? '')?.[1]}); fetches in the last 3 s: ${JSON.stringify(recentFetches)}; websocket frames in the last 3 s: ${JSON.stringify(recentFrames)}`)
    }
    if (reverts > 0) console.log(`    NOTE the selection was reverted ${reverts} time(s) before it was saved — an unsaved change in the admin settings form is lost on a lobby re-render (pre-existing, not Domino-specific)`)
    await until('paid matches are closed', async () => (await paidOpen()) === false, 10_000)
    assert.equal(adminSession.patches.slice(patchesBefore).filter((patch) => /"dominoPaidMatchesEnabled":false/.test(patch.body)).length, 1, 'exactly one request closed the gate')
    assert.match(adminSession.patches.at(-1)!.body, /"dominoPaidMatchesEnabled":false/, 'the request that closed the gate carries "false"')
    assert.equal(adminSession.dialogs.length, dialogsBefore, 'closing needs no confirmation (the emergency path)')
    assert.match(out, /\[domino-admin\] admin profile=\S+ set paid matches OFF/)
    assert.equal((await overview()).body.settings.publicAccessEnabled, false)
    await adminSession.page.screenshot({ path: join(shotsDir, 'u5-admin-domino-closed-again.png') })
    // Започналият мач не е прекъснат.
    assert.equal(one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status, 'in-progress')
    assert.equal((await overview()).body.matches.matches.length, 1, 'the active match is still listed')
    assert.equal(await marketingSession.page.locator('[data-domino-match]').count(), 1, 'the first player is still in the match')
    assert.equal(await topChatSession.page.locator('[data-domino-match]').count(), 1, 'the second player is still in the match')
    assert.deepEqual({ marketing: balanceOf(marketing.profileId), topChat: balanceOf(topChat.profileId) }, balances, 'no extra money movement')
    // Нова платена маса от друг профил със служебна роля — отказ със съобщение.
    await openDominoLobby(pikaSession.page)
    await createTableViaUi(pikaSession.page)
    await pikaSession.page.waitForSelector('[data-table-create-error]', { timeout: 20_000 })
    console.log(`    UI message (closed again): ${(await pikaSession.page.locator('[data-table-create-error]').innerText()).trim()}`)
    assert.equal(await pikaSession.page.locator('[data-domino-waiting]').count(), 0)
  })

  await check('[U6] без флага DOMINO_TEST_ENABLED (рестарт): Домино е недостъпно за ВСИЧКИ, и за админа — картата липсва, достъпът → 404', async () => {
    for (const session of [adminSession, marketingSession, topChatSession, pikaSession]) await session.page.goto('about:blank')
    await killServer()
    await startServer({ DOMINO_TEST_ENABLED: '' })
    for (const user of [admin, marketing, pikaTeam, plain]) assert.equal((await http('GET', '/api/games/domino/access', user.cookie)).status, 404, `access refused for ${user.role}`)
    await openGames(adminSession.page)
    assert.equal(await adminSession.page.locator('[data-domino-play-card]').count(), 0, 'not even the administrator sees the card')
    await openGames(pikaSession.page)
    assert.equal(await pikaSession.page.locator('[data-domino-play-card]').count(), 0)
    await adminSession.page.screenshot({ path: join(shotsDir, 'u6-flag-off-games.png') })
  })

  await check('[E] няма JavaScript грешки в страниците', () => {
    const all = Object.fromEntries([...pageErrors.entries()].filter(([, list]) => list.length > 0))
    assert.deepEqual(all, {})
  })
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

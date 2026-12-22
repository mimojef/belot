/**
 * checkShopBannerOffersOldFrontendCompatBrowser.ts
 *
 * „Празнични оферти“ — СЪВМЕСТИМОСТ: СТАР frontend (копие на commit de2ffd86, без „При всяка сесия и на всеки час“ и без „Редактирай“)
 * срещу НОВИЯ backend (изолирана база). Важи за прозореца, в който браузър с кеширан/отворен стар клиент говори с вече разгърнатия сървър.
 * Ключов случай: комбинирана оферта с intervalBlocked=true — старият клиент не познава режима и не чете флага.
 *
 *   O1. комбинирана оферта при тичащ интервал (сървърът праща frequency=session_hourly + intervalBlocked=true): старият клиент я показва
 *       ЕДНОКРАТНО при зареждане (като „при всяка сесия“) — без грешки, без повторение
 *   O2. reconnect: не я показва пак (показаните в страницата не се връщат)
 *   O3. „изминали“ 3 часа (интервалът изтича, сървърът пита по WebSocket): старият клиент не я връща и не прави неограничени заявки
 *   O4. нова комбинирана оферта, активирана по време на сесията при тичащ интервал: старият клиент я показва ЕДНОКРАТНО (по-рано от новото
 *       правило — безобидно влошаване, както „при всяка сесия“); без повторение след reconnect/време
 *   O5. администратор сменя честотата на вече показана оферта (към/от комбинирана) при онлайн стар клиент: без повторно показване и грешки
 *   O6. непроменено за старите режими: „На всеки час“ работи както преди (повторно показване след часа)
 *   O7. стар АДМИН панел срещу нов backend: поведение при комбинирана оферта в списъка (наблюдение + граница на щетите)
 *
 * Изисква свободни портове 3001 и 5173; FRONTEND_ROOT = папка със стария frontend (по подразбиране d:/tmp/old-fe).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium, type Page, type WebSocketRoute } from 'playwright'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, registerUser, sleep, startShopServer, type TestUser,
} from './shopHttpHarness.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOffersOldFrontendCompatBrowser')
const API_PORT = 3001
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const ADMIN_API = '/api/admin/shop-promotions'
const FRONTEND_ROOT = resolve(process.env.FRONTEND_ROOT ?? 'd:/tmp/old-fe')
const MIN = 60_000

const root = await makeIsolatedServerRoot()
const server = await startShopServer(root, { PORT: String(API_PORT), SHOP_PROMOTIONS_ENABLED: '1' })
const admin = await registerUser(server.port, root.databaseFile, 'admin')
const users = {
  o1: await registerUser(server.port, root.databaseFile, 'oc1'),
  o4: await registerUser(server.port, root.databaseFile, 'oc4'),
  o5: await registerUser(server.port, root.databaseFile, 'oc5'),
  o6: await registerUser(server.port, root.databaseFile, 'oc6'),
}
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const adminApi = (method: string, path: string, body?: unknown) => httpJson(API_PORT, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const BANNER_IMAGE = `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7c2d12"/></svg>`)).png().toBuffer()).toString('base64')}`
const createdOffers: string[] = []
async function createOffer(name: string, frequency: string, priority = 10): Promise<string> {
  const created = await adminApi('POST', '/offers', { name, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency })
  if (created.status !== 200) throw new Error(`offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  createdOffers.push(id)
  if ((await adminApi('PUT', `/offers/${id}/image`, { imageDataUrl: BANNER_IMAGE })).status !== 200) throw new Error('image')
  const activated = await adminApi('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
const stopOffer = async (offerId: string) => { await adminApi('POST', `/offers/${offerId}/stop`, {}) }
const historyAt = (profileId: string, offerId: string): string | undefined =>
  (db.prepare('SELECT last_shown_at AS at FROM shop_banner_offer_frequency WHERE profile_id = ? AND offer_id = ?').get(profileId, offerId) as { at: string } | undefined)?.at
function ageHistory(profileId: string, offerId: string, minutes: number): void {
  const at = historyAt(profileId, offerId)
  if (at === undefined) return
  db.prepare('UPDATE shop_banner_offer_frequency SET last_shown_at = ? WHERE profile_id = ? AND offer_id = ?')
    .run(new Date(Date.parse(at) - minutes * MIN).toISOString(), profileId, offerId)
}
const seedHistory = (profileId: string, offerId: string, minutesAgo: number) =>
  db.prepare('INSERT INTO shop_banner_offer_frequency (profile_id, offer_id, last_shown_at) VALUES (?, ?, ?)')
    .run(profileId, offerId, new Date(Date.now() - minutesAgo * MIN).toISOString())

const vite: ChildProcess = spawn(process.execPath, [resolve(FRONTEND_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(WEB_PORT), '--strictPort', '--host', 'localhost'], {
  cwd: FRONTEND_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
})
let viteOutput = ''
vite.stdout?.on('data', (chunk) => { viteOutput += String(chunk) })
vite.stderr?.on('data', (chunk) => { viteOutput += String(chunk) })
{
  const deadline = Date.now() + 90_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    try { ready = (await fetch(`${WEB}/`)).status === 200 } catch { await sleep(300) }
  }
  if (!ready) throw new Error(`Vite не стартира: ${viteOutput.slice(-800)}`)
}
const browser = await chromium.launch({ headless: true })
const problems: string[] = []
const openedSessions: Array<{ close: () => Promise<void> }> = []

type PushOffer = { offerId: string; frequency: string; intervalBlocked?: boolean }
type Session = {
  page: Page
  requests: Array<{ method: string; path: string }>
  pushes: () => Array<{ offers: PushOffer[]; recheckInMs: number | null }>
  setLink: (up: boolean) => void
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
  const pushes: Array<{ offers: PushOffer[]; recheckInMs: number | null }> = []
  let rechecks = 0
  let lastRecheckAt = 0
  let linkUp = true
  const open: Array<{ client: WebSocketRoute; upstream: WebSocketRoute }> = []
  await page.routeWebSocket(/:3001/, (client) => {
    if (!linkUp) { void client.close(); return }
    const upstream = client.connectToServer()
    open.push({ client, upstream })
    upstream.onMessage((message) => {
      try {
        const parsed = JSON.parse(String(message)) as { type?: string; offers?: PushOffer[]; recheckInMs?: number | null }
        if (parsed.type === 'shop_banner_offers') pushes.push({ offers: parsed.offers ?? [], recheckInMs: parsed.recheckInMs ?? null })
      } catch { /* не е JSON */ }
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
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.port === String(API_PORT) && url.pathname.startsWith('/api/')) requests.push({ method: request.method(), path: url.pathname })
  })
  await page.goto(`${WEB}/lobby`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  const session: Session = {
    page, requests, pushes: () => pushes, recheckRequests: () => rechecks, msSinceLastRecheck: () => Date.now() - lastRecheckAt,
    setLink: (up) => { linkUp = up; if (!up) for (const pair of open.splice(0)) { void pair.client.close(); void pair.upstream.close() } },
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
  await s.page.clock.runFor(9000)
  await sleep(700)
  await s.page.locator('[data-banner-offer-close="1"]').first().click()
  await waitFor('банерът е затворен', async () => (await bannerCount(s)) === 0)
}
async function waitRequestGap(s: Session): Promise<void> {
  const wait = 15_500 - s.msSinceLastRecheck()
  if (wait > 0) await sleep(wait)
}
const advance = async (s: Session, minutes: number) => { await waitRequestGap(s); await s.page.clock.fastForward(minutes * MIN) }
async function scenario(label: string, fn: () => Promise<void>): Promise<void> {
  await t.check(label, async () => {
    try { await fn() } finally {
      for (const s of openedSessions.splice(0)) await s.close().catch(() => undefined)
      for (const id of createdOffers.splice(0)) await stopOffer(id).catch(() => undefined)
    }
  })
}
const errorsBefore = (): number => problems.length

// Сигурност на средата: това наистина е СТАР клиент (не познава новия режим).
await t.check('[O0] подготовка: frontend-ът е стар (без „session_hourly“)', async () => {
  const response = await fetch(`${WEB}/src/app/lobby/createLobbyFlowController.ts`)
  const text = await response.text()
  t.assert(response.status === 200 && !text.includes('session_hourly'), 'старият клиент не съдържа session_hourly')
})

await scenario('[O1–O3] комбинирана при тичащ интервал (intervalBlocked=true): стар клиент → еднократно показване; reconnect и време не я връщат; без грешки', async () => {
  const offer = await createOffer('Комбинирана O1', 'session_hourly')
  seedHistory(users.o1.profileId, offer, 10)
  const errs = errorsBefore()
  const s = await openSession(users.o1)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), offer, 'O1: показва се при зареждане (като „при всяка сесия“)')
  const seen = s.pushes().flatMap((p) => p.offers).find((o) => o.offerId === offer)
  t.assertEqual([seen?.frequency, seen?.intervalBlocked], ['session_hourly', true], 'сървърът наистина праща session_hourly + intervalBlocked=true')
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 20_000)
  await closeBanner(s)
  // O2: reconnect
  const pushesBefore = s.pushes().length
  s.setLink(false)
  await sleep(1500)
  s.setLink(true)
  await waitFor('синхронизация след reconnect', () => s.pushes().length > pushesBefore, 60_000)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'O2: reconnect не я връща')
  // O3: интервалът „изтича“ (сървърът пита по WebSocket) — старият клиент не я връща
  ageHistory(users.o1.profileId, offer, 61)
  const recheckBefore = s.recheckRequests()
  await advance(s, 70)
  await sleep(2500)
  await advance(s, 70)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'O3: след 2+ часа няма повторно показване')
  t.assertEqual(count(s, 'POST', '/shown'), 1, 'и няма ново отчитане')
  t.assert(s.recheckRequests() - recheckBefore <= 4, `заявките по WebSocket са ограничени (${s.recheckRequests() - recheckBefore})`)
  t.assertEqual(problems.length, errs, `без JS грешки: ${problems.slice(errs).join(' | ')}`)
})

await scenario('[O4] нова комбинирана оферта по време на сесията при тичащ интервал: стар клиент я показва еднократно; без повторение', async () => {
  const first = await createOffer('Комбинирана O4-1', 'session_hourly', 10)
  const errs = errorsBefore()
  const s = await openSession(users.o4)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  t.assertEqual(await shownOfferId(s), first, 'първата се показва при зареждане')
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${first}/shown`) === 1, 20_000)
  await closeBanner(s)
  const second = await createOffer('Комбинирана O4-2', 'session_hourly', 20)
  const flagged = await (async () => { await sleep(1500); return s.pushes().at(-1)?.offers.find((o) => o.offerId === second)?.intervalBlocked })()
  t.assertEqual(flagged, true, 'сървърът маркира втората като intervalBlocked (интервалът тече)')
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), second, 'старият клиент я показва веднага (не познава интервала) — еднократно')
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено 2', () => count(s, 'POST', `/banner-offers/${second}/shown`) === 1, 20_000)
  await closeBanner(s)
  // без повторение: reconnect и време
  const pushesBefore = s.pushes().length
  s.setLink(false)
  await sleep(1500)
  s.setLink(true)
  await waitFor('синхронизация', () => s.pushes().length > pushesBefore, 60_000)
  await advance(s, 70)
  await sleep(2500)
  t.assertEqual(await bannerCount(s), 0, 'няма повторение след reconnect и време')
  t.assertEqual([count(s, 'POST', `/banner-offers/${first}/shown`), count(s, 'POST', `/banner-offers/${second}/shown`)], [1, 1], 'всяка е отчетена по веднъж')
  t.assertEqual(problems.length, errs, `без JS грешки: ${problems.slice(errs).join(' | ')}`)
})

await scenario('[O5] админ сменя честотата на показана оферта (към/от комбинирана) при онлайн стар клиент: без повторно показване и грешки', async () => {
  const offer = await createOffer('Оферта O5', 'every_session')
  const errs = errorsBefore()
  const s = await openSession(users.o5)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 20_000)
  await closeBanner(s)
  for (const next of ['session_hourly', 'hourly', 'session_hourly', 'daily', 'every_session']) {
    const before = s.pushes().length
    const r = await adminApi('PUT', `/offers/${offer}/frequency`, { frequency: next })
    t.assertEqual(r.status, 200, `смяна → ${next}`)
    await waitFor(`push след смяна → ${next}`, () => s.pushes().length > before, 15_000)
    await sleep(1200)
    t.assertEqual(await bannerCount(s), 0, `след смяна → ${next}: без повторно показване`)
  }
  t.assertEqual(count(s, 'POST', '/shown'), 1, 'само първоначалното отчитане')
  t.assertEqual(problems.length, errs, `без JS грешки: ${problems.slice(errs).join(' | ')}`)
})

await scenario('[O6] непроменено: „На всеки час“ със стария клиент работи както преди (повторно показване след часа)', async () => {
  const offer = await createOffer('Часова O6', 'hourly')
  const errs = errorsBefore()
  const s = await openSession(users.o6)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 60_000 })
  await s.page.clock.runFor(9000)
  await waitFor('показано отчетено', () => count(s, 'POST', `/banner-offers/${offer}/shown`) === 1, 20_000)
  await closeBanner(s)
  ageHistory(users.o6.profileId, offer, 61)
  await advance(s, 62)
  await waitFor('запитване по WebSocket', () => s.recheckRequests() >= 1, 20_000)
  await s.page.locator('[data-banner-offer-open]').first().waitFor({ timeout: 15_000 })
  t.assertEqual(await shownOfferId(s), offer, 'показва се пак след часа')
  await closeBanner(s)
  t.assertEqual(problems.length, errs, `без JS грешки: ${problems.slice(errs).join(' | ')}`)
})

// ─── O7: стар админ панел срещу нов backend (наблюдение) ───
await t.check('[O7] стар админ панел срещу нов backend с комбинирана оферта в списъка: описание на поведението', async () => {
  const offer = await createOffer('Комбинирана O7', 'session_hourly')
  const bundle = await build({
    entryPoints: [resolve(FRONTEND_ROOT, 'src', 'app', 'adminShopPromotions', 'showAdminShopPromotionsPanel.ts')],
    bundle: true, format: 'iife', globalName: 'ASP', platform: 'browser', target: 'es2022', write: false, logLevel: 'silent',
  })
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>asp</title></head><body style="margin:0;background:#000"><script>${bundle.outputFiles[0]!.text.replace(/<\/script>/gi, '<\\/script>')}</script></body></html>`
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.addInitScript('window.__name = (target) => target')
  await context.route(`${WEB}/**`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/') { await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }); return }
    if (!url.pathname.startsWith('/api/')) { await route.fulfill({ status: 404, body: 'x' }); return }
    const upstream = await fetch(`http://127.0.0.1:${API_PORT}${url.pathname}${url.search}`, { method: route.request().method(), headers: { Cookie: admin.cookie, Connection: 'close' } })
    await route.fulfill({ status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }, body: Buffer.from(await upstream.arrayBuffer()) })
  })
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(`${WEB}/`)
  await page.evaluate(`window.ASP.showAdminShopPromotionsPanel({ getApiBaseUrl: () => '' })`)
  await page.locator('#admin-shop-promotions-panel [data-asp-tabs] button').first().waitFor({ timeout: 8000 })
  await sleep(1500)
  await page.locator('[data-asp-tab="offers"]').click().catch(() => undefined)
  await sleep(1000)
  const cards = await page.locator('[data-asp-card="offer"]').count()
  const bodyText = (await page.locator('[data-asp-body]').innerText().catch(() => '')).slice(0, 200)
  console.log(`  [O7] карти за оферти: ${cards}; грешки в страницата: ${pageErrors.length} ${pageErrors.slice(0, 1).join('|')}; текст: ${JSON.stringify(bodyText)}`)
  // Играчите не са засегнати (O1–O6); тук се документира поведението на СТАРИЯ админ панел.
  await context.close()
  await stopOffer(offer)
  createdOffers.length = 0
})

await browser.close()
vite.kill()
await server.stop()
db.close()
await root.cleanup()
t.finish()

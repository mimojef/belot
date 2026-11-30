/**
 * checkSvaraSpectatorAdminReal.ts — административно наблюдение на „Свара“
 * (реален Chromium, реален компилиран клиент, изолиран backend и база —
 * svaraRealIntegrationHarness).
 *
 *  [B1] не-администратор (служебна роля) в „Играещи“ — без бутон „Наблюдавай“
 *  [B2] admin (desktop): „Наблюдавай“ → масата с лента „Наблюдение“; без собствени
 *       карти и без бутони за действие; в DOM/кадрите няма скрити карти
 *  [B3] ход на играч → наблюдението се обновява на живо
 *  [B4] „Назад“ → обратно в списъка; сървърът е прекратил абонамента
 *  [B5] admin (mobile): отваряне и излизане; без хоризонтален скрол; без JS грешки
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraSpectatorAdminReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const SHOT_DIR = process.env.SHOT_DIR ?? null
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1200) : String(error)}`) }
}

console.log('\ncheckSvaraSpectatorAdminReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated)
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, role: string): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-spec-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraSpec1!', displayName: `SS${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email)) // служебна роля → достъп до „Свара“ (тестова база)
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext(viewport.width < 500 ? { viewport, hasTouch: true, isMobile: true } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-svara-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
async function openPlaying(p: Peer) {
  await p.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
}
/** Ръцете на играчите от собствените им snapshot-и (само за проверка, че към зрителя не изтичат). */
async function ownCards(players: Peer[]): Promise<string[]> {
  const cards: string[] = []
  for (const p of players) {
    const snap = (await received<{ you?: { cards?: string[] | null } }>(p, 'svara_match_snapshot')).at(-1)
    cards.push(...(snap?.you?.cards ?? []))
  }
  return cards
}

try {
  const a = await peer('a', DESKTOP, 'pika_team')
  const b = await peer('b', DESKTOP, 'pika_team')
  const staff = await peer('s', DESKTOP, 'subadmin')
  const admin = await peer('adm', DESKTOP, 'admin')
  let matchId = ''

  // Мач между A и B (ръчен старт, 2 места).
  await a.page.locator('[data-svara-create-open]').first().click()
  const form = '[data-svara-create-form]'
  await a.page.locator(form).waitFor({ state: 'attached' })
  await a.page.locator(`${form} [name="capacity"]`).selectOption('2')
  await a.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
  await a.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
  await a.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
  matchId = (await received<{ table: { matchId: string } }>(a, 'svara_table_updated')).at(-1)!.table.matchId
  await b.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
  await a.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of [a, b]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })

  await check('[B1] не-администратор (subadmin) в „Играещи“ — без бутон „Наблюдавай“', async () => {
    await openPlaying(staff)
    await staff.page.waitForTimeout(800)
    assert.equal(await staff.page.locator('[data-svara-watch-match]').count(), 0)
  })

  await check('[B2] admin desktop: „Наблюдавай“ → лента „Наблюдение“; без собствени карти и действия; без скрити карти', async () => {
    await openPlaying(admin)
    await admin.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await admin.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    await admin.page.locator('[data-svara-table="1"]').waitFor({ timeout: 10_000 })
    await admin.page.waitForTimeout(3_000) // раздаването
    assert.match(await admin.page.locator('[data-svara-spectator-bar="1"]').textContent() ?? '', /Наблюдение/)
    const actionBarVisibility = await admin.page.locator('[data-svara-action-bar]').first().evaluate((el) => getComputedStyle(el).visibility)
    assert.equal(actionBarVisibility, 'hidden', 'лентата за действия е невидима за зрителя')
    assert.equal(await admin.page.locator('[data-svara-action-button]:visible').count(), 0, 'без видими бутони за действие')
    const updates = await received<Record<string, unknown>>(admin, 'svara_spectator_update')
    assert(updates.length > 0, 'получени актуализации')
    assert.equal(updates.some((u) => JSON.stringify(u).includes('"you"')), false, 'без you в кадрите')
    assert.equal((await received(admin, 'svara_match_snapshot')).length, 0, 'без участнически snapshot')
    const cards = await ownCards([a, b])
    const frames = JSON.stringify(updates)
    for (const card of cards) assert(!frames.includes(`"${card}"`), `скрита карта ${card} в кадрите`)
    // Преди разкриване на масата няма нито едно лице на карта (само гърбове).
    const faces = await admin.page.evaluate(() => [...document.querySelectorAll('img')].filter((img) => /_300x420\.webp/.test(img.getAttribute('src') ?? '')).length)
    assert.equal(faces, 0, 'без лица на карти (скрити) в DOM')
    await shot(admin, 'spectator-desktop')
  })

  await check('[B3] ход на играч → наблюдението се обновява на живо', async () => {
    const before = (await received<{ snapshot: { revision: number } }>(admin, 'svara_spectator_update')).at(-1)!.snapshot.revision
    for (let i = 0; i < 20; i++) {
      const snap = (await received<{ revision: number; toActId: string | null }>(a, 'svara_match_snapshot')).at(-1)
      const mover = snap?.toActId === a.id ? a : snap?.toActId === b.id ? b : null
      if (mover && snap) {
        // „Виж“ (поглед в собствените карти) — валидно действие, което сменя ревизията.
        await ev(mover, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'look' } })})`)
      }
      await admin.page.waitForTimeout(500)
      const latest = (await received<{ snapshot: { revision: number } }>(admin, 'svara_spectator_update')).at(-1)!.snapshot.revision
      if (latest > before) return
    }
    const results = await ev<unknown[]>(a, `__w.received.filter((m) => m.type === 'svara_command_result' || m.type === 'svara_command_error').slice(-4)`)
    const resultsB = await ev<unknown[]>(b, `__w.received.filter((m) => m.type === 'svara_command_result' || m.type === 'svara_command_error').slice(-4)`)
    const snapA = (await received<{ revision: number; toActId: string | null; phase: string }>(a, 'svara_match_snapshot')).at(-1)
    throw new Error(`няма нова ревизия при зрителя (преди ${before}); A=${a.id.slice(0, 6)} B=${b.id.slice(0, 6)} snapA=${JSON.stringify({ r: snapA?.revision, t: snapA?.toActId?.slice(0, 6), p: snapA?.phase })} resA=${JSON.stringify(results)} resB=${JSON.stringify(resultsB)}`)
  })

  await check('[B4] „Назад“ → обратно в списъка; сървърът прекрати абонамента', async () => {
    await admin.page.locator('[data-svara-spectator-back="1"]').click()
    await admin.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    await wait('край', async () => (await received<{ reason: string }>(admin, 'svara_spectator_ended')).some((m) => m.reason === 'left'), 5_000)
    assert.equal(await admin.page.locator('[data-svara-table="1"]').count(), 0, 'масата не е отворена')
  })

  await check('[B5] admin mobile: отваряне и излизане; без хоризонтален скрол; без JS грешки', async () => {
    const m = await peer('admm', MOBILE, 'admin')
    await openPlaying(m)
    await m.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await m.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    await m.page.waitForTimeout(1_500)
    assert(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'без хоризонтален скрол')
    await shot(m, 'spectator-mobile')
    await m.page.locator('[data-svara-spectator-back="1"]').click()
    await m.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal([...a.errors, ...b.errors, ...staff.errors, ...admin.errors, ...m.errors].length, 0, [...a.errors, ...b.errors, ...admin.errors, ...m.errors].join('; '))
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

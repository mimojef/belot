/**
 * checkSvaraSpectatorReal.ts — наблюдение („Гледай“) на „Свара“ (реален
 * Chromium, реален компилиран клиент, изолиран backend и база —
 * svaraRealIntegrationHarness). Обикновени потребители в публичен режим на
 * „Свара“; маса с VIP гласов чат (LiveKit — недостъпен тестов адрес:
 * проверява се САМО отказът на гласа за зрителя, без реален звук).
 *
 *  [B1] обикновен потребител в „Играещи“ — бутон „👁 Гледай“
 *  [B2] „Гледай“ → масата с „Наблюдение“; лентата за действия е невидима; без лица на
 *       скритите карти; без участнически snapshot
 *  [V1] зрителят: без гласов бутон/лента; POST /api/voice/token → отказ (сървър);
 *       играчът с глас запазва гласовия си бутон
 *  [B3] ход на играч → наблюдението се обновява на живо
 *  [B4] „Назад“ → обратно в списъка; сървърът прекрати абонамента
 *  [B5] mobile: отваряне и излизане; без хоризонтален скрол; без JS грешки
 *  Наблюдението е VIP функция (зрителите в B1–B5 и V1 са VIP):
 *  [P1] без VIP: бутонът се вижда → popup „Наблюдението е VIP функция“; без watch
 *  [P2] „Затвори“ без навигация; [P3] директно WS без VIP → vip_required
 *  [P4] „Вземи VIP“ → Магазин → VIP; [P5] отнет VIP → край vip_required (~15 s)
 *  [P6] mobile без VIP: popup в екрана, „Затвори“
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraSpectatorReal.ts [--skip-build]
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

console.log('\ncheckSvaraSpectatorReal\n')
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
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_|voice_/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Само сигнализация: недостъпен LiveKit (без мрежова заявка към реален сървър).
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
db((d) => d.prepare(`INSERT INTO voice_chat_admin_changes (change_id, setting, new_value, previous_value, changed_by_profile_id, changed_at) VALUES (?, 'mode', 'public', 'off', NULL, ?)`).run(randomUUID(), new Date().toISOString()))

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, role: string, vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-spec-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraSpec1!', displayName: `SS${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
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
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  return p
}
const ready = async (p: Peer) => {
  await p.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
  await wait('socket', async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
async function dismissVoicePrompt(p: Peer) {
  const notNow = p.page.locator('[data-voice-prompt-layer="1"] [data-voice-action="not-now"]')
  await notNow.first().waitFor({ timeout: 6_000 }).catch(() => {})
  if (await notNow.count() > 0) await notNow.first().click().catch(() => {})
}

try {
  // „Свара — Достъпна за всички“ (публичен режим) през админ API-то — важи веднага.
  const admin = await peer('adm', DESKTOP, 'admin')
  await ready(admin)
  const setting = await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status)
  assert.equal(setting, 200, 'публичен режим на „Свара“')
  await admin.context.close()

  const a = await peer('a', DESKTOP, 'user', true)
  const b = await peer('b', DESKTOP, 'user')
  const viewer = await peer('v', DESKTOP, 'user', true)
  const nonVip = await peer('nv', DESKTOP, 'user')
  for (const p of [a, b, viewer, nonVip]) await ready(p)
  let matchId = ''

  // Мач с глас между A (VIP) и B.
  await a.page.locator('[data-svara-create-open]').first().click()
  const form = '[data-svara-create-form]'
  await a.page.locator(`${form} input[name="voiceEnabled"]`).waitFor({ state: 'attached', timeout: 10_000 })
  await a.page.locator(`${form} [name="capacity"]`).selectOption('2')
  await a.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
  await a.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
  await a.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
  await a.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
  matchId = (await received<{ table: { matchId: string } }>(a, 'svara_table_updated')).at(-1)!.table.matchId
  await b.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
  await dismissVoicePrompt(a); await dismissVoicePrompt(b)
  await a.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of [a, b]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  const voiceTableId = db((d) => (d.prepare("SELECT voice_table_id AS id FROM voice_tables WHERE game_id='svara' AND status='active'").get() as { id: string }).id)

  await check('[B1] обикновен потребител в „Играещи“ — бутон „👁 Гледай“', async () => {
    await viewer.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    const button = viewer.page.locator(`[data-svara-watch-match="${matchId}"]`)
    await button.waitFor({ timeout: 10_000 })
    assert.match(await button.textContent() ?? '', /Гледай/)
  })

  const POPUP = '[data-belot-spectator-vip-popup-card="1"]'
  const sentWatch = (p: Peer) => ev<number>(p, `__w.sent.filter((m) => m.type === 'watch_svara_table').length`)

  await check('[P1] без VIP: бутонът се вижда; „Гледай“ → popup „Наблюдението е VIP функция“; без watch към сървъра', async () => {
    await nonVip.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    const button = nonVip.page.locator(`[data-svara-watch-match="${matchId}"]`)
    await button.waitFor({ timeout: 10_000 })
    await button.click()
    await nonVip.page.locator(POPUP).waitFor({ timeout: 10_000 })
    const text = await nonVip.page.locator(POPUP).textContent() ?? ''
    assert.match(text, /Наблюдението е VIP функция/)
    assert.match(text, /За да наблюдавате игрите на другите играчи, е необходим активен VIP статус\./)
    assert.match(text, /Затвори/); assert.match(text, /Вземи VIP/)
    assert.equal(await sentWatch(nonVip), 0, 'клиентът не изпраща watch без VIP')
    assert.equal(await nonVip.page.locator('[data-svara-spectator-bar="1"]').count(), 0)
    await shot(nonVip, 'vip-popup-desktop')
  })

  await check('[P2] „Затвори“ → затваря се; без навигация; без наблюдение', async () => {
    const url = nonVip.page.url()
    await nonVip.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(nonVip.page.url(), url, 'без навигация')
    await nonVip.page.locator('[data-svara-lobby="1"]').waitFor({ timeout: 5_000 })
    assert.equal(await nonVip.page.locator('[data-svara-spectator-bar="1"]').count(), 0)
  })

  await check('[P3] директно WS съобщение без VIP → сървърът отказва (vip_required); без кадри', async () => {
    await ev(nonVip, `__sendLive(${JSON.stringify({ type: 'watch_svara_table', requestId: randomUUID(), matchId })})`)
    await wait('отказ', async () => (await received<{ code: string }>(nonVip, 'svara_lobby_error')).some((m) => m.code === 'vip_required'), 5_000)
    assert.equal((await received(nonVip, 'svara_spectator_update')).length, 0, 'без кадри')
    // Клиентът показва същия popup и при сървърния отказ.
    await nonVip.page.locator(POPUP).waitFor({ timeout: 5_000 })
    await nonVip.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
  })

  await check('[P4] „Вземи VIP“ → Магазин → VIP', async () => {
    await nonVip.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await nonVip.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await nonVip.page.locator('[data-belot-spectator-vip-popup-go-to-shop="1"]').click({ timeout: 5_000 })
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    await wait('магазин', async () => new URL(nonVip.page.url()).pathname === '/shop', 10_000)
    await nonVip.page.getByText('Магазин VIP').first().waitFor({ timeout: 10_000 })
    await shot(nonVip, 'vip-shop-desktop')
  })

  await check('[B2] „Гледай“ → „Наблюдение“; невидима лента за действия; без лица на скритите карти; без участнически snapshot', async () => {
    await viewer.page.locator(`[data-svara-watch-match="${matchId}"]`).click()
    await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    await viewer.page.waitForTimeout(3_000) // раздаването
    assert.equal(await viewer.page.locator('[data-svara-action-bar]').first().evaluate((el) => getComputedStyle(el).visibility), 'hidden')
    assert.equal(await viewer.page.locator('[data-svara-action-button]:visible').count(), 0)
    assert.equal((await received(viewer, 'svara_match_snapshot')).length, 0, 'без участнически snapshot')
    const updates = await received<Record<string, unknown>>(viewer, 'svara_spectator_update')
    assert(updates.length > 0 && !JSON.stringify(updates).includes('"you"'), 'отделни кадри без you')
    const faces = await viewer.page.evaluate(() => [...document.querySelectorAll('img')].filter((img) => /_300x420\.webp/.test(img.getAttribute('src') ?? '')).length)
    assert.equal(faces, 0, 'без лица на карти')
    await shot(viewer, 'spectator-desktop')
  })

  await check('[V1] зрителят: без гласов бутон/лента; токен → отказ (сървър); играчът запазва гласа', async () => {
    assert.equal(await viewer.page.locator('[data-voice-game-toggle], [data-voice-waiting-strip] .pvs').count(), 0, 'без гласов интерфейс')
    assert(!JSON.stringify(await received(viewer, 'svara_spectator_update')).includes(voiceTableId), 'без гласовата маса в кадрите')
    const status = await viewer.page.evaluate(async (id) => (await fetch('/api/voice/token', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voiceTableId: id, clientInstanceId: 'spectator-probe-0001' }) })).status, voiceTableId)
    assert.notEqual(status, 200, `токен за зрителя: ${status}`)
    assert(status === 403 || status === 404 || status === 409, `отказ: ${status}`)
    await a.page.locator('[data-svara-top-bar] [data-voice-game-toggle]').waitFor({ timeout: 10_000 })
  })

  await check('[B3] ход на играч → наблюдението се обновява на живо', async () => {
    const before = (await received<{ snapshot: { revision: number } }>(viewer, 'svara_spectator_update')).at(-1)!.snapshot.revision
    for (let i = 0; i < 20; i++) {
      const snap = (await received<{ revision: number; toActId: string | null }>(a, 'svara_match_snapshot')).at(-1)
      const mover = snap?.toActId === a.id ? a : snap?.toActId === b.id ? b : null
      if (mover && snap) await ev(mover, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'look' } })})`)
      await viewer.page.waitForTimeout(500)
      if ((await received<{ snapshot: { revision: number } }>(viewer, 'svara_spectator_update')).at(-1)!.snapshot.revision > before) return
    }
    throw new Error('няма нова ревизия при зрителя')
  })

  await check('[B4] „Назад“ → обратно в списъка; сървърът прекрати абонамента', async () => {
    await viewer.page.locator('[data-svara-spectator-back="1"]').click()
    await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    await wait('край', async () => (await received<{ reason: string }>(viewer, 'svara_spectator_ended')).some((m) => m.reason === 'left'), 5_000)
    assert.equal(await viewer.page.locator('[data-svara-table="1"]').count(), 0)
  })

  await check('[P5] отнет VIP по време на наблюдение → сървърът прекратява (vip_required) до ~15 s', async () => {
    await viewer.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    db((d) => d.prepare('DELETE FROM vip_status WHERE profile_id = ?').run(viewer.id))
    await wait('край vip_required', async () => (await received<{ reason: string }>(viewer, 'svara_spectator_ended')).some((m) => m.reason === 'vip_required'), 25_000)
    await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 5_000 })
  })

  await check('[P6] mobile без VIP: бутон → popup в екрана; „Затвори“ работи', async () => {
    const mn = await peer('mn', MOBILE, 'user')
    await ready(mn)
    await mn.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await mn.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await mn.page.locator(POPUP).waitFor({ timeout: 10_000 })
    assert.match(await mn.page.locator(POPUP).textContent() ?? '', /Наблюдението е VIP функция/)
    const box = await mn.page.locator(POPUP).boundingBox()
    assert(box && box.x >= 0 && box.x + box.width <= MOBILE.width + 1, `popup в екрана: ${JSON.stringify(box)}`)
    assert(await mn.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'без хоризонтален скрол')
    await shot(mn, 'vip-popup-mobile')
    await mn.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await mn.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(await sentWatch(mn), 0, 'без watch')
    assert.equal(mn.errors.length, 0, mn.errors.join('; '))
    await mn.context.close()
  })

  await check('[B5] mobile: отваряне и излизане; без хоризонтален скрол; без JS грешки', async () => {
    const m = await peer('vm', MOBILE, 'user', true)
    await ready(m)
    await m.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await m.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await m.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    await m.page.waitForTimeout(1_500)
    assert(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'без хоризонтален скрол')
    assert.equal(await m.page.locator('[data-voice-game-toggle]').count(), 0, 'без гласов бутон')
    await shot(m, 'spectator-mobile')
    await m.page.locator('[data-svara-spectator-back="1"]').click()
    await m.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal([...a.errors, ...b.errors, ...viewer.errors, ...nonVip.errors, ...m.errors].length, 0, [...a.errors, ...b.errors, ...viewer.errors, ...nonVip.errors, ...m.errors].join('; '))
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

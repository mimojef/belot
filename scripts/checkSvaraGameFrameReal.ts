/**
 * checkSvaraGameFrameReal.ts — игровата рамка на „Свара“ (като активната игра
 * на Белот): при собствен започнал/приключил мач — само масата, без хедъра,
 * навигацията, футъра и лоби чата на сайта. Реален Chromium, реален компилиран
 * клиент, изолиран backend и база (svaraRealIntegrationHarness).
 *
 *  [F1] чакалня → обичайната страница (хедър/навигация)
 *  [F2] започнат мач (3 места, гласова маса): рамката при desktop и mobile; масата
 *       заема viewport-а; един контролер/една маса; гласовият бутон на масата остава
 *  [F3] зрителят (VIP): изгледът е непроменен — с хедъра/навигацията, без рамката
 *  [F4] desktop 1920×1080 / 1366×768 / 1024×768: масата и бутоните в екрана
 *  [F5] mobile portrait / landscape: рамката, без хоризонтален скрол
 *  [F6] подаръци (прозорец) и „Настройки“ в рамката
 *  [F7] Fullscreen API: вход и изход (Esc) → остава в рамката, без лобито
 *  [F8] Back → същото потвърждение за напускане; без leave_svara_table; адресът
 *       остава; повторен Back — без втори диалог и без растяща история; отказ → играта
 *  [F9] презареждане по време на мача → рамката и масата се възстановяват; участникът остава
 *  [F10] прекъсване на връзката → тихо възстановяване; рамката и масата остават
 *  [F11] Back → потвърждение → напускане (едно leave_svara_table) → обичайната страница
 *  [F12] 2 и 4 места (обикновени маси): рамката при desktop/mobile/landscape
 *  [F13] край на мача → резултатът в рамката → „Изход“ → обратно в лобито (с навигацията)
 *  [F14] без JS грешки; без неволно напускане
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraGameFrameReal.ts [--skip-build]
 *   SHOT_DIR=... — снимки.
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

console.log('\ncheckSvaraGameFrameReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args);
  if (String(args[0]).includes('/ws')) {
    W.sockets.push(socket);
    const realSend = socket.send.bind(socket);
    socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
    socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_|voice_/.test(f.type)) W.received.push(f); } catch {} });
  }
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Само сигнализация за гласа: недостъпен LiveKit (без мрежова заявка към реален сървър).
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
const GIFT_ID = `svara-frame-gift-${randomUUID().slice(0, 8)}`
db((d) => d.prepare('INSERT INTO gift_items (gift_item_id, name, image_url, price, is_active, sort_order) VALUES (?, ?, ?, ?, 1, 1)').run(GIFT_ID, 'Роза РМ', '/images/belot/belot-spectator-viewer.webp', 50))

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }, LANDSCAPE = { width: 844, height: 390 }
type Peer = { tag: string; id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, role = 'user', vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-frame-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraFrame1!', displayName: `SF${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const touch = viewport.width < 500 || viewport.height < 500
  const context = await browser.newContext(touch ? { viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  // Чакалнята идва от списъка на Свара (както при реалния вход от „Игри“).
  await page.goto(`${origin}/games`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-svara-lobby="1"]', { timeout: 20_000 })
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
const sentLeaves = (p: Peer) => ev<number>(p, `__w.sent.filter((m) => m.type === 'leave_svara_table' || (m.type === 'submit_svara_command' && m.command && m.command.type === 'exit')).length`)
async function dismissVoicePrompt(p: Peer) {
  const notNow = p.page.locator('[data-voice-prompt-layer="1"] [data-voice-action="not-now"]')
  await notNow.first().waitFor({ timeout: 6_000 }).catch(() => {})
  if (await notNow.count() > 0) await notNow.first().click().catch(() => {})
}
async function createTable(owner: Peer, joiners: Peer[], voice: boolean): Promise<string> {
  await owner.page.locator('[data-svara-create-open]').first().click()
  const form = '[data-svara-create-form]'
  await owner.page.locator(`${form} [name="capacity"]`).waitFor({ state: 'attached', timeout: 10_000 })
  await owner.page.locator(`${form} [name="capacity"]`).selectOption(String(joiners.length + 1))
  await owner.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
  await owner.page.locator(`${form} [name="turnSeconds"]`).selectOption('30').catch(() => {})
  if (voice) await owner.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
  await owner.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
  await owner.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
  const matchId = (await received<{ table: { matchId: string } }>(owner, 'svara_table_updated')).at(-1)!.table.matchId
  for (const [index, joiner] of joiners.entries()) await joiner.page.locator(`[data-svara-seat-join="${matchId}:${index + 1}"]`).click({ timeout: 10_000 })
  if (voice) for (const p of [owner, ...joiners]) await dismissVoicePrompt(p)
  return matchId
}
async function start(owner: Peer, players: Peer[]) {
  await owner.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of players) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  for (const p of players) await wait(`${p.tag} рамка`, () => hasFrame(p), 10_000)
}
const CHROME = '[data-lobby-nav-lobby], [data-lobby-nav-games], [data-lobby-mobile-menu], [data-lobby-footer-legal-link], [data-lobby-mobile-footer-legal-link], [data-lobby-guest-bottom-nav]'
const hasFrame = (p: Peer) => ev<boolean>(p, `!!document.querySelector('[data-svara-game-frame="1"] [data-svara-table="1"]')`)
const chromeCount = (p: Peer) => ev<number>(p, `[...document.querySelectorAll(${JSON.stringify(CHROME)})].filter((el) => el.getBoundingClientRect().width > 0).length`)
/** Геометрия: масата заема viewport-а; бутоните за действие са в екрана; без хоризонтален скрол. */
const layout = (p: Peer) => ev<Record<string, number | boolean>>(p, `(() => {
  const table = document.querySelector('[data-svara-table="1"]'), bar = document.querySelector('[data-svara-action-bar]'), felt = document.querySelector('[data-svara-felt]')
  const root = document.querySelector('[data-lobby-screen-root="1"]')
  const t = table.getBoundingClientRect(), b = bar ? bar.getBoundingClientRect() : null, f = felt.getBoundingClientRect()
  return { vw: innerWidth, vh: innerHeight, tableLeft: Math.round(t.left), tableTop: Math.round(t.top), tableWidth: Math.round(t.width), feltHeight: Math.round(f.height),
    barBottom: b ? Math.round(b.bottom) : -1, hScroll: root.scrollWidth > root.clientWidth + 1, vScroll: root.scrollHeight > root.clientHeight + 1,
    tables: document.querySelectorAll('[data-svara-table]').length, lobbies: document.querySelectorAll('[data-svara-lobby]').length }
})()`)
function assertFills(l: Record<string, number | boolean>, label: string, opts: { requireBarInView?: boolean } = {}) {
  assert.equal(l.tables, 1, `${label}: една маса`); assert.equal(l.lobbies, 1, `${label}: един контролер`)
  assert(Math.abs(Number(l.tableLeft)) <= 1, `${label}: масата от левия ръб (${l.tableLeft})`)
  assert(Math.abs(Number(l.tableWidth) - Number(l.vw)) <= 2, `${label}: масата по цялата ширина (${l.tableWidth}/${l.vw})`)
  assert(Number(l.tableTop) <= 2, `${label}: масата от горния ръб (${l.tableTop})`)
  assert.equal(l.hScroll, false, `${label}: без хоризонтален скрол`)
  if (opts.requireBarInView !== false) assert(Number(l.barBottom) <= Number(l.vh) + 1, `${label}: бутоните в екрана (${l.barBottom}/${l.vh})`)
}

try {
  const admin = await peer('adm', DESKTOP, 'admin')
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()

  // 3 места, гласова маса: A (VIP, desktop), B (mobile), C (desktop); зрител V (VIP, desktop).
  const A = await peer('a', DESKTOP, 'user', true), B = await peer('b', MOBILE), C = await peer('c', DESKTOP)
  const V = await peer('v', DESKTOP, 'user', true)
  const matchId = await createTable(A, [B, C], true)

  await check('[F1] чакалня → обичайната страница (с навигацията), без рамка', async () => {
    assert.equal(await hasFrame(A), false)
    assert.equal(await ev<boolean>(A, `!!document.querySelector('[data-svara-game-frame]')`), false)
    assert((await chromeCount(A)) > 0, 'навигацията се вижда')
  })

  await start(A, [A, B, C])
  await A.page.waitForTimeout(1_500)

  await check('[F2] започнат мач: рамката (desktop/mobile), без хедър/навигация/футър; масата заема екрана; гласовият бутон остава', async () => {
    for (const p of [A, B, C]) {
      assert.equal(await hasFrame(p), true, `${p.tag}: рамка`)
      assert.equal(await chromeCount(p), 0, `${p.tag}: без хедър/навигация/футър`)
      assertFills(await layout(p), p.tag)
    }
    assert(await A.page.locator('[data-voice-game-anchor="1"]').count() > 0, 'гласовият бутон на масата')
    await shot(A, 'frame3-desktop'); await shot(B, 'frame3-mobile')
  })

  await check('[F3] зрителят: непроменен изглед — с навигацията, без рамката', async () => {
    await V.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await V.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await V.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    assert.equal(await ev<boolean>(V, `!!document.querySelector('[data-svara-game-frame]')`), false)
    assert((await chromeCount(V)) > 0, 'навигацията при зрителя')
    assert.equal(await V.page.locator('[data-voice-game-toggle="1"]').count(), 0, 'без глас за зрителя')
    await shot(V, 'frame3-spectator')
  })

  await check('[F4] desktop 1920×1080 / 1366×768 / 1024×768: масата и бутоните в екрана', async () => {
    for (const size of [{ width: 1920, height: 1080 }, { width: 1366, height: 768 }, { width: 1024, height: 768 }]) {
      await A.page.setViewportSize(size)
      await A.page.waitForTimeout(700)
      assert.equal(await hasFrame(A), true); assert.equal(await chromeCount(A), 0)
      const l = await layout(A)
      assertFills(l, `A ${size.width}×${size.height}`)
      console.log(`    desktop ${size.width}×${size.height}: сукно ${l.feltHeight}px, бутони до ${l.barBottom}/${l.vh}`)
      await shot(A, `frame3-desktop-${size.width}x${size.height}`)
    }
    await A.page.setViewportSize(DESKTOP)
  })

  await check('[F5] mobile portrait / landscape: рамката, без хоризонтален скрол', async () => {
    await B.page.setViewportSize(LANDSCAPE)
    await B.page.waitForTimeout(900)
    assert.equal(await hasFrame(B), true); assert.equal(await chromeCount(B), 0)
    const l = await layout(B)
    assertFills(l, 'B landscape', { requireBarInView: false })
    console.log(`    landscape 844×390: сукно ${l.feltHeight}px, бутони до ${l.barBottom}/${l.vh}, вертикален скрол: ${l.vScroll}`)
    await shot(B, 'frame3-mobile-landscape')
    await B.page.setViewportSize(MOBILE)
    await B.page.waitForTimeout(900)
    const back = await layout(B)
    assertFills(back, 'B portrait')
    console.log(`    portrait 390×844: сукно ${back.feltHeight}px, бутони до ${back.barBottom}/${back.vh}`)
  })

  await check('[F6] подаръци (прозорецът за избор) и „Настройки“ в рамката', async () => {
    await A.page.locator(`[data-svara-gift-icon="${B.id}"]`).click()
    const modal = A.page.locator('[data-svara-gift-modal-host="1"]')
    await modal.locator(`[data-gift-picker-pick="${GIFT_ID}"]`).waitFor({ timeout: 10_000 })
    await shot(A, 'frame3-gift-picker')
    await modal.locator('[data-gift-picker-close="1"]').first().click()
    await modal.waitFor({ state: 'detached', timeout: 5_000 })
    await A.page.locator('[data-svara-settings-toggle]').first().click()
    await A.page.locator('[data-svara-settings-panel="1"]').waitFor({ timeout: 5_000 })
    await A.page.locator('[data-svara-settings-close]').first().click()
    await A.page.locator('[data-svara-settings-panel="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(await hasFrame(A), true)
  })

  await check('[F7] Fullscreen API: вход и изход (Esc) → остава в рамката, без лобито', async () => {
    await A.page.locator('[data-svara-top-icon="fullscreen"]').click()
    await wait('цял екран', async () => await ev<boolean>(A, 'document.fullscreenElement !== null'), 5_000)
    await ev(A, 'document.exitFullscreen()')
    await wait('изход от цял екран', async () => await ev<boolean>(A, 'document.fullscreenElement === null'), 5_000)
    await A.page.waitForTimeout(500)
    assert.equal(await hasFrame(A), true); assert.equal(await chromeCount(A), 0)
    assertFills(await layout(A), 'A след цял екран')
  })

  await check('[F8] Back → същото потвърждение; без напускане; повторен Back — един диалог; отказ → играта продължава', async () => {
    const historyBefore = await ev<number>(A, 'history.length')
    await A.page.goBack({ waitUntil: 'commit' }).catch(() => {})
    await A.page.locator('[data-svara-exit-confirm-dialog="1"]').waitFor({ timeout: 5_000 })
    assert.equal(new URL(A.page.url()).pathname, '/games/svara', 'адресът остава')
    await A.page.goBack({ waitUntil: 'commit' }).catch(() => {})
    await A.page.waitForTimeout(600)
    assert.equal(await A.page.locator('[data-svara-exit-confirm-dialog="1"]').count(), 1, 'един диалог')
    assert.equal(await ev<number>(A, 'history.length'), historyBefore, 'историята не расте')
    assert.equal(await sentLeaves(A), 0, 'без напускане')
    await shot(A, 'frame3-back-confirm')
    await A.page.locator('[data-svara-exit-cancel="1"]').click()
    await A.page.locator('[data-svara-exit-confirm-dialog="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(await hasFrame(A), true); assert.equal(await sentLeaves(A), 0)
    const status = (await received<{ matchId: string; you: { status: string } }>(A, 'svara_match_snapshot')).filter((s) => s.matchId === matchId).at(-1)!.you.status
    assert.equal(status, 'active', 'участникът е активен')
  })

  await check('[F9] презареждане по време на мача → рамката и масата се възстановяват; участникът остава', async () => {
    await C.page.reload({ waitUntil: 'domcontentloaded' })
    await C.page.locator('[data-svara-game-frame="1"] [data-svara-table="1"]').waitFor({ timeout: 20_000 })
    assert.equal(await chromeCount(C), 0)
    await wait('snapshot', async () => (await received<{ matchId: string }>(C, 'svara_match_snapshot')).some((s) => s.matchId === matchId), 10_000)
    const snap = (await received<{ matchId: string; you: { status: string } }>(C, 'svara_match_snapshot')).filter((s) => s.matchId === matchId).at(-1)!
    assert.notEqual(snap.you.status, 'exited')
    assertFills(await layout(C), 'C след презареждане')
    assert.equal(await sentLeaves(C), 0)
  })

  await check('[F10] прекъсване на връзката (B) → тихо възстановяване; рамката и масата остават', async () => {
    const sockets = await ev<number>(B, '__w.sockets.length')
    await ev(B, '__w.sockets.findLast((s) => s.readyState === 1).close()')
    await wait('нова връзка', async () => await ev<boolean>(B, `__w.sockets.length > ${sockets} && __w.sockets.at(-1).readyState === 1`), 20_000)
    await B.page.waitForTimeout(2_000)
    assert.equal(await hasFrame(B), true); assert.equal(await chromeCount(B), 0)
    assert.equal(await sentLeaves(B), 0)
    const snap = (await received<{ matchId: string; you: { status: string } }>(B, 'svara_match_snapshot')).filter((s) => s.matchId === matchId).at(-1)!
    assert.notEqual(snap.you.status, 'exited')
  })

  await check('[F11] Back → потвърждение → напускане (едно leave_svara_table) → обичайната страница', async () => {
    await C.page.goBack({ waitUntil: 'commit' }).catch(() => {})
    await C.page.locator('[data-svara-exit-confirm-dialog="1"]').waitFor({ timeout: 5_000 })
    await C.page.locator('[data-svara-exit-confirm="1"]').click()
    await wait('без рамка', async () => !(await ev<boolean>(C, `!!document.querySelector('[data-svara-game-frame]')`)), 10_000)
    assert.equal(await ev<number>(C, `__w.sent.filter((m) => m.type === 'leave_svara_table').length`), 1, 'едно напускане')
    assert((await chromeCount(C)) > 0, 'навигацията е обратно')
    await C.page.locator('[data-svara-lobby="1"]').waitFor({ timeout: 10_000 })
    assert.equal(await hasFrame(A), true, 'A продължава в рамката')
  })

  // Маси с 2 и 4 места (обикновени).
  const P = await peer('p', DESKTOP), Q = await peer('q', MOBILE)
  await createTable(P, [Q], false)
  await start(P, [P, Q])
  const E = await peer('e', { width: 1280, height: 720 }), F = await peer('f', MOBILE), G = await peer('g', DESKTOP), H = await peer('h', LANDSCAPE)
  await createTable(E, [F, G, H], false)
  await start(E, [E, F, G, H])
  await E.page.waitForTimeout(1_500)

  await check('[F12] 2 и 4 места: рамката при desktop/mobile/landscape', async () => {
    for (const p of [P, Q, E, F, G]) { assert.equal(await chromeCount(p), 0, p.tag); assertFills(await layout(p), p.tag) }
    assert.equal(await chromeCount(H), 0); assertFills(await layout(H), 'H landscape', { requireBarInView: false })
    await shot(P, 'frame2-desktop'); await shot(Q, 'frame2-mobile'); await shot(E, 'frame4-desktop-1280'); await shot(F, 'frame4-mobile'); await shot(H, 'frame4-landscape')
  })

  await check('[F13] край на мача → резултатът в рамката → „Изход“ → обратно в лобито (с навигацията)', async () => {
    // P напуска с иконата за изход (потвърждение) → Q печели.
    await P.page.locator('[data-svara-table-leave="1"]').click()
    await P.page.locator('[data-svara-exit-confirm="1"]').click({ timeout: 5_000 })
    await wait('P без рамка', async () => !(await ev<boolean>(P, `!!document.querySelector('[data-svara-game-frame]')`)), 10_000)
    await Q.page.locator('[data-svara-result-exit]').first().waitFor({ timeout: 20_000 })
    assert.equal(await hasFrame(Q), true, 'резултатът е в рамката')
    await shot(Q, 'frame2-result-mobile')
    await Q.page.locator('[data-svara-result-exit]').first().click()
    await wait('Q без рамка', async () => !(await ev<boolean>(Q, `!!document.querySelector('[data-svara-game-frame]')`)), 10_000)
    await Q.page.locator('[data-svara-lobby="1"]').waitFor({ timeout: 10_000 })
    assert((await chromeCount(Q)) > 0, 'навигацията е обратно')
  })

  await check('[F14] без JS грешки; без неволно напускане', async () => {
    for (const p of [A, B, C, V, P, Q, E, F, G, H]) assert.deepEqual(p.errors, [], `JS грешки при ${p.tag}`)
    for (const p of [A, B, E, F, G, H]) assert.equal(await sentLeaves(p), 0, `неволно напускане при ${p.tag}`)
    // Зрителят гледа до края на мача (играчите тук не играят → мачът може да приключи сам).
    if (await V.page.locator('[data-svara-spectator-bar="1"]').count() === 0) {
      const ended = (await received<{ reason: string }>(V, 'svara_spectator_ended')).at(-1)
      assert.equal(ended?.reason, 'finished', `зрителят спря само заради края на мача: ${JSON.stringify(ended)}`)
    }
  })
} catch (error) {
  failed++
  console.error('  FAIL  setup:', error instanceof Error ? error.stack : error)
} finally {
  await browser.close().catch(() => {})
  await gateway.close?.().catch?.(() => {})
  await backend.stop?.().catch?.(() => {})
  await isolated.cleanup?.().catch?.(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

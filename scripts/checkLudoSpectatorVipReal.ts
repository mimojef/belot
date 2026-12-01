/**
 * checkLudoSpectatorVipReal.ts — „Гледай“ в „Не се сърди човече“ е VIP функция
 * (реален Chromium, реален компилиран клиент, изолиран backend и база —
 * svaraRealIntegrationHarness). Общият прозорец е същият като в Белот и „Свара“.
 * LiveKit — недостъпен тестов адрес (само отказът на гласа за зрителя).
 *
 *  [L1] без VIP (desktop): бутонът „👁 Гледай“ се вижда → popup „Наблюдението е VIP
 *       функция“ с текста и „Затвори“/„Вземи VIP“; клиентът НЕ изпраща watch
 *  [L2] „Затвори“ → затваря се, без навигация, без наблюдение
 *  [L3] директно WS без VIP → ludo_match_watch_vip_required; без кадри
 *  [L4] „Вземи VIP“ → Магазин → VIP
 *  [L5] с VIP: „Гледай“ → екранът на играта в режим на зрител; без глас (бутон/токен)
 *  [L6] отнет VIP по време на наблюдение → ludo_spectator_ended (vip_required) → обратно в списъка
 *  [L7] mobile без VIP: popup в екрана, без хоризонтален скрол, „Затвори“; без JS грешки
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoSpectatorVipReal.ts [--skip-build]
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

console.log('\ncheckLudoSpectatorVipReal\n')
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
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|voice_|^error$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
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
const grantVip = (id: string) => {
  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
  db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
}
async function peer(tag: string, viewport: { width: number; height: number }, vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `ludo-spec-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'LudoSpec1!', displayName: `LS${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) grantVip(id)
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext(viewport.width < 500 ? { viewport, hasTouch: true, isMobile: true } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 15_000 })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sentWatch = (p: Peer) => ev<number>(p, `__w.sent.filter((m) => m.type === 'watch_ludo_match').length`)
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
const POPUP = '[data-belot-spectator-vip-popup-card="1"]'
const openPlaying = async (p: Peer, matchId: string) => {
  await p.page.locator('[data-ludo-lifecycle-tab="playing"]').first().click()
  await p.page.locator(`[data-ludo-watch-match="${matchId}"]`).waitFor({ timeout: 10_000 })
}

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
  const a = await peer('a', DESKTOP, true) // VIP създател — маса с глас
  const b = await peer('b', DESKTOP)
  const nonVip = await peer('nv', DESKTOP)
  const viewer = await peer('v', DESKTOP, true)

  // Мач 2 играчи, автоматичен старт (през WS на собствените им страници).
  await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false, voiceEnabled: true })})`)
  await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > 0, 10_000)
  const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
  await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
  await wait('старт', async () => (await received(a, 'ludo_game_started')).length > 0, 15_000)
  const matchId = (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId

  await check('[L1] без VIP: бутонът се вижда → popup „Наблюдението е VIP функция“; без watch към сървъра', async () => {
    await openPlaying(nonVip, matchId)
    assert.match(await nonVip.page.locator(`[data-ludo-watch-match="${matchId}"]`).textContent() ?? '', /👁 Гледай/)
    await nonVip.page.locator(`[data-ludo-watch-match="${matchId}"]`).click()
    await nonVip.page.locator(POPUP).waitFor({ timeout: 10_000 })
    const text = await nonVip.page.locator(POPUP).textContent() ?? ''
    assert.match(text, /Наблюдението е VIP функция/)
    assert.match(text, /За да наблюдавате игрите на другите играчи, е необходим активен VIP статус\./)
    assert.match(text, /Затвори/); assert.match(text, /Вземи VIP/)
    assert.equal(await sentWatch(nonVip), 0, 'клиентът не изпраща watch без VIP')
    await shot(nonVip, 'ludo-vip-popup-desktop')
  })

  await check('[L2] „Затвори“ → затваря се; без навигация; без наблюдение', async () => {
    const url = nonVip.page.url()
    await nonVip.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(nonVip.page.url(), url)
    await nonVip.page.locator('[data-ludo-lobby="1"]').waitFor({ timeout: 5_000 })
    assert.equal(await nonVip.page.locator('[data-ludo-screen="1"]').count(), 0, 'без екран на играта')
  })

  await check('[L3] директно WS без VIP → ludo_match_watch_vip_required; без кадри', async () => {
    await ev(nonVip, `__sendLive(${JSON.stringify({ type: 'watch_ludo_match', matchId })})`)
    await wait('отказ', async () => (await received<{ code: string }>(nonVip, 'error')).some((m) => m.code === 'ludo_match_watch_vip_required'), 5_000)
    assert.equal((await received(nonVip, 'ludo_spectator_game_state')).length, 0)
    await nonVip.page.locator(POPUP).waitFor({ timeout: 5_000 })
    await nonVip.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
  })

  await check('[L4] „Вземи VIP“ → Магазин → VIP', async () => {
    await openPlaying(nonVip, matchId)
    await nonVip.page.locator(`[data-ludo-watch-match="${matchId}"]`).click()
    await nonVip.page.locator('[data-belot-spectator-vip-popup-go-to-shop="1"]').click({ timeout: 5_000 })
    await nonVip.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    await wait('магазин', async () => new URL(nonVip.page.url()).pathname === '/shop', 10_000)
    await nonVip.page.getByText('Магазин VIP').first().waitFor({ timeout: 10_000 })
  })

  await check('[L5] с VIP: „Гледай“ → играта в режим на зрител; без глас (интерфейс и токен)', async () => {
    await openPlaying(viewer, matchId)
    await viewer.page.locator(`[data-ludo-watch-match="${matchId}"]`).click()
    await wait('кадър', async () => (await received(viewer, 'ludo_spectator_game_state')).length > 0, 10_000)
    await viewer.page.locator('[data-ludo-screen="1"]').waitFor({ timeout: 10_000 })
    assert.equal(await viewer.page.locator(POPUP).count(), 0, 'без popup за VIP')
    assert.equal(await viewer.page.locator('[data-voice-game-toggle]').count(), 0, 'без гласов бутон')
    const voiceTableId = db((d) => (d.prepare("SELECT voice_table_id AS id FROM voice_tables WHERE game_id='ludo' AND status='active' LIMIT 1").get() as { id: string } | undefined)?.id ?? null)
    assert(voiceTableId, 'маса с глас')
    {
      const status = await viewer.page.evaluate(async (id) => (await fetch('/api/voice/token', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voiceTableId: id, clientInstanceId: 'ludo-spectator-probe-01' }) })).status, voiceTableId)
      assert.notEqual(status, 200, `токен за зрителя: ${status}`)
    }
    await shot(viewer, 'ludo-spectator-desktop')
  })

  await check('[L6] отнет VIP по време на наблюдение → ludo_spectator_ended (vip_required) → обратно в списъка', async () => {
    db((d) => d.prepare('DELETE FROM vip_status WHERE profile_id = ?').run(viewer.id))
    await wait('край vip_required', async () => (await received<{ reason: string }>(viewer, 'ludo_spectator_ended')).some((m) => m.reason === 'vip_required'), 25_000)
    await viewer.page.locator('[data-ludo-screen="1"]').waitFor({ state: 'detached', timeout: 5_000 })
    await viewer.page.locator('[data-ludo-lobby="1"]').waitFor({ timeout: 5_000 })
  })

  await check('[L7] mobile без VIP: popup в екрана; без хоризонтален скрол; „Затвори“; без JS грешки', async () => {
    const m = await peer('mn', MOBILE)
    await openPlaying(m, matchId)
    await m.page.locator(`[data-ludo-watch-match="${matchId}"]`).click()
    await m.page.locator(POPUP).waitFor({ timeout: 10_000 })
    assert.match(await m.page.locator(POPUP).textContent() ?? '', /Наблюдението е VIP функция/)
    const box = await m.page.locator(POPUP).boundingBox()
    assert(box && box.x >= 0 && box.x + box.width <= MOBILE.width + 1, `popup в екрана: ${JSON.stringify(box)}`)
    assert(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'без хоризонтален скрол')
    await shot(m, 'ludo-vip-popup-mobile')
    await m.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
    await m.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(await sentWatch(m), 0, 'без watch')
    const errors = [...a.errors, ...b.errors, ...nonVip.errors, ...viewer.errors, ...m.errors]
    assert.equal(errors.length, 0, errors.join('; '))
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

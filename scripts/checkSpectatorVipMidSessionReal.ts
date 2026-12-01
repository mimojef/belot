/**
 * checkSpectatorVipMidSessionReal.ts — VIP, даден ДОКАТО потребителят е в
 * сайта: „Гледай“ трябва да работи без презареждане („Свара“ и „Не се сърди
 * човече“; Белот — scripts/checkBelotSpectatorWatchVipFlow.ts [F1–F3]).
 *
 * Реален Chromium, реален компилиран клиент, изолиран backend и база
 * (svaraRealIntegrationHarness). VIP се дава/отнема директно в базата — както
 * при администратор (сървърният vipStore чете базата).
 *
 * За всяка игра (отделен потребител, една и съща страница — без презареждане):
 *  [x1] без VIP: „Гледай“ → popup „Наблюдението е VIP функция“ (Затвори/Вземи VIP); без watch
 *  [x2] VIP е даден по време на сесията → „Гледай“ → наблюдение, без popup, без презареждане
 *  [x3] отнет VIP по време на наблюдение → сървърът прекратява (vip_required)
 *  [x4] отнет VIP (клиентът още го помни като активен) → „Гледай“ → сървърът
 *       отказва → същият popup; без наблюдение
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSpectatorVipMidSessionReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1200) : String(error)}`) }
}

console.log('\ncheckSpectatorVipMidSessionReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], loads: 0 }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_|ludo_|^error$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { sessionStorage.setItem('__loads', String(Number(sessionStorage.getItem('__loads') || '0') + 1)) } catch {}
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

const DESKTOP = { width: 1366, height: 900 }
type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
const grantVip = (id: string) => {
  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
  db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
}
const revokeVip = (id: string) => db((d) => d.prepare('DELETE FROM vip_status WHERE profile_id = ?').run(id))

async function peer(tag: string, path: string, role = 'user'): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `vip-mid-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'VipMid1!x', displayName: `VM${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext({ viewport: DESKTOP })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sentCount = (p: Peer, type: string) => ev<number>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)}).length`)
const loads = (p: Peer) => ev<number>(p, `Number(sessionStorage.getItem('__loads'))`)
const POPUP = '[data-belot-spectator-vip-popup-card="1"]'

async function expectPopup(p: Peer): Promise<void> {
  await p.page.locator(POPUP).waitFor({ timeout: 10_000 })
  const text = await p.page.locator(POPUP).textContent() ?? ''
  assert.match(text, /Наблюдението е VIP функция/)
  assert.match(text, /Затвори/); assert.match(text, /Вземи VIP/)
  await p.page.locator('[data-belot-spectator-vip-popup-dismiss="1"]').click()
  await p.page.locator(POPUP).waitFor({ state: 'detached', timeout: 5_000 })
}

type GameSpec = {
  name: string; tag: string; path: string; watchType: string
  openPlaying: (p: Peer) => Promise<void>
  watchButton: (p: Peer) => ReturnType<Page['locator']>
  spectating: (p: Peer) => Promise<void>
  ended: (p: Peer) => Promise<boolean>
  notSpectating: (p: Peer) => Promise<void>
}

async function runGame(g: GameSpec): Promise<void> {
  const u = await peer(`${g.tag}u`, g.path)
  await g.openPlaying(u)
  const initialLoads = await loads(u)

  await check(`[${g.tag}1] ${g.name}: без VIP → popup „Наблюдението е VIP функция“ (Затвори/Вземи VIP); без watch`, async () => {
    await g.watchButton(u).click({ timeout: 10_000 })
    await expectPopup(u)
    assert.equal(await sentCount(u, g.watchType), 0, 'без watch')
  })

  await check(`[${g.tag}2] ${g.name}: VIP даден по време на сесията → „Гледай“ → наблюдение без popup и без презареждане`, async () => {
    grantVip(u.id)
    await g.openPlaying(u)
    await g.watchButton(u).click({ timeout: 10_000 })
    await g.spectating(u)
    assert.equal(await u.page.locator(POPUP).count(), 0, 'без popup')
    assert.equal(await sentCount(u, g.watchType), 1, 'една заявка за наблюдение')
    assert.equal(await loads(u), initialLoads, 'без презареждане')
  })

  await check(`[${g.tag}3] ${g.name}: отнет VIP по време на наблюдение → сървърът прекратява (vip_required)`, async () => {
    revokeVip(u.id)
    await wait('край vip_required', () => g.ended(u), 25_000)
    await g.notSpectating(u)
  })

  await check(`[${g.tag}4] ${g.name}: отнет VIP → „Гледай“ → същият popup; без наблюдение`, async () => {
    await g.openPlaying(u)
    await g.watchButton(u).click({ timeout: 10_000 })
    await expectPopup(u)
    await u.page.waitForTimeout(500)
    await g.notSpectating(u)
    assert.equal(await loads(u), initialLoads, 'без презареждане')
    assert.equal(u.errors.length, 0, u.errors.join('; '))
  })
  await u.context.close()
}

try {
  // ── „Не се сърди човече“ ────────────────────────────────────────────
  {
    const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
    const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
    const a = await peer('la', '/games/ludo')
    const b = await peer('lb', '/games/ludo')
    await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
    await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > 0, 10_000)
    const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
    await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
    await wait('старт', async () => (await received(a, 'ludo_game_started')).length > 0, 15_000)
    const matchId = (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId
    await runGame({
      name: 'Човече', tag: 'L', path: '/games/ludo', watchType: 'watch_ludo_match',
      openPlaying: async (p) => {
        await p.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 15_000 })
        await p.page.locator('[data-ludo-lifecycle-tab="playing"]').first().click()
        await p.page.locator(`[data-ludo-watch-match="${matchId}"]`).waitFor({ timeout: 10_000 })
      },
      watchButton: (p) => p.page.locator(`[data-ludo-watch-match="${matchId}"]`),
      spectating: async (p) => {
        await wait('кадър', async () => (await received(p, 'ludo_spectator_game_state')).length > 0, 10_000)
        await p.page.locator('[data-ludo-screen="1"]').waitFor({ timeout: 10_000 })
      },
      ended: async (p) => (await received<{ reason: string }>(p, 'ludo_spectator_ended')).some((m) => m.reason === 'vip_required'),
      notSpectating: async (p) => {
        await p.page.locator('[data-ludo-screen="1"]').waitFor({ state: 'detached', timeout: 10_000 })
      },
    })
    await a.context.close(); await b.context.close()
  }

  // ── „Свара“ ─────────────────────────────────────────────────────────
  {
    const admin = await peer('adm', '/games/svara', 'admin')
    const setting = await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status)
    assert.equal(setting, 200, 'публичен режим на „Свара“')
    await admin.context.close()
    const a = await peer('sa', '/games/svara')
    const b = await peer('sb', '/games/svara')
    for (const p of [a, b]) await p.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
    await a.page.locator('[data-svara-create-open]').first().click()
    const form = '[data-svara-create-form]'
    await a.page.locator(`${form} [name="capacity"]`).selectOption('2')
    await a.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await a.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
    await a.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
    const matchId = (await received<{ table: { matchId: string } }>(a, 'svara_table_updated')).at(-1)!.table.matchId
    await b.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
    await a.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    for (const p of [a, b]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    await runGame({
      name: 'Свара', tag: 'S', path: '/games/svara', watchType: 'watch_svara_table',
      openPlaying: async (p) => {
        await p.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
        await p.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
        await p.page.locator(`[data-svara-watch-match="${matchId}"]`).waitFor({ timeout: 10_000 })
      },
      watchButton: (p) => p.page.locator(`[data-svara-watch-match="${matchId}"]`),
      spectating: async (p) => { await p.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 }) },
      ended: async (p) => (await received<{ reason: string }>(p, 'svara_spectator_ended')).some((m) => m.reason === 'vip_required'),
      notSpectating: async (p) => { await p.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 10_000 }) },
    })
    await a.context.close(); await b.context.close()
  }
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

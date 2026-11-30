/**
 * checkSvaraCommunicationReal.ts — Етап 6: текстов и VIP гласов чат в „Свара“
 * (реален Chromium, реален компилиран клиент, изолиран backend и база —
 * svaraRealIntegrationHarness).
 *
 * LIVEKIT_* са тестови стойности към недостъпен адрес (127.0.0.1:9): проверява
 * се ИНТЕРФЕЙСЪТ и СИГНАЛИЗАЦИЯТА (резервация, presence, права, прекратяване).
 * Реален звук НЕ се проверява тук.
 *
 *  [F1] „Нова маса“: VIP → истински избор „Гласов чат“; без VIP → заключен ред (VIP);
 *       „Не се сърди човече“ — също истински избор (Етап 7)
 *  [W1] създаване с глас (desktop, тъмна): create_svara_table с voiceEnabled; в слота
 *       на чакалнята — една лента на гласа и един панел на чата
 *  [W2] mobile (светла) сяда през „+“: лента + светъл чат; съобщения в двете посоки;
 *       външен не ги вижда
 *  [W3] refresh в чакалнята: пак по един панел/лента; историята е възстановена
 *  [W4] сигнализация: „Само слушай“ → voice_presence_result ok (без реален звук)
 *  [G1] старт → игра: САМО VIP глас (бутонът в горния бар); текстов чат/бутон/брояч няма;
 *       директно изпращане към сървъра → not_member
 *  [G3] refresh в играта (mobile): един бутон за глас; текстов чат няма
 *  [R1] РЕАЛЕН рестарт на backend процеса по време на мача: същата гласова маса, без дубли,
 *       без текстов чат
 *  [G4] доброволен изход → без глас при излезлия; край на мача → гласът изчезва и
 *       при победителя; без JS грешки
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraCommunicationReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7).split(',') ?? null
async function check(label: string, run: () => Promise<void>) {
  if (only && !only.some((id) => label.startsWith(`[${id}]`))) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

console.log('\ncheckSvaraCommunicationReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_table|svara_lobby|svara_match_snapshot|table_chat|voice_/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backendOptions = { extraEnv: {
  // Само сигнализация: недостъпен LiveKit (няма мрежова заявка към реален сървър).
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} }
let backend = await startIsolatedSvaraBackend(isolated, backendOptions)
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
// Гласът — публичен режим (само в тестовата база).
db((d) => d.prepare(`INSERT INTO voice_chat_admin_changes (change_id, setting, new_value, previous_value, changed_by_profile_id, changed_at) VALUES (?, 'mode', 'public', 'off', NULL, ?)`).run(randomUUID(), new Date().toISOString()))

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; name: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, path: string, readySelector: string, vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-comm-${tag}-${randomUUID()}@example.test`
  const name = `SC${tag}${randomUUID().slice(0, 4)}`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraComm1!', displayName: name, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const id = body.session.profile.profileId
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email)) // достъп до „Свара“ (тестовата база)
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, 1_000_000))
  if (vip) {
    const until = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
  }
  const context = await browser.newContext({ viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id, name, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(readySelector)
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sent = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
/** Прозорецът „Включи се“ (общото поведение на гласовата чакалня, както в Белот) идва асинхронно — изчаква се и се затваря с „Не сега“. */
async function dismissVoicePrompt(p: Peer) {
  const notNow = p.page.locator('[data-voice-prompt-layer="1"] [data-voice-action="not-now"]')
  await notNow.first().waitFor({ timeout: 8_000 }).catch(() => {})
  if (await notNow.count() > 0) await notNow.first().click().catch(() => {})
  await p.page.locator('[data-voice-prompt-layer="1"]').waitFor({ state: 'detached', timeout: 3_000 }).catch(() => {})
}
async function sendChat(p: Peer, text: string) {
  const input = p.page.locator('[data-table-chat-panel] [data-table-chat-input]')
  await input.fill(text)
  await p.page.locator('[data-table-chat-panel] [data-table-chat-send]').click()
}
const chatHas = (p: Peer, text: string) => p.page.locator('[data-table-chat-panel] [data-table-chat-message]', { hasText: text }).count().then((n) => n > 0)
type Box = { x: number; y: number; width: number; height: number }
const intersects = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

try {
  const a = await peer('a', DESKTOP, '/games/svara', '[data-svara-lobby="1"]', true)
  const b = await peer('b', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
  const x = await peer('x', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  let matchId = ''

  await check('[F1] „Нова маса“: VIP → истински избор; без VIP → заключен ред (VIP); Човече — също (Етап 7)', async () => {
    await b.page.locator('[data-svara-create-open]').first().click()
    await b.page.locator('[data-table-create-voice="vip-required"]').waitFor({ timeout: 10_000 })
    assert.equal(await count(b, '[data-svara-create-form] [name="voiceEnabled"]'), 0, 'без VIP — не е поле')
    await b.page.locator('[data-svara-create-close]').first().click()
    const ludo = await peer('l', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]', true)
    await ludo.page.locator('[data-ludo-create-open]').first().click()
    // Етап 7: „Човече“ вече има истински избор (VIP) — без „Скоро“.
    await ludo.page.locator('[data-ludo-create-form] input[name="voiceEnabled"][data-table-create-voice="available"]').waitFor({ state: 'attached', timeout: 10_000 })
    assert.equal(await count(ludo, '[data-table-create-voice="coming-soon"]'), 0, 'Човече: без „Скоро“')
    await ludo.context.close()
    await a.page.locator('[data-svara-create-open]').first().click()
    await a.page.locator('[data-svara-create-form] input[name="voiceEnabled"][data-table-create-voice="available"]').waitFor({ state: 'attached', timeout: 10_000 })
    assert.equal(await a.page.locator('[data-svara-create-form] input[name="voiceEnabled"]').isChecked(), false, 'по подразбиране изключен')
  })

  await check('[W1] създаване с глас (desktop): voiceEnabled; в чакалнята — една лента на гласа и един чат', async () => {
    await a.page.locator('[data-svara-create-form] [name="capacity"]').selectOption('2')
    await a.page.locator('[data-svara-create-form] [name="startMode"][value="manual"]').check({ force: true })
    await a.page.locator('[data-svara-create-form] input[name="voiceEnabled"]').check({ force: true })
    await a.page.locator('[data-svara-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await a.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 10_000 }).catch(async (error) => {
      throw new Error(`${(error as Error).message.split('\n')[0]} | lobby errors: ${JSON.stringify(await received(a, 'svara_lobby_error'))} | form error: ${await a.page.locator('[data-table-create-error]').textContent().catch(() => null)} | sent: ${JSON.stringify(await sent(a, 'create_svara_table'))}`)
    })
    const created = (await sent<Record<string, unknown>>(a, 'create_svara_table')).at(-1)!
    assert.equal(created.voiceEnabled, true, 'изпратен е voiceEnabled')
    const table = (await received<{ table: { matchId: string; voiceTableId?: string; voiceChat?: boolean } }>(a, 'svara_table_updated')).at(-1)!.table
    assert(table.voiceChat === true && typeof table.voiceTableId === 'string', JSON.stringify(table))
    matchId = table.matchId
    await a.page.locator('[data-table-waiting-communication] [data-voice-waiting-strip] .pvs').waitFor({ timeout: 10_000 })
    await a.page.locator('[data-table-waiting-communication] [data-table-chat-panel]').waitFor({ timeout: 10_000 })
    assert.equal(await count(a, '[data-voice-waiting-strip] .pvs'), 1)
    assert.equal(await count(a, '[data-table-chat-panel]'), 1)
    assert.equal(await count(a, '[data-table-chat-panel].tcp--dark'), 1, 'тъмна тема на desktop')
  })

  await check('[W2] mobile сяда: лента + светъл чат; съобщения в двете посоки; външният не ги вижда', async () => {
    await b.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
    await b.page.locator('[data-table-waiting-communication] [data-table-chat-panel]').waitFor({ timeout: 10_000 })
    await dismissVoicePrompt(b)
    assert.equal(await count(b, '[data-table-chat-panel].tcp--light'), 1, 'светла тема на телефона')
    assert.equal(await count(b, '[data-voice-waiting-strip] .pvs'), 1, 'лентата на гласа и при B')
    await dismissVoicePrompt(a)
    await sendChat(a, 'Здравей от A')
    await wait('B вижда A', () => chatHas(b, 'Здравей от A'), 10_000)
    await sendChat(b, 'Здрасти, A')
    await wait('A вижда B', () => chatHas(a, 'Здрасти, A'), 10_000)
    assert.equal((await received(x, 'table_chat_message')).length, 0, 'външният не получава')
    const overflow = await b.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    assert.equal(overflow, false, 'без хоризонтален скрол на телефона')
  })

  await check('[W3] refresh в чакалнята: по един панел/лента; историята е възстановена', async () => {
    await a.page.reload({ waitUntil: 'domcontentloaded' })
    await a.page.locator('[data-table-waiting-communication] [data-table-chat-panel]').waitFor({ timeout: 15_000 })
    await wait('история след refresh', () => chatHas(a, 'Здрасти, A'), 10_000)
    await dismissVoicePrompt(a)
    assert.equal(await count(a, '[data-table-chat-panel]'), 1, 'един чат')
    assert.equal(await count(a, '[data-voice-waiting-strip] .pvs'), 1, 'една лента')
  })

  await check('[W4] сигнализация: „Само слушай“ → voice_presence_result ok (без реален звук)', async () => {
    await a.page.locator('[data-voice-waiting-strip] .pvs').click()
    const listen = a.page.locator('[data-voice-panel-layer="1"] [data-voice-action="join-listen"]')
    await listen.first().click({ timeout: 10_000 }).catch(async (error) => {
      const panel = await a.page.locator('[data-voice-panel-layer="1"]').textContent().catch(() => null)
      throw new Error(`${(error as Error).message.replace(/\s+/g, ' ').slice(0, 1200)} | panel: ${panel?.replace(/\s+/g, ' ').slice(0, 300)} | voice frames: ${JSON.stringify(await ev(a, `__w.received.filter((m) => m.type.startsWith('voice_'))`)).slice(0, 600)}`)
    })
    await wait('presence ok', async () => (await received<{ ok: boolean }>(a, 'voice_presence_result')).some((m) => m.ok === true), 15_000)
    // Затваряне на панела — клик във фона (ъгъла на екрана, извън панела).
    await a.page.mouse.click(5, 5)
    await a.page.locator('[data-voice-panel-layer="1"]').waitFor({ state: 'detached', timeout: 5_000 })
  })

  await check('[G1] старт → игра: САМО глас (бутонът в горния бар); текстов чат няма; сървърът отказва изпращане', async () => {
    await a.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    for (const p of [a, b]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    for (const p of [a, b]) {
      await p.page.locator('[data-voice-game-anchor] [data-voice-game-toggle]').waitFor({ timeout: 10_000 })
      await p.page.waitForTimeout(800) // няколко прерисувания
      assert.equal(await count(p, '[data-voice-game-toggle]'), 1, 'един бутон за глас')
      assert.equal(await count(p, '[data-table-chat-panel], [data-table-chat-toggle], [data-table-chat-unread]'), 0, 'без текстов чат/бутон/брояч в играта')
      const bar = (await p.page.locator('[data-svara-top-bar]').boundingBox())!
      const box = (await p.page.locator('[data-voice-game-toggle]').boundingBox())!
      assert(box.y >= bar.y - 1 && box.y + box.height <= bar.y + bar.height + 1, 'гласовият бутон е в горния бар')
    }
    // Сървърът (не само скритият интерфейс): директно изпращане след старта → not_member.
    const requestId = randomUUID()
    await a.page.evaluate(`__w.sockets.findLast((s) => s.readyState === 1).send(JSON.stringify(${JSON.stringify({ type: 'send_table_chat_message', gameId: 'svara', tableId: matchId, body: 'в играта', requestId })}))`)
    await wait('отказ', async () => (await received<{ requestId?: string }>(a, 'table_chat_error')).some((m) => m.requestId === requestId), 10_000)
    const refusal = (await received<{ requestId?: string; code: string }>(a, 'table_chat_error')).find((m) => m.requestId === requestId)!
    assert.equal(refusal.code, 'not_member', 'сървърът отказва текстов чат в играта')
    await b.page.waitForTimeout(500)
    assert(!(await received<{ body: string }>(b, 'table_chat_message')).some((m) => m.body === 'в играта'), 'никой не получава')
  })

  await check('[G3] refresh в играта (mobile): един бутон за глас; текстов чат няма и след refresh', async () => {
    await b.page.reload({ waitUntil: 'domcontentloaded' })
    await b.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    await b.page.locator('[data-voice-game-anchor] [data-voice-game-toggle]').waitFor({ timeout: 10_000 })
    await b.page.waitForTimeout(1_500)
    assert.equal(await count(b, '[data-voice-game-toggle]'), 1)
    assert.equal(await count(b, '[data-table-chat-panel], [data-table-chat-toggle]'), 0, 'без текстов чат след refresh')
  })

  await check('[R1] реален рестарт на сървъра по време на мача: същата гласова маса, без дубли, без текстов чат', async () => {
    const before = (await received<{ table: { voiceTableId?: string } }>(a, 'svara_table_updated')).at(-1)!.table.voiceTableId
    assert(typeof before === 'string', 'гласовата маса преди рестарта')
    await backend.stop()
    backend = await startIsolatedSvaraBackend(isolated, backendOptions)
    for (const p of [a, b]) {
      await wait('нова връзка', async () => await p.page.evaluate('__w.sockets.at(-1)?.readyState === 1') as boolean, 40_000)
      await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 30_000 })
      await p.page.locator('[data-voice-game-anchor] [data-voice-game-toggle]').waitFor({ timeout: 20_000 })
      await p.page.waitForTimeout(1_000)
      assert.equal(await count(p, '[data-voice-game-toggle]'), 1, 'един бутон за глас след рестарта')
      assert.equal(await count(p, '[data-table-chat-panel], [data-table-chat-toggle]'), 0, 'без текстов чат след рестарта')
    }
    const active = db((d) => d.prepare("SELECT voice_table_id AS id FROM voice_tables WHERE game_id = 'svara' AND status = 'active'").all() as Array<{ id: string }>)
    assert(active.length === 1 && active[0]!.id === before, `същата гласова маса: ${JSON.stringify(active)} / ${before}`)
  })

  await check('[G4] изход → без глас при излезлия; край на мача → без глас и при победителя; без JS грешки', async () => {
    await b.page.locator('[data-svara-table-leave]').click()
    await b.page.locator('[data-svara-exit-confirm]').click({ timeout: 5_000 })
    await wait('B без бутон за глас', async () => (await count(b, '[data-voice-game-toggle]')) === 0, 15_000)
    await wait('A без бутон за глас (мачът приключи)', async () => (await count(a, '[data-voice-game-toggle]')) === 0, 30_000)
    const finished = (await received<{ table: { phase: string; voiceTableId?: string } }>(a, 'svara_table_updated')).at(-1)!.table
    assert.equal(finished.phase, 'finished')
    assert.equal(finished.voiceTableId, undefined, 'без гласова маса при приключил мач')
    assert.equal(a.errors.length + b.errors.length + x.errors.length, 0, [...a.errors, ...b.errors, ...x.errors].join('; '))
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

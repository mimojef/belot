/**
 * checkLudoCommunicationReal.ts — Етап 7: текстов чат в чакалнята и VIP гласов
 * чат в „Не се сърди човече“ (реален Chromium, реален компилиран клиент,
 * изолиран backend и база — svaraRealIntegrationHarness).
 *
 * LIVEKIT_* са тестови стойности към недостъпен адрес (127.0.0.1:9): проверява
 * се ИНТЕРФЕЙСЪТ и СИГНАЛИЗАЦИЯТА (резервация, presence, права, прекратяване).
 * Реален звук НЕ се проверява тук.
 *
 *  [F1] „Нова маса“: VIP → истински избор „Гласов чат“ (без „Скоро“); без VIP → заключен ред (VIP)
 *  [W1] създаване с глас (desktop, тъмна): create_ludo_room с voiceEnabled; в чакалнята —
 *       една лента на гласа и един панел на чата; знак „Гласов чат“ в списъка
 *  [W2] mobile (светла) сяда през „+“: лента + светъл чат; съобщения в двете посоки;
 *       външен не ги вижда
 *  [W3] refresh в чакалнята: по един панел/лента; историята е възстановена
 *  [W4] сигнализация: „Само слушай“ → voice_presence_result ok (без реален звук)
 *  [G1] старт → игра: САМО глас (бутонът в долната лента, не върху дъската/зара);
 *       текстов чат/бутон/брояч няма; директно изпращане → not_member
 *  [G2] refresh в играта (mobile): един бутон за глас; текстов чат няма
 *  [G3] изход (forfeit) → без глас при излезлия; край на мача → без глас и при
 *       победителя; без JS грешки
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoCommunicationReal.ts [--skip-build]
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
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

console.log('\ncheckLudoCommunicationReal\n')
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
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_room|ludo_game|ludo_match|table_chat|voice_|^error$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Само сигнализация: недостъпен LiveKit (няма мрежова заявка към реален сървър).
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
// Гласът — публичен режим (само в тестовата база).
db((d) => d.prepare(`INSERT INTO voice_chat_admin_changes (change_id, setting, new_value, previous_value, changed_by_profile_id, changed_at) VALUES (?, 'mode', 'public', 'off', NULL, ?)`).run(randomUUID(), new Date().toISOString()))

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `ludo-comm-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'LudoComm1!', displayName: `LC${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const id = body.session.profile.profileId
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
  const p: Peer = { id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-ludo-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sent = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
/** Прозорецът „Включи се“ (общото поведение на гласовата чакалня) идва асинхронно — затваря се с „Не сега“. */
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

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = String(rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount)
  const a = await peer('a', DESKTOP, true)
  const b = await peer('b', MOBILE)
  const x = await peer('x', DESKTOP)
  let roomId = ''
  let matchId = ''
  const form = '[data-ludo-create-form]'

  await check('[F1] „Нова маса“: VIP → истински избор „Гласов чат“ (без „Скоро“); без VIP → заключен ред (VIP)', async () => {
    await b.page.locator('[data-ludo-create-open]').first().click()
    await b.page.locator(`${form} [data-table-create-voice="vip-required"]`).waitFor({ timeout: 10_000 })
    assert.equal(await count(b, `${form} [name="voiceEnabled"]`), 0, 'без VIP — не е поле')
    assert.equal(await count(b, '[data-table-create-voice="coming-soon"]'), 0, 'без „Скоро“')
    await b.page.locator('[data-ludo-create-close]').first().click()
    await a.page.locator('[data-ludo-create-open]').first().click()
    await a.page.locator(`${form} input[name="voiceEnabled"][data-table-create-voice="available"]`).waitFor({ state: 'attached', timeout: 10_000 })
    assert.equal(await a.page.locator(`${form} input[name="voiceEnabled"]`).isChecked(), false, 'по подразбиране изключен')
    assert.equal(await count(a, '[data-table-create-voice="coming-soon"]'), 0, 'без „Скоро“')
  })

  await check('[W1] създаване с глас (desktop): voiceEnabled; в чакалнята — една лента на гласа и един чат; знак в списъка', async () => {
    await a.page.locator(`${form} [name="stake"]`).selectOption(stake)
    await a.page.locator(`${form} [name="playerCount"]`).selectOption('2')
    await a.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await a.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
    await a.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
    await a.page.locator('[data-ludo-waiting="1"]').waitFor({ timeout: 10_000 }).catch(async (error) => {
      throw new Error(`${(error as Error).message.split('\n')[0]} | errors: ${JSON.stringify(await received(a, 'error'))} | form error: ${await a.page.locator('[data-table-create-error]').textContent().catch(() => null)}`)
    })
    const created = (await sent<Record<string, unknown>>(a, 'create_ludo_room')).at(-1)!
    assert.equal(created.voiceEnabled, true, 'изпратен е voiceEnabled')
    const room = (await received<{ room: { id: string; voiceTableId?: string; voiceChat?: boolean } }>(a, 'ludo_room_updated')).at(-1)!.room
    assert(room.voiceChat === true && typeof room.voiceTableId === 'string', JSON.stringify(room))
    roomId = room.id
    await a.page.locator('[data-table-waiting-communication] [data-voice-waiting-strip] .pvs').waitFor({ timeout: 10_000 })
    await a.page.locator('[data-table-waiting-communication] [data-table-chat-panel]').waitFor({ timeout: 10_000 })
    assert.equal(await count(a, '[data-voice-waiting-strip] .pvs'), 1)
    assert.equal(await count(a, '[data-table-chat-panel]'), 1)
    assert.equal(await count(a, '[data-table-chat-panel].tcp--dark'), 1, 'тъмна тема на desktop')
    // Външният вижда само знака в списъка — без гласовата маса.
    await wait('X вижда стаята', async () => (await count(x, `[data-ludo-room-join="${roomId}"]`)) > 0, 10_000)
    const listed = await x.page.evaluate(`(() => { const rooms = __w.received.filter((m) => m.type === 'ludo_room_updated'); return rooms.length })()`) as number
    assert.equal(listed, 0, 'външният не получава ludo_room_updated')
    assert((await x.page.locator('[data-ludo-voice-badge]').count()) > 0, 'знак „Гласов чат“ в списъка')
  })

  await check('[W2] mobile сяда: лента + светъл чат; съобщения в двете посоки; външният не ги вижда', async () => {
    await b.page.locator(`[data-ludo-room-join="${roomId}"]`).first().click({ timeout: 10_000 })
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
    await sendChat(a, 'след refresh')
    await wait('B вижда съобщението след refresh на A', () => chatHas(b, 'след refresh'), 10_000)
  })

  await check('[W4] сигнализация: „Само слушай“ → voice_presence_result ok (без реален звук)', async () => {
    await a.page.locator('[data-voice-waiting-strip] .pvs').click()
    const listen = a.page.locator('[data-voice-panel-layer="1"] [data-voice-action="join-listen"]')
    await listen.first().click({ timeout: 10_000 })
    await wait('presence ok', async () => (await received<{ ok: boolean }>(a, 'voice_presence_result')).some((m) => m.ok === true), 15_000)
    await a.page.mouse.click(5, 5)
    await a.page.locator('[data-voice-panel-layer="1"]').waitFor({ state: 'detached', timeout: 5_000 })
  })

  await check('[G1] старт → игра: САМО глас (долната лента, не върху дъската); текстов чат няма; сървърът отказва', async () => {
    await a.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    for (const p of [a, b]) await p.page.locator('[data-ludo-overlay-root="1"] [data-ludo-bottom-bar="1"]').waitFor({ timeout: 20_000 })
    const started = (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)
    matchId = started?.snapshot.matchId ?? (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_state')).at(-1)!.snapshot.matchId
    for (const p of [a, b]) {
      await p.page.locator('[data-ludo-bottom-bar] [data-voice-game-anchor] [data-voice-game-toggle]').waitFor({ timeout: 10_000 })
      await p.page.waitForTimeout(800) // няколко прерисувания
      assert.equal(await count(p, '[data-voice-game-toggle]'), 1, 'един бутон за глас')
      assert.equal(await count(p, '[data-table-chat-panel], [data-table-chat-toggle], [data-table-chat-unread]'), 0, 'без текстов чат/бутон/брояч в играта')
      const bar = (await p.page.locator('[data-ludo-bottom-bar="1"]').boundingBox())!
      const box = (await p.page.locator('[data-voice-game-toggle]').boundingBox())!
      assert(box.y >= bar.y - 1 && box.y + box.height <= bar.y + bar.height + 1, 'гласовият бутон е в долната лента (не върху дъската/зара)')
      const overflow = await p.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
      assert.equal(overflow, false, 'без хоризонтален скрол')
    }
    const requestId = randomUUID()
    await a.page.evaluate(`__w.sockets.findLast((s) => s.readyState === 1).send(JSON.stringify(${JSON.stringify({ type: 'send_table_chat_message', gameId: 'ludo', tableId: roomId, body: 'в играта', requestId })}))`)
    await wait('отказ', async () => (await received<{ requestId?: string }>(a, 'table_chat_error')).some((m) => m.requestId === requestId), 10_000)
    const refusal = (await received<{ requestId?: string; code: string }>(a, 'table_chat_error')).find((m) => m.requestId === requestId)!
    assert.equal(refusal.code, 'not_member', 'сървърът отказва текстов чат в играта')
    await b.page.waitForTimeout(500)
    assert(!(await received<{ body: string }>(b, 'table_chat_message')).some((m) => m.body === 'в играта'), 'никой не получава')
    const voiceTables = db((d) => d.prepare("SELECT voice_table_id AS id, phase FROM voice_tables WHERE game_id = 'ludo' AND status = 'active'").all() as Array<{ id: string; phase: string }>)
    assert(voiceTables.length === 1 && voiceTables[0]!.phase === 'in_game', `една гласова маса в мача: ${JSON.stringify(voiceTables)}`)
  })

  await check('[G2] refresh в играта (mobile): един бутон за глас; текстов чат няма и след refresh', async () => {
    await b.page.reload({ waitUntil: 'domcontentloaded' })
    await b.page.locator('[data-ludo-overlay-root="1"] [data-ludo-bottom-bar="1"]').waitFor({ timeout: 20_000 })
    await b.page.locator('[data-ludo-bottom-bar] [data-voice-game-anchor] [data-voice-game-toggle]').waitFor({ timeout: 10_000 })
    await b.page.waitForTimeout(1_500)
    assert.equal(await count(b, '[data-voice-game-toggle]'), 1)
    assert.equal(await count(b, '[data-table-chat-panel], [data-table-chat-toggle]'), 0, 'без текстов чат след refresh')
  })

  await check('[G3] изход → без глас при излезлия; край на мача → без глас и при победителя; без JS грешки', async () => {
    // След refresh ботът може да е поел хода (обичайното поведение на играта) — прозорецът се затваря.
    const takeover = b.page.locator('[data-ludo-bot-takeover-dismiss]')
    if (await takeover.count() > 0) await takeover.first().click().catch(() => {})
    await b.page.locator('[data-ludo-bot-takeover-backdrop]').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {})
    await b.page.locator('[data-ludo-exit-button="1"]').click()
    await b.page.locator('[data-ludo-exit-confirm-submit="1"]').click({ timeout: 5_000 })
    await wait('B без бутон за глас', async () => (await count(b, '[data-voice-game-toggle]')) === 0, 15_000)
    await wait('A без бутон за глас (мачът приключи)', async () => (await count(a, '[data-voice-game-toggle]')) === 0, 30_000)
    const last = (await received<{ snapshot: { matchId: string; state: { status: string } }; voiceTableId?: string }>(a, 'ludo_game_state')).filter((m) => m.snapshot.matchId === matchId).at(-1)!
    assert.equal(last.snapshot.state.status, 'finished')
    assert.equal(last.voiceTableId, undefined, 'без гласова маса при приключил мач')
    const active = db((d) => (d.prepare("SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'ludo' AND status = 'active'").get() as { n: number }).n)
    assert.equal(active, 0, 'слотът е освободен')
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

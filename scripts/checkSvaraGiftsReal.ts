/**
 * checkSvaraGiftsReal.ts — подаръци в играта на „Свара“ (като „Не се сърди
 * човече“): реален Chromium, реален компилиран клиент, изолиран backend и
 * база (svaraRealIntegrationHarness) — финансовите проверки са САМО в тази
 * изолирана база. Обикновени потребители в публичен режим на „Свара“.
 *
 *  [G1] гласова маса (3 места, desktop/mobile): иконата за подарък до чуждите
 *       карета, никога до собственото; зрителят (VIP) — без икони
 *  [G2] клик → общият прозорец за избор (каталог, баланс); скъп подарък — недостъпен
 *  [G3] изпращане → правилен получател, context 'svara', roomId = мача; удържане
 *       точно на цената от изпращача, получателят без промяна на баланса
 *  [G4] получаване: полет + подаръкът върху аватара на получателя при всички
 *       участници и при зрителя; иконата не отваря профила
 *  [G5] двойно натискане (два клика) и повторена заявка със същия requestId →
 *       една транзакция, едно удържане, без втори полет
 *  [G6] недостатъчен баланс (директна заявка) → отказ, без транзакция
 *  [G7] зрител (директна заявка) → отказ; към себе си / не-участник → отказ
 *  [G8] reconnect (презареждане) → подаръкът е отново върху аватара, без полет
 *  [G9] напуснал играч → без икона за него; директна заявка към него → отказ
 *  [G10] маси с 2 и 4 места (обикновени): иконите (1 / 3) и изпращане
 *  [G11] иконите не застъпват карти, залози, баланс, бутони и таймера (2/3/4, desktop/mobile)
 *  [G12] играта продължава нормално след подарък (команда на играч е приета); без JS грешки
 *  [G13] приключил мач → отказ
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraGiftsReal.ts [--skip-build]
 *   SHOT_DIR=... — снимки на масите (desktop/mobile, 2/3/4 места).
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

console.log('\ncheckSvaraGiftsReal\n')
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
// Каталог само в изолираната база: евтин и недостъпно скъп подарък.
const CHEAP_ID = `svara-gift-cheap-${randomUUID().slice(0, 8)}`, PRICEY_ID = `svara-gift-pricey-${randomUUID().slice(0, 8)}`
const CHEAP_PRICE = 50, PRICEY_PRICE = 9_000_000, START_BALANCE = 1_000_000
const GIFT_IMAGE = '/images/belot/belot-spectator-viewer.webp'
db((d) => {
  const insert = d.prepare('INSERT INTO gift_items (gift_item_id, name, image_url, price, is_active, sort_order) VALUES (?, ?, ?, ?, 1, ?)')
  insert.run(CHEAP_ID, 'Роза СВ', GIFT_IMAGE, CHEAP_PRICE, 1)
  insert.run(PRICEY_ID, 'Диамант СВ', GIFT_IMAGE, PRICEY_PRICE, 2)
})

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { tag: string; id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, role = 'user', vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-gift-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraGift1!', displayName: `SG${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, START_BALANCE))
  if (vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext(viewport.width < 500 ? { viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.waitForSelector('[data-svara-lobby="1"]', { timeout: 20_000 })
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const balance = (id: string) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id=?').get(id) as { b: number }).b)
const giftRows = (matchId: string) => db((d) => d.prepare("SELECT sender_profile_id AS sender, recipient_profile_id AS recipient, charged_price AS price, context, room_id AS roomId, request_id AS requestId FROM gift_item_transactions WHERE room_id=? ORDER BY created_at").all(matchId) as Array<{ sender: string; recipient: string; price: number; context: string; roomId: string; requestId: string }>)
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
async function dismissVoicePrompt(p: Peer) {
  const notNow = p.page.locator('[data-voice-prompt-layer="1"] [data-voice-action="not-now"]')
  await notNow.first().waitFor({ timeout: 6_000 }).catch(() => {})
  if (await notNow.count() > 0) await notNow.first().click().catch(() => {})
}
/** Маса с N места: създателят + останалите сядат; 30 s за ход (мачът да не свърши, докато проверяваме). */
async function startTable(owner: Peer, joiners: Peer[], voice: boolean): Promise<string> {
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
  await owner.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of [owner, ...joiners]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  return matchId
}
const iconsOf = (p: Peer) => ev<string[]>(p, `[...document.querySelectorAll('[data-svara-gift-icon]')].filter((el) => el.getBoundingClientRect().width > 0).map((el) => el.dataset.svaraGiftIcon)`)
const overlayOn = (p: Peer, playerId: string) => ev<string | null>(p, `(() => { const seat = document.querySelector('[data-svara-scene-profile="${playerId}"]'); const slot = seat && seat.querySelector('[data-svara-belot-seat-gift-overlay]'); const img = slot && slot.querySelector('img'); return slot && img && getComputedStyle(slot).display !== 'none' && slot.dataset.svaraGiftTransactionId ? img.getAttribute('src') : null })()`)
async function sendDirect(p: Peer, matchId: string, recipientProfileId: string, giftItemId: string, requestId = randomUUID()) {
  type Result = { requestId: string; ok: boolean; message?: string; isReplay?: boolean }
  // Само НОВИЯТ отговор (повторената заявка има същия requestId като предишна).
  const before = (await received<Result>(p, 'svara_gift_send_result')).length
  await ev(p, `__sendLive(${JSON.stringify({ type: 'send_svara_gift', matchId, recipientProfileId, giftItemId, requestId })})`)
  await wait('gift result', async () => (await received<Result>(p, 'svara_gift_send_result')).slice(before).some((m) => m.requestId === requestId), 8_000)
  return (await received<Result>(p, 'svara_gift_send_result')).slice(before).find((m) => m.requestId === requestId)!
}
/** Застъпване на иконите с картите, залозите, баланса, бутоните, таймерите и другите карета. */
const overlapReport = (p: Peer) => ev<string[]>(p, `(() => {
  const r = (el) => el.getBoundingClientRect()
  const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1
  const icons = [...document.querySelectorAll('[data-svara-gift-icon]')].filter((el) => r(el).width > 0)
  const selectors = ['[data-svara-seat-total]', '[data-svara-seat-bet]', '[data-svara-action-button]', '[data-svara-action-bar] button', '[data-svara-belot-seat-profile-card]', '[data-svara-dealer-badge]', '[data-svara-absence-timer]', '[data-svara-sprite]', '[data-svara-card-seat]', '[data-svara-pot-chips]', '[data-svara-scene-status]', '[data-svara-top-icon]', '[data-svara-spectator-viewers] button']
  const out = []
  // Само реално закриване: в центъра на пресичането иконата е над елемента И
  // елементът се вижда там (над собственото каре — картите зад карето не се броят).
  // Редът на рисуване — elementsFromPoint при временно включени pointer-events.
  const probe = document.createElement('style')
  probe.textContent = '* { pointer-events: auto !important; }'
  document.head.appendChild(probe)
  for (const icon of icons) for (const sel of selectors) for (const el of document.querySelectorAll(sel)) {
    if (el === icon || icon.contains(el) || el.contains(icon) || r(el).width === 0 || getComputedStyle(el).visibility === 'hidden') continue
    const a = r(icon), b = r(el)
    if (!hit(a, b)) continue
    const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2, y = (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2
    const stack = document.elementsFromPoint(x, y)
    const at = (node) => stack.findIndex((s) => s === node || node.contains(s))
    const card = icon.closest('[data-svara-belot-seat-profile-card]')
    const iconAt = at(icon), elAt = at(el), cardAt = card ? stack.indexOf(card) : -1
    const elVisible = elAt !== -1 && (cardAt === -1 || elAt < cardAt)
    if (iconAt !== -1 && elVisible && iconAt < elAt) out.push(icon.dataset.svaraGiftIcon.slice(0, 6) + ' × ' + sel)
  }
  probe.remove()
  const vw = innerWidth, vh = innerHeight
  for (const icon of icons) { const b = r(icon); if (b.left < 0 || b.top < 0 || b.right > vw || b.bottom > vh) out.push(icon.dataset.svaraGiftIcon.slice(0, 6) + ' извън екрана') }
  return out
})()`)

try {
  const admin = await peer('adm', DESKTOP, 'admin')
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()

  // Гласова маса с 3 места: A (VIP, desktop), B (mobile), C (desktop); зрители V (desktop) и VM (mobile).
  const A = await peer('a', DESKTOP, 'user', true), B = await peer('b', MOBILE), C = await peer('c', DESKTOP)
  const V = await peer('v', DESKTOP, 'user', true), VM = await peer('vm', MOBILE, 'user', true)
  const matchId = await startTable(A, [B, C], true)
  for (const viewer of [V, VM]) {
    await viewer.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await viewer.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
  }
  await A.page.waitForTimeout(1_500)

  await check('[G1] иконите: до чуждите карета (desktop/mobile), никога до собственото; зрителите — без икони', async () => {
    await wait('иконите при A', async () => (await iconsOf(A)).length === 2, 10_000)
    assert.deepEqual((await iconsOf(A)).sort(), [B.id, C.id].sort())
    await wait('иконите при B (mobile)', async () => (await iconsOf(B)).length === 2, 10_000)
    assert.deepEqual((await iconsOf(B)).sort(), [A.id, C.id].sort())
    assert.deepEqual((await iconsOf(C)).sort(), [A.id, B.id].sort())
    assert.equal((await iconsOf(V)).length, 0, 'зрител desktop — без икони')
    assert.equal((await iconsOf(VM)).length, 0, 'зрител mobile — без икони')
    await shot(A, 'svara3-desktop'); await shot(B, 'svara3-mobile'); await shot(V, 'svara3-spectator')
  })

  const balanceA0 = balance(A.id), balanceB0 = balance(B.id)
  await check('[G2] клик → общият прозорец за избор (каталог, баланс); скъп подарък — недостъпен; без профил', async () => {
    await A.page.locator(`[data-svara-gift-icon="${B.id}"]`).click()
    const modal = A.page.locator('[data-svara-gift-modal-host="1"]')
    await modal.locator(`[data-gift-picker-pick="${CHEAP_ID}"]`).waitFor({ timeout: 10_000 })
    const text = await modal.textContent() ?? ''
    assert.match(text, /Роза СВ/); assert.match(text, /Диамант СВ/)
    assert.match(text, new RegExp(`${balanceA0}`), 'балансът в прозореца')
    // Недостъпният (недостатъчен баланс) е само изглед — без действие за избор.
    assert.equal(await modal.locator(`[data-gift-picker-pick="${PRICEY_ID}"]`).count(), 0, 'скъпият е недостъпен')
    assert.equal(await A.page.locator('[data-profile-popup], [data-player-profile-popup="1"]').count(), 0, 'иконата не отваря профила')
    await shot(A, 'svara3-picker-desktop')
  })

  await check('[G3]+[G5] изпращане (двоен клик) → един подарък към B; context svara, roomId = мача; удържане точно веднъж', async () => {
    const pick = A.page.locator(`[data-svara-gift-modal-host="1"] [data-gift-picker-pick="${CHEAP_ID}"]`)
    await pick.dblclick()
    await A.page.locator('[data-svara-gift-modal-host="1"]').waitFor({ state: 'detached', timeout: 10_000 })
    await wait('транзакция', () => giftRows(matchId).length >= 1, 5_000)
    await A.page.waitForTimeout(800)
    const rows = giftRows(matchId)
    assert.equal(rows.length, 1, `една транзакция: ${JSON.stringify(rows)}`)
    assert.deepEqual({ sender: rows[0]!.sender, recipient: rows[0]!.recipient, price: rows[0]!.price, context: rows[0]!.context, roomId: rows[0]!.roomId },
      { sender: A.id, recipient: B.id, price: CHEAP_PRICE, context: 'svara', roomId: matchId })
    assert.equal(balance(A.id), balanceA0 - CHEAP_PRICE, 'удържане от изпращача')
    assert.equal(balance(B.id), balanceB0, 'получателят без промяна')
    assert.equal((await ev<Array<{ type: string }>>(A, '__w.sent')).filter((m) => m.type === 'send_svara_gift').length, 1, 'една заявка от прозореца')
  })

  await check('[G4] получаване: полет + подаръкът върху аватара на B при A, B, C и зрителите', async () => {
    for (const p of [A, B, C, V, VM]) await wait(`подаръкът при ${p.tag}`, async () => (await overlayOn(p, B.id)) === GIFT_IMAGE, 8_000)
    for (const p of [A, B, C, V, VM]) assert.equal((await received(p, 'svara_gift_sent')).length, 1, `едно събитие при ${p.tag}`)
    for (const p of [A, C, V]) assert.equal(await overlayOn(p, C.id), null, 'само върху получателя')
    await shot(A, 'svara3-received-desktop'); await shot(B, 'svara3-received-mobile'); await shot(VM, 'svara3-received-spectator-mobile')
  })

  await check('[G5b] повторена заявка със същия requestId → успех (повтор), без второ удържане и без второ събитие', async () => {
    const requestId = giftRows(matchId)[0]!.requestId
    const before = balance(A.id)
    const result = await sendDirect(A, matchId, B.id, CHEAP_ID, requestId)
    assert.equal(result.ok, true); assert.equal(result.isReplay, true)
    await A.page.waitForTimeout(600)
    assert.equal(giftRows(matchId).length, 1); assert.equal(balance(A.id), before)
    assert.equal((await received(C, 'svara_gift_sent')).length, 1, 'без второ събитие')
  })

  await check('[G6] недостатъчен баланс (директна заявка) → отказ, без транзакция и удържане', async () => {
    const before = balance(C.id)
    const result = await sendDirect(C, matchId, A.id, PRICEY_ID)
    assert.equal(result.ok, false); assert.ok(result.message)
    assert.equal(giftRows(matchId).length, 1); assert.equal(balance(C.id), before)
  })

  await check('[G7] зрител → отказ; към себе си → отказ; към не-участник → отказ', async () => {
    const before = balance(V.id)
    const spectator = await sendDirect(V, matchId, A.id, CHEAP_ID)
    assert.equal(spectator.ok, false); assert.match(spectator.message ?? '', /Не участваш/)
    const self = await sendDirect(A, matchId, A.id, CHEAP_ID)
    assert.equal(self.ok, false)
    const outsider = await sendDirect(A, matchId, V.id, CHEAP_ID)
    assert.equal(outsider.ok, false)
    assert.equal(giftRows(matchId).length, 1); assert.equal(balance(V.id), before)
  })

  await check('[G8] reconnect (B презарежда) → подаръкът отново върху аватара, без полет', async () => {
    await B.page.reload({ waitUntil: 'domcontentloaded' })
    await B.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    await wait('активните подаръци', async () => (await received(B, 'svara_active_gifts')).length > 0, 10_000)
    await wait('подаръкът при B след презареждане', async () => (await overlayOn(B, B.id)) === GIFT_IMAGE, 8_000)
    assert.equal(await B.page.locator('[data-svara-gift-flight-layer] img').count(), 0, 'без полет')
  })

  await check('[G14] цял екран: прозорецът за избор е в масата (видим), затваря се без изпращане', async () => {
    await A.page.locator('[data-svara-top-icon="fullscreen"]').click()
    await wait('цял екран', async () => await ev<boolean>(A, `document.fullscreenElement !== null && document.fullscreenElement.matches('[data-svara-table]')`), 5_000)
    await A.page.locator(`[data-svara-gift-icon="${C.id}"]`).click()
    const modal = A.page.locator('[data-svara-gift-modal-host="1"]')
    await modal.locator(`[data-gift-picker-pick="${CHEAP_ID}"]`).waitFor({ timeout: 10_000 })
    assert.equal(await ev<boolean>(A, `document.fullscreenElement.contains(document.querySelector('[data-svara-gift-modal-host="1"]'))`), true, 'в елемента на цял екран')
    await shot(A, 'svara3-picker-fullscreen')
    await modal.locator('[data-gift-picker-close="1"]').click()
    await modal.waitFor({ state: 'detached', timeout: 5_000 })
    assert.equal(giftRows(matchId).length, 1, 'без изпращане')
    await ev(A, 'document.exitFullscreen()')
    await wait('изход от цял екран', async () => await ev<boolean>(A, 'document.fullscreenElement === null'), 5_000)
  })

  await check('[G12] играта продължава: команда на играч след подарък е приета; без JS грешки', async () => {
    type Snap = { matchId: string; revision: number; seats: Array<{ playerId: string; isToAct: boolean }>; you: { looked: boolean } }
    const snapshotOf = async (p: Peer) => (await received<Snap>(p, 'svara_match_snapshot')).filter((s) => s.matchId === matchId).at(-1)!
    // Играчът на ход прави „Виж“ (собствените карти) — обикновена игрова команда след подаръка.
    await wait('играч на ход', async () => (await snapshotOf(A)).seats.some((seat) => seat.isToAct && [A.id, B.id, C.id].includes(seat.playerId)), 15_000)
    const toActId = (await snapshotOf(A)).seats.find((seat) => seat.isToAct)!.playerId
    const target = [A, B, C].find((p) => p.id === toActId)!
    const last = await snapshotOf(target)
    const commandId = randomUUID()
    const command = last.you.looked ? { type: 'act', action: { kind: 'call' } } : { type: 'look' }
    await ev(target, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId, expectedRevision: last.revision, command })})`)
    await wait('отговор на командата', async () => (await ev<Array<{ type: string; commandId?: string }>>(target, '__w.received')).some((m) => (m.type === 'svara_command_result' || m.type === 'svara_command_error') && m.commandId === commandId), 8_000)
    const outcome = (await ev<Array<{ type: string; commandId?: string; code?: string; status?: string }>>(target, '__w.received')).find((m) => m.commandId === commandId)!
    assert.equal(outcome.type, 'svara_command_result', `команда на ${target.tag} (${JSON.stringify(command)}): ${JSON.stringify(outcome)}`)
    for (const p of [A, B, C, V, VM]) assert.deepEqual(p.errors, [], `JS грешки при ${p.tag}`)
  })

  await check('[G9] напуснал играч (C) → без икона за него; директна заявка към него → отказ', async () => {
    const last = (await received<{ matchId: string; revision: number }>(C, 'svara_match_snapshot')).filter((s) => s.matchId === matchId).at(-1)!
    await ev(C, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: last.revision, command: { type: 'exit' } })})`)
    await wait('C е напуснал', async () => (await iconsOf(A)).every((id) => id !== C.id), 10_000)
    const result = await sendDirect(A, matchId, C.id, CHEAP_ID)
    assert.equal(result.ok, false)
    assert.equal(giftRows(matchId).length, 1)
  })

  await check('[G11a] 3 места: иконите не застъпват карти, залози, баланс, бутони и таймера (desktop/mobile)', async () => {
    for (const p of [A, B]) assert.deepEqual(await overlapReport(p), [], `${p.tag}`)
  })

  // Обикновени маси с 2 и 4 места.
  const P = await peer('p', DESKTOP), Q = await peer('q', MOBILE)
  const match2 = await startTable(P, [Q], false)
  const E = await peer('e', DESKTOP), F = await peer('f', MOBILE), G = await peer('g', DESKTOP), H = await peer('h', MOBILE)
  const match4 = await startTable(E, [F, G, H], false)
  await P.page.waitForTimeout(1_500)

  await check('[G10] обикновени маси: 2 места — 1 икона; 4 места — 3 икони; изпращане в масата с 4 места', async () => {
    await wait('2 места', async () => (await iconsOf(P)).length === 1 && (await iconsOf(Q)).length === 1, 10_000)
    assert.deepEqual(await iconsOf(P), [Q.id])
    await wait('4 места', async () => (await iconsOf(E)).length === 3 && (await iconsOf(H)).length === 3, 10_000)
    await shot(P, 'svara2-desktop'); await shot(Q, 'svara2-mobile'); await shot(E, 'svara4-desktop'); await shot(H, 'svara4-mobile')
    await H.page.locator(`[data-svara-gift-icon="${F.id}"]`).click()
    await H.page.locator(`[data-svara-gift-modal-host="1"] [data-gift-picker-pick="${CHEAP_ID}"]`).click({ timeout: 10_000 })
    await wait('транзакция в масата с 4 места', () => giftRows(match4).length === 1, 8_000)
    assert.equal(giftRows(match4)[0]!.recipient, F.id)
    for (const p of [E, F, G, H]) await wait(`подаръкът при ${p.tag}`, async () => (await overlayOn(p, F.id)) === GIFT_IMAGE, 8_000)
    await shot(H, 'svara4-received-mobile')
    assert.equal(giftRows(match2).length, 0)
  })

  await check('[G11b] 2 и 4 места: иконите не застъпват карти, залози, баланс, бутони и таймера (desktop/mobile)', async () => {
    for (const p of [P, Q, E, H]) assert.deepEqual(await overlapReport(p), [], `${p.tag}`)
  })

  await check('[G13] приключил мач → отказ', async () => {
    // Двама: P напуска → мачът приключва (Q печели).
    const phaseOf = async (p: Peer) => (await received<{ matchId: string; phase: string }>(p, 'svara_match_snapshot')).filter((s) => s.matchId === match2).at(-1)?.phase ?? null
    for (let attempt = 0; attempt < 3 && (await phaseOf(Q)) !== 'finished'; attempt += 1) {
      const last = (await received<{ matchId: string; revision: number }>(P, 'svara_match_snapshot')).filter((s) => s.matchId === match2).at(-1)!
      const commandId = randomUUID()
      await ev(P, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId: match2, commandId, expectedRevision: last.revision, command: { type: 'exit' } })})`)
      await wait('отговор на изхода', async () => (await ev<Array<{ commandId?: string }>>(P, '__w.received')).some((m) => m.commandId === commandId), 8_000).catch(() => {})
      const outcome = (await ev<Array<{ type: string; commandId?: string; code?: string }>>(P, '__w.received')).find((m) => m.commandId === commandId)
      if (outcome?.type !== 'svara_command_result') console.log(`    изход (опит ${attempt + 1}): ${JSON.stringify(outcome ?? null)}`)
      await P.page.waitForTimeout(1_000)
    }
    await wait('край на мача', async () => (await phaseOf(Q)) === 'finished', 15_000)
    const result = await sendDirect(Q, match2, P.id, CHEAP_ID)
    assert.equal(result.ok, false)
    assert.equal(giftRows(match2).length, 0)
    assert.equal((await iconsOf(Q)).length, 0, 'без икони след края')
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

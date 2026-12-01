/**
 * checkLudoCreateFormScrollReal.ts — „Нова маса“ в „Не се сърди човече“: видимост и
 * скрол на прозореца (реален Chromium, реален компилиран клиент, изолиран backend и
 * база — svaraRealIntegrationHarness). Само тестовата база; маса се създава само в нея.
 *
 * Причина за оплакването: всяко обновяване на списъците (ludo_rooms_list /
 * ludo_games_list — чести в production) пререндерираше целия лоби контролер ЗАЕДНО с
 * отворения прозорец → скролът се връщаше в началото и touch жестът прекъсваше.
 * Десктоп: прозорецът беше с z-index 2 — под горната навигация (z-index 100).
 *
 * През целия тест втори потребител създава и напуска маси (постоянни обновявания на списъка).
 *  [M*] телефон 320x568, 375x667, 390x844: touch swipe до края; прозорецът е същият възел
 *       (не се пресъздава); последният бутон е изцяло видим, в картата и над навигацията;
 *       черновата (брой играчи) се пази; без хоризонтален скрол; footer-ът е скрит (iOS правилото)
 *  [D*] десктоп 1650x900, 1366x768 + браузърно увеличение (1320x720 ≈ 1650x900 @125%,
 *       1100x600 ≈ 1650x900 @150%): картата е изцяло във видимата област, горната част е
 *       над навигацията; колелцето скролва картата до „Създай маса“
 *  [C1] 320x568: реално натискане на „Създай маса“ → create_ludo_room → чакалнята
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoCreateFormScrollReal.ts [--skip-build]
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
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckLudoCreateFormScrollReal\n')
if (!process.argv.includes('--skip-build')) await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/^ludo_/.test(f.type)) W.received.push({ type: f.type, at: Date.now() }); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Гласовият ред във формата (най-високата форма) — само интерфейс; недостъпен LiveKit.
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

type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, mobile: boolean): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `ludo-scroll-${tag}-${randomUUID()}@example.test`, password: 'LudoScroll1!', displayName: `LF${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
  db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext(mobile ? { viewport, hasTouch: true, isMobile: true } : { viewport })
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
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
async function swipe(p: Peer, x: number, y0: number, y1: number) {
  const cdp = await p.context.newCDPSession(p.page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] })
  for (let i = 1; i <= 14; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + (y1 - y0) * i / 14 }] }); await p.page.waitForTimeout(30) }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await p.page.waitForTimeout(250)
  await cdp.detach().catch(() => {})
}
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }
const listUpdates = (p: Peer) => p.page.evaluate(() => (globalThis as any).__w.received.filter((m: any) => m.type === 'ludo_rooms_list' || m.type === 'ludo_games_list').length) as Promise<number>

/** Геометрия: карта, бутонът, какво е под центъра на бутона и под горния край на картата. */
const geometry = (p: Peer) => p.page.evaluate(() => {
  // Глобалните известия „… създаде маса“ (предизвикани тук от шумовия потребител) са
  // нарочно над всичко и в Белот — скриват се САМО за измерването на навигацията/картата.
  const notices = document.getElementById('global-private-room-created-notifications')
  const previousDisplay = notices?.style.display ?? ''
  if (notices) notices.style.display = 'none'
  try {
  const card = document.querySelector('[data-ludo-create-card]') as HTMLElement
  const submit = [...card.querySelectorAll('button')].find((b) => /Създай маса/.test(b.textContent ?? '')) as HTMLElement
  const c = card.getBoundingClientRect(), s = submit.getBoundingClientRect()
  const atSubmit = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2)
  const atCardTop = document.elementFromPoint(c.left + c.width / 2, c.top + 8)
  return { innerWidth, innerHeight, card: { top: c.top, bottom: c.bottom, left: c.left, right: c.right }, submit: { top: s.top, bottom: s.bottom },
    scrollTop: card.scrollTop, maxScroll: card.scrollHeight - card.clientHeight, submitHit: atSubmit !== null && submit.contains(atSubmit), cardTopHit: atCardTop !== null && card.contains(atCardTop), cardTopWhat: atCardTop ? (() => { const out: string[] = []; for (let e: Element | null = atCardTop; e && out.length < 5; e = e.parentElement) out.push(e.tagName + '[' + [...e.attributes].filter((a) => a.name.startsWith('data-')).map((a) => a.name).join(',').slice(0, 60) + ']'); let top: Element = atCardTop; while (top.parentElement && top.parentElement !== document.body) top = top.parentElement; return out.join(' < ') + ' || ' + top.outerHTML.slice(0, 260) + ' || text=' + (top.textContent ?? '').trim().slice(0, 120) })() : null,
    hScroll: document.documentElement.scrollWidth > innerWidth + 1, marked: (card as any).__probeMark === 1 }
  } finally { if (notices) notices.style.display = previousDisplay }
})

const noise = await peer('noise', { width: 1280, height: 800 }, false)
const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
// Постоянни обновявания на списъка: втори потребител създава и напуска маса на ~350 ms.
await noise.page.evaluate((s) => { let on = false; setInterval(() => { (globalThis as any).__sendLive(on ? { type: 'leave_ludo_room' } : { type: 'create_ludo_room', stake: s, playerCount: 4, manualStart: true }); on = !on }, 350) }, stake)

async function openForm(p: Peer) {
  await p.page.locator('[data-ludo-create-open]').first().click()
  await p.page.locator('[data-ludo-create-card] input[name="voiceEnabled"]').waitFor({ state: 'attached', timeout: 10_000 }) // най-високата форма (с гласов ред)
  await p.page.waitForTimeout(300)
  await p.page.evaluate(() => { (document.querySelector('[data-ludo-create-card]') as any).__probeMark = 1 })
}

try {
  for (const viewport of [{ width: 320, height: 568 }, { width: 375, height: 667 }, { width: 390, height: 844 }]) {
    const tag = `${viewport.width}x${viewport.height}`
    await check(`[M ${tag}] touch swipe до края при постоянни обновявания; бутонът е видим, натискаем и над навигацията`, async () => {
      const p = await peer(`m${viewport.width}`, viewport, true)
      try {
        await openForm(p)
        // Чернова: 4 играчи — трябва да оцелее при обновяванията.
        await p.page.locator('[data-ludo-create-card] [name="playerCount"]').selectOption('4')
        const updatesBefore = await listUpdates(p)
        for (let i = 0; i < 8; i++) {
          await swipe(p, Math.round(viewport.width / 2), Math.round(viewport.height * 0.72), Math.round(viewport.height * 0.28))
          const g = await geometry(p)
          if (g.scrollTop >= g.maxScroll - 1) break
        }
        const g = await geometry(p)
        assert((await listUpdates(p)) - updatesBefore >= 3, 'по време на swipe-а е имало обновявания на списъка')
        assert(g.marked, 'прозорецът е същият възел (не е пресъздаден от обновяванията)')
        assert(g.maxScroll <= 0 || g.scrollTop >= g.maxScroll - 1, `скролът стига края: ${g.scrollTop}/${g.maxScroll}`)
        assert(g.card.top >= 0 && g.card.bottom <= g.innerHeight + 0.5, `картата е във видимата област: ${JSON.stringify(g.card)}`)
        assert(g.submit.top >= g.card.top && g.submit.bottom <= g.card.bottom + 0.5 && g.submit.bottom <= g.innerHeight, `бутонът е изцяло видим: ${JSON.stringify(g.submit)}`)
        assert(g.submitHit, 'под бутона няма друг елемент (навигацията не го закрива)')
        assert(!g.hScroll, 'без хоризонтален скрол')
        const footer = await p.page.evaluate(() => { const f = document.querySelector('[data-lobby-screen-root="1"] > footer'); return f ? getComputedStyle(f).visibility : 'none' })
        assert(footer === 'hidden' || footer === 'none', `footer-ът е скрит при отворен прозорец (iOS правилото): ${footer}`)
        assert.equal(await p.page.locator('[data-ludo-create-card] [name="playerCount"]').inputValue(), '4', 'черновата се пази')
        await shot(p, `ludo-create-${tag}-bottom`)
        assert.equal(p.errors.length, 0, p.errors.join('; '))
      } finally { await p.context.close() }
    })
  }

  for (const viewport of [{ width: 1650, height: 900 }, { width: 1366, height: 768 }, { width: 1320, height: 720 }, { width: 1100, height: 600 }]) {
    const tag = `${viewport.width}x${viewport.height}`
    await check(`[D ${tag}] картата е изцяло видима и над навигацията; колелцето стига „Създай маса“`, async () => {
      const p = await peer(`d${viewport.width}`, viewport, false)
      try {
        await openForm(p)
        const top = await geometry(p)
        assert(top.cardTopHit, `горната част на картата не е закрита: ${JSON.stringify(top.card)} — ${top.cardTopWhat}`)
        assert(top.card.top >= 0 && top.card.bottom <= top.innerHeight + 0.5, `картата е във видимата област: ${JSON.stringify(top.card)} / ${top.innerHeight}`)
        await shot(p, `ludo-create-${tag}-top`)
        const c = top.card
        await p.page.mouse.move((c.left + c.right) / 2, (c.top + c.bottom) / 2)
        for (let i = 0; i < 6; i++) { await p.page.mouse.wheel(0, 400); await p.page.waitForTimeout(120) }
        const g = await geometry(p)
        assert(g.marked, 'прозорецът е същият възел')
        assert(g.maxScroll <= 0 || g.scrollTop >= g.maxScroll - 1, `скролът стига края: ${g.scrollTop}/${g.maxScroll}`)
        assert(g.submit.top >= g.card.top && g.submit.bottom <= g.card.bottom + 0.5 && g.submit.bottom <= g.innerHeight, `бутонът е изцяло видим: ${JSON.stringify(g.submit)}`)
        assert(g.submitHit, 'бутонът е натискаем')
        await shot(p, `ludo-create-${tag}-bottom`)
        assert.equal(p.errors.length, 0, p.errors.join('; '))
      } finally { await p.context.close() }
    })
  }

  await check('[C1] 320x568: реално натискане на „Създай маса“ → create_ludo_room → чакалнята (само тестовата база)', async () => {
    const p = await peer('c320', { width: 320, height: 568 }, true)
    try {
      await openForm(p)
      for (let i = 0; i < 8; i++) {
        await swipe(p, 160, 420, 150)
        const g = await geometry(p)
        if (g.scrollTop >= g.maxScroll - 1) break
      }
      const box = await p.page.locator('[data-ludo-create-card] button', { hasText: 'Създай маса' }).boundingBox()
      assert(box, 'бутон')
      await p.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
      await wait('create_ludo_room', async () => (await p.page.evaluate(() => (globalThis as any).__w.sent.filter((m: any) => m.type === 'create_ludo_room').length)) > 0, 5_000)
      await p.page.locator('[data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
      assert.equal(await p.page.locator('[data-ludo-create-card]').count(), 0, 'прозорецът е затворен')
      assert.equal(p.errors.length, 0, p.errors.join('; '))
    } finally { await p.context.close() }
  })
  assert.equal(noise.errors.length, 0, noise.errors.join('; '))
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

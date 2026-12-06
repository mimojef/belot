/**
 * checkSvaraGiftIconHitboxReal.ts — иконата за подарък до противниците в „Свара“:
 * позиция извън аватара, размер/цвят и НЕЗАВИСИМА зона за натискане спрямо
 * профила. Реален Chromium (вкл. touch/mobile), реален компилиран клиент,
 * изолиран backend и база (svaraRealIntegrationHarness).
 *
 *  [H1] позиция за всяко място (горе/ляво/дясно) спрямо баланса, без застъпване
 *       на аватар, карето, карти, залози, дилър, таймери, бутони, гласов индикатор
 *       — 2/3/4 места, нормална и гласова маса, desktop 1920×1080 / 1366×768,
 *       mobile хоризонтално 844×390 / малък 667×375, портрет 390×844 / 360×640
 *  [H2] активна зона ≥ 44×44 CSS px (или най-голямата безопасна) и цялата е кликаема
 *  [H3] touch/click в центъра и до четирите края на зоната → подаръци, не профил
 *  [H4] непосредствено извън зоната → нито подаръци, нито профил (празно място)
 *  [H5] аватарът → профил, не подаръци
 *  [H6] без двойно отваряне; без невидима зона над картите
 *  [H7] зрителят и собственото място — без икона; цял екран — работи
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraGiftIconHitboxReal.ts [--skip-build | --client-only]
 *   SHOT_DIR=... — снимки; MEASURE_ONLY=1 — само измерване (без проверки на позицията).
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const SHOT_DIR = process.env.SHOT_DIR ?? null
const MEASURE_ONLY = process.env.MEASURE_ONLY === '1'
let passed = 0, failed = 0
/** ONLY=<част от етикета> — само съответните проверки (целеви прогон). */
const ONLY = process.env.ONLY ?? null
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== null && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1600) : String(error)}`) }
}

console.log('\ncheckSvaraGiftIconHitboxReal\n')
if (!process.argv.includes('--skip-build')) {
  if (!process.argv.includes('--client-only')) await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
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
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

// Браузърът — преди изолирания backend (при липсващ браузър няма какво да се чисти).
// Без изтеглен Playwright Chromium → инсталираният Google Chrome.
const launchArgs = { headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] }
const browser = await chromium.launch(launchArgs).catch(() => chromium.launch({ ...launchArgs, channel: 'chrome' }))
const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
db((d) => d.prepare(`INSERT INTO voice_chat_admin_changes (change_id, setting, new_value, previous_value, changed_by_profile_id, changed_at) VALUES (?, 'mode', 'public', 'off', NULL, ?)`).run(randomUUID(), new Date().toISOString()))
const GIFT_ID = `svara-gift-hit-${randomUUID().slice(0, 8)}`
db((d) => d.prepare('INSERT INTO gift_items (gift_item_id, name, image_url, price, is_active, sort_order) VALUES (?, ?, ?, ?, 1, ?)').run(GIFT_ID, 'Роза ХБ', '/images/belot/belot-spectator-viewer.webp', 50, 1))

type Viewport = { width: number; height: number }
const DESKTOP_VIEWPORTS: Viewport[] = [{ width: 1920, height: 1080 }, { width: 1366, height: 768 }]
const MOBILE_VIEWPORTS: Viewport[] = [{ width: 844, height: 390 }, { width: 667, height: 375 }, { width: 390, height: 844 }, { width: 360, height: 640 }]
type Peer = { tag: string; id: string; context: BrowserContext; page: Page; errors: string[]; mobile: boolean; profileRequests: string[] }
async function peer(tag: string, mobile: boolean, role = 'user', vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-hit-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraHit1!', displayName: `SH${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, 1_000_000))
  if (vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const viewport = mobile ? MOBILE_VIEWPORTS[0]! : DESKTOP_VIEWPORTS[1]!
  const context = await browser.newContext(mobile ? { viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id, context, page, errors: [], mobile, profileRequests: [] }
  // Диагностика: заявките за публичен профил (/api/profiles/:id) и статусът им —
  // правят ги и прозорецът на профила, и проверката за блокиране преди подаръци.
  page.on('response', (response) => { const match = /\/api\/profiles\/([^/?#]+)$/.exec(new URL(response.url()).pathname); if (match) p.profileRequests.push(`${decodeURIComponent(match[1]!).slice(0, 6)}:${response.status()}`) })
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.waitForSelector('[data-svara-lobby="1"]', { timeout: 20_000 })
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
async function dismissVoicePrompt(p: Peer) {
  const notNow = p.page.locator('[data-voice-prompt-layer="1"] [data-voice-action="not-now"]')
  await notNow.first().waitFor({ timeout: 6_000 }).catch(() => {})
  if (await notNow.count() > 0) await notNow.first().click().catch(() => {})
}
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

type Rect = { l: number; t: number; r: number; b: number; w: number; h: number }
type IconInfo = {
  playerId: string; slot: string; icon: Rect; hit: Rect; visual: Rect; balance: Rect | null; card: Rect | null; avatar: Rect | null
  overlaps: string[]; color: string; background: string
}
/** Правоъгълниците на иконата (видимата част и активната зона) и съседните елементи за всяко място. */
const measure = (p: Peer) => ev<{ vw: number; vh: number; icons: IconInfo[] }>(p, `(() => {
  const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return b.width > 0 ? { l: Math.round(b.left * 10) / 10, t: Math.round(b.top * 10) / 10, r: Math.round(b.right * 10) / 10, b: Math.round(b.bottom * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 } : null }
  const inter = (a, b) => a && b && a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5
  const icons = [...document.querySelectorAll('[data-svara-gift-icon]')].filter((el) => el.getBoundingClientRect().width > 0)
  return { vw: innerWidth, vh: innerHeight, icons: icons.map((icon) => {
    const playerId = icon.dataset.svaraGiftIcon
    const seat = document.querySelector('[data-svara-scene-seat][data-svara-scene-profile="' + playerId + '"]')
    const seatIndex = seat ? seat.dataset.svaraSeatIndex : null
    const infoHost = seatIndex !== null ? document.querySelector('[data-svara-scene-seat-info][data-svara-seat-index="' + seatIndex + '"]') : null
    const visualEl = icon.querySelector('[data-svara-gift-icon-visual]') || icon
    const hit = R(icon), visual = R(visualEl)
    const others = []
    const add = (label, el) => { const b = R(el); if (b) others.push([label, b]) }
    for (const s of document.querySelectorAll('[data-svara-scene-seat]')) {
      if (s.style.display === 'none') continue
      add('каре ' + (s.dataset.svaraSeatAnchor || '?'), s.querySelector('[data-svara-belot-seat-profile-card]'))
      add('аватар ' + (s.dataset.svaraSeatAnchor || '?'), s.querySelector('[data-svara-belot-profile-seat-btn]'))
      add('залог ' + (s.dataset.svaraSeatAnchor || '?'), s.querySelector('[data-svara-seat-bet]'))
      add('дилър ' + (s.dataset.svaraSeatAnchor || '?'), s.querySelector('[data-svara-dealer-badge]'))
      add('отсъствие', s.querySelector('[data-svara-absence-timer]'))
      add('глас', s.querySelector('.pika-voice-speaking'))
    }
    for (const el of document.querySelectorAll('[data-svara-seat-total]')) add('баланс', el)
    for (const el of document.querySelectorAll('[data-svara-sprite]')) add('карта/чип ' + (el.dataset.svaraCardSeat ?? ''), el)
    for (const el of document.querySelectorAll('[data-svara-action-bar] button, [data-svara-action-button], [data-svara-top-icon], [data-svara-spectator-viewers] button, [data-svara-scene-status], [data-svara-scene-pot], [data-svara-ante-indicator]')) add('UI ' + (el.dataset.svaraTopIcon || el.textContent || '').trim().slice(0, 12), el)
    // Балончето за обява: самото балонче (котвата е с размера на карето).
    for (const el of document.querySelectorAll('[data-svara-speech-anchor] > *')) add('балонче', el)
    for (const el of document.querySelectorAll('[data-svara-gift-icon]')) if (el !== icon) add('друга икона', el)
    // Видимата част на бутона = активната му зона (без невидими полета).
    const overlaps = others.filter(([, b]) => inter(hit, b)).map(([label]) => label)
    const cs = getComputedStyle(visualEl)
    return { playerId, slot: seat ? seat.dataset.svaraSeatAnchor : '?', icon: R(icon), hit, visual, balance: R(infoHost && infoHost.querySelector('[data-svara-seat-total]')),
      card: R(seat && seat.querySelector('[data-svara-belot-seat-profile-card]')), avatar: R(seat && seat.querySelector('[data-svara-belot-profile-seat-btn]')),
      overlaps, color: cs.color, background: cs.backgroundColor }
  }) }
})()`)

const allMeasurements: Record<string, unknown> = {}
async function measureAt(p: Peer, label: string, viewport: Viewport) {
  await p.page.setViewportSize(viewport)
  await p.page.waitForTimeout(700)
  const m = await measure(p)
  allMeasurements[`${label} ${viewport.width}x${viewport.height}`] = m
  if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${label}-${viewport.width}x${viewport.height}.png`) })
  return m
}

try {
  const admin = await peer('adm', false, 'admin')
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()

  const E = await peer('e', false), F = await peer('f', true), G = await peer('g', false), H = await peer('h', true)
  const match4 = await startTable(E, [F, G, H], false)
  const A = await peer('a', false, 'user', true), B = await peer('b', true), C = await peer('c', false)
  await startTable(A, [B, C], true)
  const P = await peer('p', false), Q = await peer('q', true)
  await startTable(P, [Q], false)
  // Мачът да не приключи по време на проверките (иначе бутоните изчезват):
  // в страницата на всеки играч — „Върни се“ при отсъствие и втората
  // възможност („Скрий картите“ / „Пропускам“) в прозорците за решение. Без залози.
  for (const p of [E, F, G, H, A, B, C, P, Q]) {
    await p.page.evaluate(`globalThis.__svaraAutopilot ??= setInterval(() => {
      const back = document.querySelector('[data-svara-action-button="request-return"]:not([disabled])')
      if (back) back.click()
      const decision = document.querySelector('[data-svara-decision-action="hide"]:not([disabled]), [data-svara-decision-action="decline"]:not([disabled])')
      if (decision) decision.click()
    }, 900)`)
  }
  await E.page.waitForTimeout(2_000)

  const views: Array<[Peer, string, Viewport[], number]> = [
    [E, 't4-desktop', DESKTOP_VIEWPORTS, 3], [A, 't3voice-desktop', DESKTOP_VIEWPORTS, 2], [P, 't2-desktop', DESKTOP_VIEWPORTS, 1],
    [H, 't4-mobile', MOBILE_VIEWPORTS, 3], [B, 't3voice-mobile', MOBILE_VIEWPORTS, 2], [Q, 't2-mobile', MOBILE_VIEWPORTS, 1],
  ]
  if (MEASURE_ONLY) {
    for (const [p, label, viewports] of views) for (const v of viewports) await measureAt(p, label, v)
    if (SHOT_DIR) writeFileSync(join(SHOT_DIR, 'measure.json'), JSON.stringify(allMeasurements, null, 1))
    console.log('измерено:', Object.keys(allMeasurements).length, 'изгледа')
  } else {
    const slotsSeen = new Set<string>()
    const doubleTapNotes: string[] = []
    const touchAdjustNotes: string[] = []
    const heightNotes: string[] = []
    const sizes: string[] = []

    /** Цялата площ на бутона е кликаема (решетка от точки) и никоя точка от аватара не е бутон. */
    const hitGrid = (p: Peer, playerId: string) => ev<{ miss: number; total: number; avatarHitsGift: boolean }>(p, `(() => {
      const btn = document.querySelector('[data-svara-gift-icon="${playerId}"]'), b = btn.getBoundingClientRect()
      let miss = 0, total = 0
      for (let i = 0; i <= 6; i += 1) for (let j = 0; j <= 6; j += 1) {
        // Без най-крайните ъгли (заоблени): отстъп 4 px от ъглите, 1.5 px от средите на ръбовете.
        const x = b.left + 1.5 + (b.width - 3) * i / 6, y = b.top + 1.5 + (b.height - 3) * j / 6
        const corner = (i === 0 || i === 6) && (j === 0 || j === 6)
        const px = corner ? (i === 0 ? b.left + 4 : b.right - 4) : x, py = corner ? (j === 0 ? b.top + 4 : b.bottom - 4) : y
        total += 1
        const el = document.elementFromPoint(px, py)
        if (!el || !btn.contains(el)) miss += 1
      }
      const seat = document.querySelector('[data-svara-scene-seat][data-svara-scene-profile="${playerId}"]')
      const avatar = seat.querySelector('[data-svara-belot-profile-seat-btn]').getBoundingClientRect()
      let avatarHitsGift = false
      for (let i = 0; i <= 4; i += 1) for (let j = 0; j <= 4; j += 1) {
        const el = document.elementFromPoint(avatar.left + 1 + (avatar.width - 2) * i / 4, avatar.top + 1 + (avatar.height - 2) * j / 4)
        if (el && el.closest('[data-svara-gift-icon]')) avatarHitsGift = true
      }
      return { miss, total, avatarHitsGift }
    })()`)
    const rectOf = (p: Peer, playerId: string) => ev<Rect>(p, `(() => { const b = document.querySelector('[data-svara-gift-icon="${playerId}"]').getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } })()`)
    const modalOpen = (p: Peer) => ev<number>(p, `document.querySelectorAll('[data-svara-gift-modal-host="1"] [data-gift-picker-close="1"]').length`)
    const profileOpen = (p: Peer) => ev<boolean>(p, `!!document.querySelector('[data-player-profile-popup-backdrop="1"]')`)
    async function closeAll(p: Peer) {
      if (await modalOpen(p)) { await p.page.locator('[data-svara-gift-modal-host="1"] [data-gift-picker-close="1"]').first().click(); await p.page.locator('[data-svara-gift-modal-host="1"]').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {}) }
      if (await profileOpen(p)) { await p.page.locator('[data-player-profile-popup-close="1"]').first().click().catch(() => {}); await p.page.waitForTimeout(300) }
    }
    async function press(p: Peer, x: number, y: number) {
      if (p.mobile) await p.page.touchscreen.tap(x, y); else await p.page.mouse.click(x, y)
    }
    // Целта на всеки click (capture) — какво реално е уцелено и къде (вкл. touch adjustment на Chromium).
    const CLICK_LOG = `globalThis.__clicks ??= (document.addEventListener('click', (e) => {
      const t = e.target instanceof Element ? e.target : null
      const tag = !t ? '?' : t.closest('[data-svara-gift-icon]') ? 'gift' : t.closest('[data-svara-scene-seat]') ? 'seat' : (t.tagName.toLowerCase() + (t.dataset && Object.keys(t.dataset)[0] ? '[' + Object.keys(t.dataset)[0] + ']' : ''))
      globalThis.__clicks.push(tag + '@' + Math.round(e.clientX) + ',' + Math.round(e.clientY))
    }, true), [])`
    /**
     * Едно натискане → какво се отвори. Профилът — по отворения прозорец на
     * профила (DOM); заявката към /api/profiles/:id не е показател (прозорецът
     * за подаръци също я прави — проверка за блокиране на получателя).
     */
    async function outcome(p: Peer, x: number, y: number): Promise<{ gift: boolean; profile: boolean; target: string }> {
      await ev(p, CLICK_LOG)
      await ev(p, 'globalThis.__clicks.length = 0')
      await press(p, x, y)
      // Прозорецът за подаръци се показва след проверката за блокиране (зареждане на профила).
      const deadline = Date.now() + 4_000
      const toastText = () => ev<string>(p, `[...document.querySelectorAll('[data-svara-gift-toast]')].map((el) => el.textContent.trim()).filter(Boolean).join(' | ')`)
      while (Date.now() < deadline && !(await modalOpen(p)) && !(await profileOpen(p)) && !(await toastText())) await p.page.waitForTimeout(80)
      await p.page.waitForTimeout(250)
      const toast = await toastText()
      const result = { gift: (await modalOpen(p)) > 0, profile: await profileOpen(p), target: ((await ev<string[]>(p, 'globalThis.__clicks')).join(' ') || 'няма click') + (toast ? ` toast=${toast}` : '') }
      await closeAll(p)
      return result
    }

    for (const [p, label, viewport] of [[H, 'touch 844×390', MOBILE_VIEWPORTS[0]!], [H, 'touch 360×640', MOBILE_VIEWPORTS[3]!], [E, 'мишка 1366×768', DESKTOP_VIEWPORTS[1]!], [B, 'touch гласова 667×375', MOBILE_VIEWPORTS[1]!]] as const) {
      await check(`[H3]-[H6] ${label}: център/ръбове → подаръци; извън → нищо; аватар → профил; без двойно отваряне`, async () => {
        await p.page.setViewportSize(viewport)
        await p.page.waitForTimeout(700)
        await closeAll(p)
        const m = await measure(p)
        const problems: string[] = []
        for (const icon of m.icons) {
          const grid = await hitGrid(p, icon.playerId)
          if (grid.miss) problems.push(`${icon.slot}: ${grid.miss}/${grid.total} точки от бутона не са кликаеми`)
          if (grid.avatarHitsGift) problems.push(`${icon.slot}: аватарът съдържа точки на бутона`)
          // Координатите — от актуалния правоъгълник непосредствено преди всяко натискане
          // (масата може да се измести с няколко px от преходни елементи над нея).
          type At = (r: Rect) => [number, number]
          const mid = (r: Rect): [number, number] => [(r.l + r.r) / 2, (r.t + r.b) / 2]
          const inside: Array<[string, At]> = [['център', mid], ['ляв ръб', (r) => [r.l + 1.5, mid(r)[1]]], ['десен ръб', (r) => [r.r - 1.5, mid(r)[1]]], ['горен ръб', (r) => [mid(r)[0], r.t + 1.5]], ['долен ръб', (r) => [mid(r)[0], r.b - 1.5]]]
          for (const [name, at] of inside) {
            const [x, y] = at(await rectOf(p, icon.playerId))
            const o = await outcome(p, x, y)
            if (!o.gift || o.profile) problems.push(`${icon.slot} ${name} (${Math.round(x)},${Math.round(y)}): подаръци=${o.gift} профил=${o.profile} цел=${o.target}`)
          }
          const outside: Array<[string, At]> = [['вляво', (r) => [r.l - 3, mid(r)[1]]], ['вдясно', (r) => [r.r + 3, mid(r)[1]]], ['над', (r) => [mid(r)[0], r.t - 3]], ['под', (r) => [mid(r)[0], r.b + 3]]]
          for (const [name, at] of outside) {
            const [x, y] = at(await rectOf(p, icon.playerId))
            if (x < 0 || y < 0 || x > m.vw || y > m.vh) continue
            const o = await outcome(p, x, y)
            // Touch adjustment на Chromium: тап до кликаем елемент се премества върху него
            // (click с други координати). Зоната на бутона не покрива точката — бележка, не грешка.
            const clickAt = /^gift@(-?\d+),(-?\d+)$/.exec(o.target)
            const adjusted = p.mobile && clickAt !== null && (Math.abs(Number(clickAt[1]) - x) >= 2 || Math.abs(Number(clickAt[2]) - y) >= 2)
            if (adjusted && !o.profile) touchAdjustNotes.push(`${label} ${icon.slot} 3 px ${name}: тап (${Math.round(x)},${Math.round(y)}) → click ${clickAt![1]},${clickAt![2]}`)
            else if (o.gift || o.profile) problems.push(`${icon.slot} 3 px ${name} (${Math.round(x)},${Math.round(y)}): подаръци=${o.gift} профил=${o.profile} цел=${o.target}`)
          }
          const a = await ev<Rect>(p, `(() => { const b = document.querySelector('[data-svara-scene-seat][data-svara-scene-profile="${icon.playerId}"] [data-svara-belot-profile-seat-btn]').getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } })()`)
          const av = await outcome(p, (a.l + a.r) / 2, (a.t + a.b) / 2)
          if (av.gift || !av.profile) problems.push(`${icon.slot} аватар: подаръци=${av.gift} профил=${av.profile} цел=${av.target} заявки=${p.profileRequests.slice(-3).join(',')}`)
          // Двойно натискане → точно един прозорец, без профил и без изпратен подарък.
          await ev(p, 'globalThis.__clicks.length = 0')
          const txBefore = db((d) => (d.prepare('SELECT COUNT(*) AS n FROM gift_item_transactions').get() as { n: number }).n)
          const [dx, dy] = mid(await rectOf(p, icon.playerId))
          await press(p, dx, dy); await p.page.waitForTimeout(60); await press(p, dx, dy)
          for (const until = Date.now() + 4_000; Date.now() < until && !(await modalOpen(p)); ) await p.page.waitForTimeout(80)
          await p.page.waitForTimeout(400)
          const hosts = await ev<number>(p, `document.querySelectorAll('[data-svara-gift-modal-host="1"]').length`)
          const pickers = await modalOpen(p)
          const txAfter = db((d) => (d.prepare('SELECT COUNT(*) AS n FROM gift_item_transactions').get() as { n: number }).n)
          if (hosts !== 1 || pickers !== 1 || await profileOpen(p) || txAfter !== txBefore) problems.push(`${icon.slot} двойно: прозорци=${hosts}/${pickers} профил=${await profileOpen(p)} транзакции+${txAfter - txBefore} цели=${(await ev<string[]>(p, 'globalThis.__clicks')).join(' ')}`)
          doubleTapNotes.push(`${label} ${icon.slot}: прозорци след двойно натискане=${pickers}, цели=${(await ev<string[]>(p, 'globalThis.__clicks')).join(' ')}`)
          await closeAll(p)
        }
        assert.deepEqual(problems, [])
        assert.ok(m.icons.length > 0)
      })
    }

    await check('[H6b] без невидима зона над картите: никоя точка от карта не попада в бутона, без да е видимо застъпване', async () => {
      for (const p of [E, H]) {
        const bad = await ev<string[]>(p, `(() => {
          const out = []
          for (const card of document.querySelectorAll('[data-svara-sprite][data-svara-card-seat]')) {
            const b = card.getBoundingClientRect(); if (b.width === 0) continue
            for (let i = 1; i <= 3; i += 1) for (let j = 1; j <= 3; j += 1) {
              const el = document.elementFromPoint(b.left + b.width * i / 4, b.top + b.height * j / 4)
              if (el && el.closest('[data-svara-gift-icon]')) out.push(card.dataset.svaraCardSeat)
            }
          }
          return out
        })()`)
        assert.deepEqual(bad, [], p.tag)
      }
    })

    await check('[H1]+[H2] позиция извън аватара, спрямо баланса, без застъпване; размер — 2/3/4 места, нормална/гласова, desktop/mobile', async () => {
      const problems: string[] = []
      for (const [p, label, viewports, expected] of views) for (const v of viewports) {
        const m = await measureAt(p, label, v)
        const where = `${label} ${v.width}x${v.height}`
        if (m.icons.length !== expected) problems.push(`${where}: ${m.icons.length} икони (очаквани ${expected})`)
        for (const icon of m.icons) {
          slotsSeen.add(icon.slot)
          const b = icon.hit, bal = icon.balance!, gap = 2
          sizes.push(`${where} ${icon.slot} ${b.w}×${b.h}`)
          if (icon.overlaps.length) problems.push(`${where} ${icon.slot}: застъпва ${[...new Set(icon.overlaps)].join(', ')}`)
          if (b.l < 0 || b.t < 0 || b.r > m.vw || b.b > m.vh) problems.push(`${where} ${icon.slot}: извън екрана`)
          // Мястото спрямо значката с баланса.
          const above = b.b <= bal.t - gap, below = b.t >= bal.b + gap
          const position = await ev<string>(p, `document.querySelector('[data-svara-gift-icon="${icon.playerId}"]').dataset.svaraGiftPosition`)
          if (icon.slot === 'top' && !(position === 'above' ? above : below)) problems.push(`${where} top: не е ${position} баланса`)
          if ((icon.slot === 'left' || icon.slot === 'right') && !below) problems.push(`${where} ${icon.slot}: не е под баланса`)
          // Хоризонтално: над/под колоната на баланса; горното място — встрани от нея само колкото налагат картите
          // (изместено навън от картите на мястото, вкл. разкритите при сравняване; до 48 px на 1920).
          const sideGap = Math.max(0, bal.l - b.r, b.l - bal.r)
          if (icon.slot === 'top' ? sideGap > 48 : sideGap > 0) problems.push(`${where} ${icon.slot}: встрани от баланса ${sideGap} px`)
          // Размер: 44 на сензорен екран (40 с мишка), освен горното място до ръба на сукното.
          const target = p.mobile ? 44 : 40
          if (Math.abs(b.w - target) > 0.6) problems.push(`${where} ${icon.slot}: ширина ${b.w} ≠ ${target}`)
          // По-ниско само до ръба на сукното (горе — до горния, отстрани — до долния), не под 30 px.
          if (b.h < 30) problems.push(`${where} ${icon.slot}: височина ${b.h}`)
          else if (b.h < target - 0.6) heightNotes.push(`${where} ${icon.slot} ${b.w}×${b.h}`)
          // Цвят: циан, не златист.
          if (!/rgb\(103, 232, 249\)/.test(icon.color)) problems.push(`${where}: цвят ${icon.color}`)
        }
      }
      assert.deepEqual(problems, [])
      assert.deepEqual([...slotsSeen].sort(), ['left', 'right', 'top'])
    })
    console.log('    по-ниски (до ръба на сукното): ' + (heightNotes.join('; ') || 'няма'))
    console.log('    размери: ' +[...new Set(sizes.map((s) => s.replace(/^\S+ \S+ /, '')))].join('; '))
    await check('[H7] зрител и собствено място — без бутон; цял екран — бутонът отваря подаръците', async () => {
      const V = await peer('v', false, 'user', true)
      await V.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
      const watched = match4
      await V.page.locator(`[data-svara-watch-match="${watched}"]`).click({ timeout: 10_000 })
      await V.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
      await V.page.waitForTimeout(1_000)
      assert.equal((await measure(V)).icons.length, 0, 'зрител — без бутони')
      for (const p of [E, H, A, B, P, Q]) assert.ok((await measure(p)).icons.every((icon) => icon.playerId !== p.id), `${p.tag}: без бутон за себе си`)
      await E.page.setViewportSize(DESKTOP_VIEWPORTS[1]!)
      await E.page.locator('[data-svara-top-icon="fullscreen"]').click()
      await wait('цял екран', async () => await ev<boolean>(E, `document.fullscreenElement !== null`), 5_000)
      await E.page.waitForTimeout(700)
      const m = await measure(E)
      assert.ok(m.icons.length === 3 && m.icons.every((icon) => icon.overlaps.length === 0), JSON.stringify(m.icons.map((i) => [i.slot, i.overlaps])))
      if (SHOT_DIR) await E.page.screenshot({ path: join(SHOT_DIR, 't4-desktop-fullscreen.png') })
      const icon = m.icons[0]!
      const o = await outcome(E, (icon.hit.l + icon.hit.r) / 2, (icon.hit.t + icon.hit.b) / 2)
      assert.deepEqual([o.gift, o.profile], [true, false])
      await ev(E, 'document.exitFullscreen()')
      await V.context.close()
    })

    await check('[H8] изпращане след докосване (mobile): един подарък към правилния получател', async () => {
      await H.page.setViewportSize(MOBILE_VIEWPORTS[0]!)
      await H.page.waitForTimeout(700)
      const target = (await measure(H)).icons.find((icon) => icon.playerId === F.id)!
      await H.page.touchscreen.tap((target.hit.l + target.hit.r) / 2, (target.hit.t + target.hit.b) / 2)
      await H.page.locator(`[data-svara-gift-modal-host="1"] [data-gift-picker-pick="${GIFT_ID}"]`).tap({ timeout: 10_000 })
      await H.page.waitForTimeout(1_500)
      const diag = JSON.stringify({ results: await received(H, 'svara_gift_send_result'), sent: (await ev<Array<{ type: string }>>(H, '__w.sent')).filter((m) => m.type === 'send_svara_gift'), modal: await ev<string>(H, `document.querySelector('[data-svara-gift-modal-host="1"]')?.textContent?.replace(/\s+/g, ' ').slice(0, 300) ?? null`) })
      const rows = () => db((d) => d.prepare('SELECT sender_profile_id AS s, recipient_profile_id AS r, context AS c FROM gift_item_transactions WHERE room_id=? AND recipient_profile_id=?').all(match4, F.id) as Array<{ s: string; r: string; c: string }>)
      await wait('транзакция', () => rows().length === 1, 8_000).catch(() => { throw new Error(`без транзакция: ${diag}`) })
      assert.deepEqual(rows().map((row) => ({ ...row })), [{ s: H.id, r: F.id, c: 'svara' }])
      assert.equal(await profileOpen(H), false, 'без отваряне на профила на получателя')
    })

    console.log('    двойно натискане: ' + doubleTapNotes.join('; '))
    console.log('    touch adjustment (извън зоната): ' + (touchAdjustNotes.join('; ') || 'няма'))
    await check('[H9] без JS грешки', async () => {
      for (const p of [E, F, G, H, A, B, C, P, Q]) assert.deepEqual(p.errors, [], p.tag)
    })
    if (SHOT_DIR) writeFileSync(join(SHOT_DIR, 'measure.json'), JSON.stringify(allMeasurements, null, 1))
  }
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

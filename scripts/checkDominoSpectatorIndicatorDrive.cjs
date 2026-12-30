/**
 * checkDominoSpectatorIndicatorDrive — индикаторът „Гледат“ при играчите в Домино от край до край: РЕАЛЕН сървър (domino_spectators по WebSocket), реален клиент, Chrome през Playwright.
 *
 * Среда: `npm run visual:domino-lobby` (от папка server; в друг терминал; изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Среда със СВЕЖА база: Alfa/Beta не бива да са в мач.
 * Профили: Alfa (десктоп) и Beta (телефон) играят; Zeta (VIP) гледа.
 *
 * Проверява: няма икона, докато никой не гледа; при „Гледай“ иконата се появява при ДВАМАТА играчи със звука „зрител гледа“ (един път); списъкът казва „{име} гледа вашата игра.“ и се затваря с
 * натискане навън; зрителят няма икона; презареждане на играч (пълно състояние + начален списък) показва иконата БЕЗ нов звук; зрителят си тръгва → иконата изчезва при двамата, без звук; нов зрител → пак
 * звук; краят на мача скрива иконата; няма JS грешки. Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка).
 *
 * Пускане (от корена): node scripts/checkDominoSpectatorIndicatorDrive.cjs
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const OUT = process.env.DOMINO_VISUAL_SHOTS || path.join(require('os').tmpdir(), 'domino-indicator-shots-e2e')
require('fs').mkdirSync(OUT, { recursive: true })
const PASSWORD = 'DominoVisual1!'
const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
const DESKTOP = { viewport: { width: 1280, height: 860 } }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400))) }
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') })

/** Влиза (HTTP), записва WS кадрите и звуците, които клиентът пуска (HTMLMediaElement.play → src). */
async function openAs(browser, email, options) {
  const ctx = await browser.newContext(options)
  const page = await ctx.newPage()
  page.errors = []
  page.frames = []
  page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message))
  await page.addInitScript(() => {
    try { localStorage.setItem('pika-cookie-consent', JSON.stringify({ analytics: false, marketing: false, necessary: true })) } catch {}
    window.__played = []
    const original = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function (...args) { try { window.__played.push(String(this.currentSrc || this.src)) } catch {} return original.apply(this, args) }
  })
  await page.routeWebSocket(/:3001\/ws/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((message) => { if (typeof message === 'string') page.frames.push(message); ws.send(message) })
    ws.onMessage((message) => server.send(message))
    ws.onClose((code, reason) => server.close({ code, reason }))
    server.onClose((code, reason) => ws.close({ code, reason }))
  })
  await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' })
  const status = await page.evaluate(async ({ email, password }) => (await fetch('http://localhost:3001/api/auth/login', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, { email, password: PASSWORD })
  if (status !== 200) throw new Error('login ' + status)
  page.ctx = ctx
  return page
}
async function dismissCookies(page) {
  const accept = page.getByRole('button', { name: 'Приеми всички' })
  if (await accept.count()) { await accept.first().click().catch(() => {}); await page.waitForTimeout(300) }
}
async function clearPrompts(page) {
  for (let i = 0; i < 3; i += 1) {
    const notNow = page.locator('[data-voice-prompt] [data-voice-action="not-now"]').first()
    if (await notNow.count()) { await notNow.click({ force: true }).catch(() => {}); await page.waitForTimeout(250) } else break
  }
}
async function openDomino(page) {
  await page.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-domino-play-button]', { timeout: 45000 })
  await dismissCookies(page)
  await page.locator('[data-domino-play-button]').first().click()
  await page.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await page.waitForTimeout(600)
  await clearPrompts(page)
}
async function createTable(page) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(600)
  await page.evaluate(() => {
    const form = document.querySelector('[data-domino-create-form]')
    const set = (name, want) => { const el = form.querySelector(`input[name="${name}"]`); if (el && el.checked !== want) el.click() }
    set('locked', false); set('startMode', false)
    const voice = form.querySelector('input[name="voiceEnabled"]'); if (voice && voice.checked) voice.click()
    const cap = form.querySelector('select[name="capacity"]'); cap.value = '2'; cap.dispatchEvent(new Event('change', { bubbles: true }))
    const turn = form.querySelector('select[name="turnSeconds"]'); if (turn) { turn.value = '30'; turn.dispatchEvent(new Event('change', { bubbles: true })) }
  })
  await page.locator('[data-table-create-submit]').click()
  await page.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
}
async function joinFirst(page) {
  await openDomino(page)
  await page.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await page.locator('[data-domino-room-join]').first().click()
}
const clickTab = async (page, tab) => { await page.locator(`[data-domino-lifecycle-tab="${tab}"]`).click(); await page.waitForTimeout(250) }
const iconCount = (page) => page.locator('[data-dm-viewers-toggle]').count()
const appearSounds = (page) => page.evaluate(() => window.__played.filter((src) => src.includes('spectator-viewer-appears')).length)
const listsOf = (page) => page.frames.map((frame) => { try { return JSON.parse(frame) } catch { return null } }).filter((message) => message !== null && message.type === 'domino_spectators')
async function waitIcon(page, want, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if ((await iconCount(page)) === (want ? 1 : 0)) return true; await sleep(150) }
  return false
}
async function startWatching(zeta, matchId) {
  await zeta.locator(`[data-domino-watch-match="${matchId}"]`).first().click()
  await zeta.waitForSelector('[data-domino-match] [data-dm-spectator-hand]', { timeout: 15000 })
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const alfa = await openAs(browser, 'domino-alfa@example.test', DESKTOP)
  const beta = await openAs(browser, 'domino-beta@example.test', MOBILE)
  const zeta = await openAs(browser, 'domino-zeta@example.test', DESKTOP)
  await openDomino(zeta)

  await openDomino(alfa)
  await createTable(alfa)
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await zeta.waitForFunction(() => document.querySelector('[data-domino-lifecycle-tab="playing"]')?.getAttribute('data-domino-tab-count') === '1', undefined, { timeout: 20000 })
  await clickTab(zeta, 'playing')
  const matchId = await zeta.locator('[data-domino-game][data-domino-game-kind="playing"]').first().getAttribute('data-domino-game')
  await sleep(1500)

  check('Преди „Гледай“: никой няма икона „Гледат“', (await iconCount(alfa)) === 0 && (await iconCount(beta)) === 0)

  // ── Зрител започва да гледа → иконата се появява при двамата, със звук (един път) ──
  await startWatching(zeta, matchId)
  check('Alfa (десктоп): иконата „Гледат“ се появява', await waitIcon(alfa, true))
  check('Beta (телефон): иконата „Гледат“ се появява', await waitIcon(beta, true))
  const afterJoin = [await appearSounds(alfa), await appearSounds(beta)]
  check('Звукът „зрител гледа“ — точно един път при всеки от играчите (реален преход 0 → 1)', afterJoin[0] === 1 && afterJoin[1] === 1, afterJoin)
  const lastList = (page) => { const all = listsOf(page); return all[all.length - 1] }
  check('Сървърът е пратил domino_spectators с Zeta към двамата играчи', [alfa, beta].every((page) => { const list = lastList(page); return list && list.matchId === matchId && list.spectators.length === 1 && /^Zeta/.test(list.spectators[0].displayName) }), [lastList(alfa), lastList(beta)])
  check('Зрителят няма икона „Гледат“ и не е получавал domino_spectators', (await iconCount(zeta)) === 0 && listsOf(zeta).length === 0)

  // ── Списък: ред „{име} гледа вашата игра.“; отваряне/затваряне; снимки ──
  await alfa.locator('[data-dm-viewers-toggle]').click()
  await alfa.waitForSelector('[data-dm-viewers-popover]', { timeout: 3000 })
  const rows = await alfa.locator('[data-dm-viewer-row]').allInnerTexts()
  check('Списъкът: „Zeta… гледа вашата игра.“', rows.length === 1 && /^Zeta\S* гледа вашата игра\.$/.test(rows[0].trim()), rows)
  await shot(alfa, 'i1-desktop-popover')
  await alfa.mouse.click(5, 500)
  check('Натискане навън затваря списъка; иконата остава', (await alfa.locator('[data-dm-viewers-popover]').count()) === 0 && (await iconCount(alfa)) === 1)
  await shot(alfa, 'i2-desktop-icon')
  await beta.locator('[data-dm-viewers-toggle]').click()
  await beta.waitForSelector('[data-dm-viewers-popover]', { timeout: 3000 })
  const fit = await beta.evaluate(() => {
    const rect = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom } }
    const icon = rect('[data-dm-viewers-toggle]'); const pop = rect('[data-dm-viewers-popover]'); const menu = rect('[data-dm-menu]')
    return { icon, pop, menu, vw: innerWidth, vh: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth + 1 }
  })
  check('Телефон: иконата е под „Меню“ и в екрана, списъкът е в екрана, без хоризонтално преливане', fit.icon && fit.pop && fit.menu && fit.icon.t >= fit.menu.b - 0.5 && fit.icon.r <= fit.vw && fit.pop.l >= 0 && fit.pop.r <= fit.vw && fit.pop.b <= fit.vh && !fit.overflow, fit)
  await shot(beta, 'i3-mobile-popover')
  await beta.mouse.click(200, 700)
  await shot(beta, 'i4-mobile-icon')

  // ── Презареждане на играч: пълно състояние + начален списък → иконата веднага, без нов звук ──
  const soundsBeforeReload = await appearSounds(alfa)
  await alfa.reload({ waitUntil: 'domcontentloaded' })
  // След презареждане: задължителният прозорец „Върни се в играта“ → полето иска пълно състояние (cause = request), следвано от началния списък на зрителите.
  await alfa.waitForSelector('[data-domino-active-match-return]', { timeout: 45000 })
  await alfa.locator('[data-domino-active-match-return]').click()
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  const backAgain = await waitIcon(alfa, true, 15000)
  check('Презареждане на играч: иконата е веднага, без нов звук (началният списък е безмълвен)', backAgain && (await appearSounds(alfa)) === 0 && soundsBeforeReload === 1, { icon: backAgain, soundsAfterReload: await appearSounds(alfa) })

  // ── Зрителят си тръгва → иконата изчезва при двамата, без звук ──
  await zeta.locator('[data-dm-back]').click()
  await zeta.waitForSelector('[data-domino-lobby]', { timeout: 15000 })
  check('Зрителят излиза: иконата изчезва при двамата играчи', (await waitIcon(alfa, false)) && (await waitIcon(beta, false)))
  check('Излизането не звучи', (await appearSounds(alfa)) === 0 && (await appearSounds(beta)) === 1)

  // ── Нов зрител → пак икона и звук ──
  await clickTab(zeta, 'playing')
  await startWatching(zeta, matchId)
  check('Повторно „Гледай“: иконата се връща и звучи (преход 0 → 1)', (await waitIcon(alfa, true)) && (await waitIcon(beta, true)) && (await appearSounds(alfa)) === 1 && (await appearSounds(beta)) === 2, [await appearSounds(alfa), await appearSounds(beta)])

  // ── Краят на мача скрива иконата ──
  await beta.locator('[data-dm-back]').click()
  await beta.waitForSelector('[data-dm-modal="leave"]')
  await beta.locator('[data-dm-leave-confirm]').click()
  await alfa.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
  await sleep(500)
  check('Край на мача: иконата „Гледат“ е скрита при победителя', (await iconCount(alfa)) === 0)
  await shot(alfa, 'i5-finished')

  check('Няма JavaScript грешки в страниците', [alfa, beta, zeta].every((page) => page.errors.length === 0), { alfa: alfa.errors, beta: beta.errors, zeta: zeta.errors })
  await browser.close()
  const failed = results.filter((r) => !r.ok).length
  console.log(`\nРЕЗУЛТАТ: ${results.length - failed}/${results.length}  (снимки: ${OUT})`)
  process.exit(failed === 0 ? 0 : 1)
}
main().catch((error) => { console.error(error); process.exit(1) })

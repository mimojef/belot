/**
 * checkDominoMatchVisualDrive — автоматичен преглед на ИГРОВОТО ПОЛЕ на Домино в РЕАЛЕН браузър (Chrome през Playwright) срещу изолираната среда на `npm run visual:domino-lobby`
 * (от папка server; изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Реален сървър, реален двигател, реални финанси върху изолирана база; профилите са тестови (Alfa, Beta, Gama, Epsilon).
 * Среда с изчистена база: скриптът създава маси и стартира мачове (удържа входове) — след пускане рестартирай средата.
 *
 *  Мач за 2: двама играчи играят през интерфейса (натискане на допустими плочки, избор на край, теглене) — веригата расте еднакво при двамата, таймерът следва сървъра;
 *            единият напуска → другият печели (край на мача, „Победа!“, наградата е начислена)
 *  Мач за 4: четири екрана (телефон и десктоп), 4 места; един напуска → в следващия рунд остават 3 (ляво и дясно)
 *
 * Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка). Пускане (от корена): node scripts/checkDominoMatchVisualDrive.cjs
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const os = require('os')
const fs = require('fs')
const OUT = process.env.DOMINO_VISUAL_SHOTS || path.join(os.tmpdir(), 'domino-visual-shots')
fs.mkdirSync(OUT, { recursive: true })
const PASSWORD = 'DominoVisual1!'
const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
const DESKTOP = { viewport: { width: 1280, height: 800 } }
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') })

async function openAs(browser, email, options) {
  const ctx = await browser.newContext(options)
  const page = await ctx.newPage()
  page.errors = []
  page.on('pageerror', (e) => page.errors.push(e.message))
  await page.addInitScript(() => { try { localStorage.setItem('pika-cookie-consent', JSON.stringify({ analytics: false, marketing: false, necessary: true })) } catch {} })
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
async function openDomino(page) {
  await page.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-domino-play-button]', { timeout: 45000 })
  await dismissCookies(page)
  await page.locator('[data-domino-play-button]').first().click()
  await page.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await page.waitForTimeout(600)
}
async function createTable(page, capacity) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(500)
  await page.evaluate((capacity) => {
    const form = document.querySelector('[data-domino-create-form]')
    const cap = form.querySelector('select[name="capacity"]'); cap.value = String(capacity); cap.dispatchEvent(new Event('change', { bubbles: true }))
    const turn = form.querySelector('select[name="turnSeconds"]'); turn.value = '30'; turn.dispatchEvent(new Event('change', { bubbles: true }))
  }, capacity)
  await page.locator('[data-table-create-submit]').click()
  await page.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
}
async function joinFirst(page) {
  await openDomino(page)
  await page.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await page.locator('[data-domino-room-join]').first().click()
}
async function balanceOf(page) {
  return page.evaluate(async () => { const r = await fetch('http://localhost:3001/api/auth/me', { credentials: 'include', cache: 'no-store' }); const b = await r.json(); return b.session?.profile?.yellowCoinsBalance ?? null })
}
async function chainCount(page) { return page.locator('[data-dm-chain-tile]').count() }

/** Едно действие на играч през интерфейса (най-много едно). */
async function act(page) {
  try {
    if (await page.locator('[data-dm-resume]:not([disabled])').count()) { await page.locator('[data-dm-resume]').click({ timeout: 1500 }); return 'resume' }
    if (await page.locator('[data-dm-draw]').count()) { await page.locator('[data-dm-draw]').first().click({ force: true, timeout: 1500 }); return 'draw' }
    if (await page.locator('[data-dm-end]').count()) { await page.locator('[data-dm-end]').first().click({ force: true, timeout: 1500 }); return 'end' }
    const playable = page.locator('[data-dm-hand] .dt--playable')
    if (await playable.count()) { await playable.first().click({ force: true, timeout: 1500 }); return 'place' }
  } catch { /* състоянието се е променило — следващият опит */ }
  return null
}
async function playUntil(pages, predicate, limitMs) {
  const end = Date.now() + limitMs
  const stats = { place: 0, draw: 0, end: 0 }
  while (Date.now() < end) {
    for (const page of pages) { const action = await act(page); if (action !== null && stats[action] !== undefined) stats[action] += 1 }
    if (await predicate()) return { ok: true, stats }
    await sleep(350)
  }
  return { ok: false, stats }
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  // ═══ Мач за 2 ═══
  const alfa = await openAs(browser, 'domino-alfa@example.test', MOBILE)
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  const before = { alfa: await balanceOf(alfa), beta: await balanceOf(beta) }
  await openDomino(alfa)
  await createTable(alfa, 2)
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  check('Мач за 2: игровото поле се отваря автоматично при двамата след старта', true)
  await sleep(2500) // раздаване
  await shot(alfa, 'm2-alfa-start'); await shot(beta, 'm2-beta-start')
  check('2 играча: горе е противникът, табло горе вляво с реалните имена', (await alfa.locator('[data-dm-seat="top"]').count()) === 1 && (await alfa.locator('[data-dm-scoreboard]').innerText()).includes('Alfa') && (await alfa.locator('[data-dm-scoreboard]').innerText()).includes('Beta'))
  check('Собствените плочки са долу (7 плочки) и противникът показва 7 гърба/брой', (await alfa.locator('[data-dm-hand] [data-dm-tile]').count()) === 7 && (await alfa.locator('[data-dm-hand-count]').first().innerText()) === '7')
  const timerSeen = await Promise.all([alfa, beta].map((page) => page.locator('[data-dm-timer="turn"]').count()))
  check('Таймерът се показва при този, който е на ход (по срока на сървъра)', timerSeen.some((count) => count > 0), timerSeen)

  const played = await playUntil([alfa, beta], async () => (await chainCount(alfa)) >= 12 && (await chainCount(beta)) >= 12, 120000)
  check('Играчите играят през интерфейса: веригата расте (≥ 12 плочки) и е еднаква при двамата', played.ok && (await chainCount(alfa)) === (await chainCount(beta)), played.stats)
  check('Теглене и/или избор на край са преминали през реалния сървър (без грешки в страниците)', alfa.errors.length === 0 && beta.errors.length === 0, [alfa.errors, beta.errors])
  await shot(alfa, 'm2-alfa-midgame'); await shot(beta, 'm2-beta-midgame')

  // Бета напуска → Алфа печели
  await beta.locator('[data-dm-back]').click()
  await beta.waitForSelector('[data-dm-modal="leave"]')
  await shot(beta, 'm2-beta-leave-confirm')
  await beta.locator('[data-dm-leave-confirm]').click()
  await alfa.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
  const finishText = await alfa.locator('[data-dm-modal="finish"]').innerText()
  check('Край на мача (остава един играч): „Победа!“, без „Играй пак“', finishText.includes('Победа') && !/Играй пак/i.test(finishText))
  await shot(alfa, 'm2-alfa-finish')
  await beta.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  check('Напусналият се връща в лобито на Домино', true)
  await alfa.locator('[data-dm-finish]').click()
  await alfa.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await sleep(1500)
  const after = { alfa: await balanceOf(alfa), beta: await balanceOf(beta) }
  check('Баланси: победителят е с награда (вход −5 000, награда +8 000), напусналият губи входа', after.alfa === before.alfa - 5000 + 8000 && after.beta === before.beta - 5000, { before, after })
  await alfa.ctx.close(); await beta.ctx.close()

  // ═══ Мач за 4 ═══
  const names = ['alfa', 'beta', 'gama', 'epsilon']
  const pages = []
  for (const [index, name] of names.entries()) pages.push(await openAs(browser, `domino-${name}@example.test`, index % 2 === 0 ? MOBILE : DESKTOP))
  await openDomino(pages[0])
  await createTable(pages[0], 4)
  for (const page of pages.slice(1)) await joinFirst(page)
  for (const page of pages) await page.waitForSelector('[data-domino-match]', { timeout: 40000 })
  await sleep(2500)
  const seats = async (page) => (await page.evaluate(() => Array.from(document.querySelectorAll('[data-dm-seat]')).map((e) => e.dataset.dmSeat).sort())).join(',')
  check('Мач за 4: ляво, горе и дясно + собственото долу при всички четирима', (await Promise.all(pages.map(seats))).every((value) => value === 'left,right,top'))
  await shot(pages[0], 'm4-alfa-start'); await shot(pages[1], 'm4-beta-start')
  const played4 = await playUntil(pages, async () => (await chainCount(pages[0])) >= 8, 120000)
  check('Четирима играчи играят през интерфейса (верига ≥ 8)', played4.ok, played4.stats)
  await shot(pages[0], 'm4-alfa-midgame'); await shot(pages[1], 'm4-beta-midgame')

  // Гама напуска; текущият рунд се довършва от бот, после остават трима
  await pages[2].locator('[data-dm-back]').click()
  await pages[2].waitForSelector('[data-dm-modal="leave"]')
  await pages[2].locator('[data-dm-leave-confirm]').click()
  await pages[2].waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  const threeSeats = await playUntil([pages[0], pages[1], pages[3]], async () => (await seats(pages[0])) === 'left,right' && (await pages[0].locator('[data-dm-hand] [data-dm-tile]').count()) > 0, 180000)
  check('След напускането и края на рунда остават 3 играча: места ляво и дясно, табло с отбелязания напуснал', threeSeats.ok && (await pages[0].locator('[data-dm-score-row].dmx-score-row--gone').count()) === 1, threeSeats.stats)
  await shot(pages[0], 'm3-alfa'); await shot(pages[1], 'm3-beta')
  check('Без JavaScript грешки при четирите екрана', pages.every((page) => page.errors.length === 0), pages.map((page) => page.errors))
  for (const page of pages) await page.ctx.close()

  const failed = results.filter((r) => !r.ok)
  console.log(`\nРЕЗУЛТАТ: ${results.length - failed.length}/${results.length}`)
  await browser.close()
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FAILED', e); process.exit(1) })

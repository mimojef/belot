/**
 * checkDominoStage7GVisualDrive — Етап 7Г на Домино: заключителният подетап на Етап 7 в РЕАЛЕН браузър (Chrome през Playwright) срещу изолираната среда на `npm run visual:domino-lobby` (от папка server;
 * изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Реален сървър, реален двигател, реални финанси върху изолирана база; профилите са тестови (Alfa, Beta).
 * Среда с изчистена база: скриптът създава маса и стартира мач (удържа входове) — след пускане рестартирай средата.
 *
 *  Звуци: „Звуци“ в менюто на полето превключва общата настройка (същият ключ като в Белот/„Свара“)
 *  Задължително връщане: презареждане по средата на мач → „В момента се играе игра с този профил“ + „Върни се в играта“ → полето (мачът не се отваря сам)
 *  Заместване от бот: изтича времето → „Ботът поде играта“ → „Върни се“ → играта продължава
 *  Непотвърден резултат: единият напуска, докато другият е извън линия → при повторно влизане победителят вижда „Победа!“ (не е бил там), потвърждава; балансът се опреснява автоматично (няколко заявки)
 *
 * Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка). Пускане (от корена): node scripts/checkDominoStage7GVisualDrive.cjs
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
  page.meCalls = []
  page.on('pageerror', (e) => page.errors.push(e.message))
  page.on('request', (request) => { if (request.url().includes('/api/auth/me')) page.meCalls.push(Date.now()) })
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
async function act(page) {
  try {
    if (await page.locator('[data-dm-draw]').count()) { await page.locator('[data-dm-draw]').first().click({ force: true, timeout: 1500 }); return 'draw' }
    if (await page.locator('[data-dm-end]').count()) { await page.locator('[data-dm-end]').first().click({ force: true, timeout: 1500 }); return 'end' }
    const playable = page.locator('[data-dm-hand] .dt--playable')
    if (await playable.count()) { await playable.first().click({ force: true, timeout: 1500 }); return 'place' }
  } catch { /* състоянието се е променило — следващият опит */ }
  return null
}
async function playUntil(pages, predicate, limitMs) {
  const end = Date.now() + limitMs
  while (Date.now() < end) {
    for (const page of pages) await act(page)
    if (await predicate()) return true
    await sleep(350)
  }
  return false
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const alfa = await openAs(browser, 'domino-alfa@example.test', MOBILE)
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  const before = { alfa: await balanceOf(alfa), beta: await balanceOf(beta) }
  await openDomino(alfa)
  await createTable(alfa, 2)
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  check('Мач за 2: полето се отваря автоматично при двамата след старта (нов мач от чакалнята не минава през прозореца за връщане)', (await alfa.locator('#domino-active-match-overlay').count()) === 0 && (await beta.locator('#domino-active-match-overlay').count()) === 0)
  await sleep(2500)

  // ── Звуци: настройката в менюто на полето ──
  await alfa.locator('[data-dm-menu]').click()
  await alfa.waitForSelector('[data-dm-sound-toggle]')
  const soundOn = await alfa.locator('[data-dm-sound-toggle]').innerText()
  await alfa.locator('[data-dm-sound-toggle]').click()
  await sleep(300)
  const soundOff = await alfa.locator('[data-dm-sound-toggle]').innerText()
  const stored = await alfa.evaluate(() => localStorage.getItem('pika.belotGameSoundsEnabled'))
  await shot(alfa, 'g7-alfa-menu-sounds')
  check('Звуци: „Звуци“ в менюто превключва общата настройка (същият ключ като в Белот и „Свара“)', /включени/.test(soundOn) && /изключени/.test(soundOff) && stored === 'false', { soundOn, soundOff, stored })
  await alfa.locator('[data-dm-sound-toggle]').click()
  await sleep(300)
  check('Звуци: повторното натискане ги включва пак', (await alfa.evaluate(() => localStorage.getItem('pika.belotGameSoundsEnabled'))) === 'true')
  await alfa.locator('[data-dm-menu-close]').first().click({ force: true }).catch(() => {})

  // ── Играта върви; презареждане → задължителен прозорец ──
  const played = await playUntil([alfa, beta], async () => (await chainCount(alfa)) >= 6 && (await chainCount(beta)) >= 6, 90000)
  check('Играчите играят през интерфейса (веригата ≥ 6 плочки)', played)
  await beta.reload({ waitUntil: 'domcontentloaded' })
  await beta.waitForSelector('#domino-active-match-overlay', { timeout: 40000 })
  await sleep(1500)
  const overlayText = await beta.locator('#domino-active-match-overlay').innerText()
  check('Презареждане: „В момента се играе игра с този профил“ + „Върни се в играта“; мачът НЕ се отваря сам (нужно е изрично действие)', overlayText.includes('В момента се играе игра с този профил') && overlayText.includes('Върни се в играта') && (await beta.locator('[data-domino-match]').count()) === 0)
  await shot(beta, 'g7-beta-return-overlay')
  await beta.locator('[data-domino-active-match-return]').click()
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await sleep(800)
  check('„Върни се в играта“ → игровото поле на същия мач; прозорецът изчезва и не се връща', (await beta.locator('#domino-active-match-overlay').count()) === 0 && (await chainCount(beta)) >= 1)

  // ── Заместване от бот: никой не играе, докато изтече времето на този на ход ──
  let replaced = null
  const stopAt = Date.now() + 70000
  while (Date.now() < stopAt && replaced === null) {
    for (const page of [alfa, beta]) if (await page.locator('[data-dm-modal="bot"]').count()) { replaced = page; break }
    if (replaced === null) await sleep(1000)
  }
  check('Заместване от бот: след изтичане на времето се показва „Ботът поде играта“ с „Върни се“', replaced !== null)
  if (replaced !== null) {
    const botText = await replaced.locator('[data-dm-modal="bot"]').innerText()
    await shot(replaced, 'g7-bot-takeover-window')
    check('Прозорецът за бота: текстът и „Върни се“', botText.includes('Поради изтичане на времето играта беше поета от робот') && botText.includes('Върни се'))
    await replaced.locator('[data-dm-resume]').click()
    await replaced.waitForSelector('[data-dm-modal="bot"]', { state: 'detached', timeout: 20000 }).catch(() => {})
    check('„Върни се“ връща играча в играта (прозорецът се маха)', (await replaced.locator('[data-dm-modal="bot"]').count()) === 0)
  }

  // ── Непотвърден резултат: бета е извън линия, алфа напуска ──
  const betaWasReplaced = replaced === beta
  await beta.ctx.close()
  await sleep(800)
  await alfa.locator('[data-dm-back]').click()
  await alfa.waitForSelector('[data-dm-modal="leave"]')
  await alfa.locator('[data-dm-leave-confirm]').click()
  await alfa.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await sleep(1500)
  const beta2 = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  await beta2.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await beta2.waitForSelector('[data-dm-modal="finish"]', { timeout: 40000 })
  const resultText = await beta2.locator('[data-dm-modal="finish"]').innerText()
  await sleep(1500) // зареждащият екран на приложението е изчезнал (за снимката)
  await shot(beta2, 'g7-beta-unseen-result')
  check('Непотвърден резултат след повторно влизане: победителят (бил извън линия) вижда „Победа!“' + (betaWasReplaced ? ' (след бот)' : ''), resultText.includes('Победа!') && resultText.includes('Останалите играчи напуснаха') && !/Краен резултат/.test(resultText), resultText.slice(0, 120))
  check('Няма прозорец за връщане: мачът е приключил', (await beta2.locator('#domino-active-match-overlay').count()) === 0)
  const callsBefore = beta2.meCalls.length
  await beta2.locator('[data-dm-finish]').click()
  await sleep(9000)
  const newCalls = beta2.meCalls.length - callsBefore
  check('Баланс: след потвърждението клиентът го опреснява автоматично няколко пъти (веднага и със закъснение за асинхронното изплащане)', newCalls >= 3, { newCalls })
  const after = { alfa: await balanceOf(alfa), beta: await balanceOf(beta2) }
  check('Баланси: победителят е с наградата (вход −5 000, награда +8 000), напусналият губи входа', after.beta === before.beta - 5000 + 8000 && after.alfa === before.alfa - 5000, { before, after })
  // повторното влизане не показва резултата пак
  await beta2.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await sleep(4000)
  check('Потвърденият резултат не се показва повторно', (await beta2.locator('[data-dm-modal="finish"]').count()) === 0)
  check('Без грешки в страниците', alfa.errors.length === 0 && beta2.errors.length === 0, [alfa.errors, beta2.errors])

  await alfa.ctx.close(); await beta2.ctx.close()
  await browser.close()
  const failed = results.filter((entry) => !entry.ok).length
  console.log(`\n${results.length - failed} passed, ${failed} failed (screenshots: ${OUT})`)
  process.exit(failed === 0 ? 0 : 1)
}
main().catch((error) => { console.error(error); process.exit(1) })

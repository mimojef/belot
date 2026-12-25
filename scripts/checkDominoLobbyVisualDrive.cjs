/**
 * checkDominoLobbyVisualDrive — автоматичен преглед на лобито на Домино в РЕАЛЕН браузър (Chrome през Playwright) срещу изолираната среда на  * (от папка server; стартирай я в друг терминал и изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Среда с изчистена база: скриптът създава маси и стартира мач — след пускане рестартирай средата.
 * Проверява: достъп (профил без роля, гост), заключен ред „Гласов чат“, заключена маса за 4 с глас, покани, баланс, презареждане („ТВОЯТА МАСА“), премахване, закриване, отказ за малък баланс,
 * автоматичен старт и съобщение за започнал мач. Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка).
 * Пускане (от корена): node scripts/checkDominoLobbyVisualDrive.cjs
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const OUT = process.env.DOMINO_VISUAL_SHOTS || require('path').join(require('os').tmpdir(), 'domino-visual-shots')
require('fs').mkdirSync(OUT, { recursive: true })
const PASSWORD = 'DominoVisual1!'
const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
const DESKTOP = { viewport: { width: 1280, height: 860 } }
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))) }
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') })

async function openAs(browser, email, options) {
  const ctx = await browser.newContext(options)
  const page = await ctx.newPage()
  page.errors = []
  page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message))
  await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' })
  const status = await page.evaluate(async ({ email, password }) => (await fetch('http://localhost:3001/api/auth/login', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).status, { email, password: PASSWORD })
  if (status !== 200) throw new Error('login ' + status)
  page.ctx = ctx
  return page
}
async function clearPrompts(page) {
  for (let i = 0; i < 3; i += 1) {
    const notNow = page.locator('[data-voice-prompt] [data-voice-action="not-now"]').first()
    if (await notNow.count()) { await notNow.click({ force: true }).catch(() => {}); await page.waitForTimeout(250) } else break
  }
}
async function dismissCookies(page) {
  const accept = page.getByRole('button', { name: 'Приеми всички' })
  if (await accept.count()) { await accept.first().click().catch(() => {}); await page.waitForTimeout(300) }
}
async function openDomino(page) {
  await page.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-more-games-grid]', { timeout: 45000 })
  await dismissCookies(page)
  await page.locator('[data-domino-play-button]').first().click()
  await page.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await page.waitForTimeout(600)
}
async function createTable(page, { capacity, locked, manual, voice, entryIndex }) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(700) // опцията „Гласов чат“ се зарежда асинхронно
  await page.evaluate(({ capacity, locked, manual, voice }) => {
    const form = document.querySelector('[data-domino-create-form]')
    const set = (name, want) => { const el = form.querySelector(`input[name="${name}"]`); if (el && el.checked !== want) el.click() }
    set('locked', locked); set('startMode', manual); if (voice !== null) set('voiceEnabled', voice)
    const cap = form.querySelector('select[name="capacity"]'); cap.value = String(capacity); cap.dispatchEvent(new Event('change', { bubbles: true }))
  }, { capacity, locked, manual, voice: voice ?? null })
  await page.locator('[data-table-create-submit]').click()
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const plain = await openAs(browser, 'domino-plain@example.test', MOBILE)
  await plain.goto('http://localhost:5173/games', { waitUntil: 'domcontentloaded' })
  await plain.waitForSelector('[data-more-games-grid]', { timeout: 45000 })
  check('Plain: картата Домино не се вижда', (await plain.locator('[data-domino-play-card]').count()) === 0)
  const plainApi = await plain.evaluate(async () => (await fetch('http://localhost:3001/api/games/domino/access', { credentials: 'include' })).status)
  check('Plain: GET /api/games/domino/access → 403', plainApi === 403, plainApi)
  await plain.goto('http://localhost:5173/games/domino', { waitUntil: 'domcontentloaded' })
  await plain.waitForTimeout(4000)
  check('Plain: директен адрес /games/domino не показва лоби', (await plain.locator('[data-domino-lobby]').count()) === 0, plain.url())
  const anonApi = await (await browser.newContext()).newPage().then(async (p) => { await p.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' }); return p.evaluate(async () => (await fetch('http://localhost:3001/api/games/domino/access', { credentials: 'include' })).status) })
  check('Гост: GET /api/games/domino/access → 401', anonApi === 401, anonApi)

  // Gama (без VIP): форма — заключен ред „Гласов чат“
  const gama = await openAs(browser, 'domino-gama@example.test', MOBILE)
  await openDomino(gama)
  await gama.locator('[data-domino-create-open]').click()
  await gama.waitForSelector('[data-domino-create-form]'); await gama.waitForTimeout(800)
  check('Gama: „Гласов чат“ е заключен (VIP)', (await gama.locator('[data-table-create-voice="vip-required"]').count()) === 1)
  await shot(gama, 's2-gama-form')
  await gama.locator('[data-domino-create-close]').click()

  // Delta (баланс 1000): картата е достъпна, но входът е недостъпен във формата
  const delta = await openAs(browser, 'domino-delta@example.test', DESKTOP)
  await openDomino(delta)
  await delta.locator('[data-domino-create-open]').click()
  await delta.waitForSelector('[data-domino-create-form]'); await delta.waitForTimeout(500)
  await shot(delta, 's2-delta-form')
  await delta.locator('[data-domino-create-close]').click()

  // Alfa: заключена маса за 4 с глас, ръчен старт
  const alfa = await openAs(browser, 'domino-alfa@example.test', MOBILE)
  await openDomino(alfa)
  await createTable(alfa, { capacity: 4, locked: true, manual: true, voice: true })
  await alfa.waitForSelector('[data-domino-waiting]', { timeout: 20000 }); await alfa.waitForTimeout(1500); await shot(alfa, 's2-alfa-voice-prompt'); await clearPrompts(alfa)
  check('Alfa: заключена маса 4 места', (await alfa.locator('[data-table-waiting-seats="4"]').count()) === 1 && (await alfa.locator('[data-table-waiting-locked]').count()) === 1)
  check('Alfa: гласова лента в чакалнята', (await alfa.locator('[data-voice-waiting-strip]').count()) === 1)
  check('Alfa: бутон „Покани приятели“', (await alfa.locator('[data-table-waiting-invite-open]').count()) === 1)
  check('Alfa: „Стартирай“ е заключен (маса не е пълна)', !(await alfa.locator('[data-table-waiting-start]').isEnabled()))
  await shot(alfa, 's2-alfa-waiting-locked')

  // Beta: вижда заключена маса без покана
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  await openDomino(beta)
  await beta.waitForSelector('[data-domino-room]', { timeout: 20000 })
  check('Beta: заключената маса е с 🔒 (необходима покана), без „+“', (await beta.locator('[data-domino-room-locked]').count()) === 1 && (await beta.locator('[data-domino-room-join]').count()) === 0)
  await shot(beta, 's2-beta-list-locked')

  // Покана от Alfa към Beta
  await clearPrompts(alfa)
  await alfa.locator('[data-table-waiting-invite-open]').click()
  await alfa.waitForTimeout(1200)
  await shot(alfa, 's2-alfa-invite-picker')
  const pickerText = await alfa.locator('body').innerText()
  check('Alfa: подборът на приятели показва Beta', pickerText.includes('Beta'))
  const betaRow = alfa.locator('[data-table-invite-friend]').filter({ hasText: 'Beta' }).first()
  let sent = false
  if (await betaRow.count()) { await betaRow.locator('[data-table-invite-send]').click(); sent = true }
  await alfa.waitForTimeout(1200)
  check('Alfa: поканата е изпратена до Beta', sent)
  await beta.waitForTimeout(1500)
  await shot(beta, 's2-beta-invite-popup')
  const accept = beta.locator('[data-table-invite-accept]')
  check('Beta: получава покана с „Приеми“', (await accept.count()) > 0)
  if (await accept.count()) { await accept.first().click(); await beta.waitForTimeout(1500) }
  await shot(beta, 's2-beta-after-accept')
  check('Beta: след приемане масата е отбелязана „Поканен си“ с „+“', (await beta.locator('[data-domino-invited-room]').count()) === 1 && (await beta.locator('[data-domino-room-join]').count()) === 1)
  await beta.locator('[data-domino-room-join]').first().click()
  await beta.waitForSelector('[data-domino-waiting]', { timeout: 20000 }); await beta.waitForTimeout(1500); await clearPrompts(beta)
  check('Beta: седнала в чакалнята', (await beta.locator('[data-domino-waiting]').count()) === 1)
  check('Beta: гласова лента (гласова маса)', (await beta.locator('[data-voice-waiting-strip]').count()) === 1)

  // Delta (малък баланс) опитва да седне? Масата е заключена → нужна покана; Alfa я кани
  // Презареждане на Alfa: „ТВОЯТА МАСА“ + ВЛЕЗ
  await alfa.reload({ waitUntil: 'domcontentloaded' })
  await alfa.waitForSelector('[data-domino-lobby]', { timeout: 45000 }); await alfa.waitForTimeout(1500)
  await dismissCookies(alfa)
  check('Alfa: след презареждане „ТВОЯТА МАСА“ + ВЛЕЗ', (await alfa.locator('[data-domino-own-room-enter]').count()) === 1, await alfa.locator('[data-domino-own-label]').count())
  await shot(alfa, 's2-alfa-after-reload')
  await clearPrompts(alfa)
  await alfa.locator('[data-domino-own-room-enter]').click(); await alfa.waitForTimeout(1200); await clearPrompts(alfa)
  check('Alfa: ВЛЕЗ връща в чакалнята със 2 заети места', (await alfa.locator('[data-table-waiting-occupancy]').innerText()).includes('2/4'))

  // Премахване: Alfa премахва Beta
  await clearPrompts(alfa)
  await alfa.locator('[data-domino-room-kick]').first().click()
  await beta.waitForSelector('[data-domino-lobby-message]', { timeout: 15000 })
  const kicked = await beta.locator('[data-domino-lobby-message]').innerText()
  check('Beta: получава „премахнат от създателя“', kicked.includes('премахнат'), kicked)
  await beta.waitForTimeout(600)
  check('Beta: премахнатата не може да седне пак (⛔)', (await beta.locator('[data-domino-room-removed]').count()) === 1)
  await shot(beta, 's2-beta-removed')

  // Закриване: Alfa напуска → масата се затваря
  await clearPrompts(alfa)
  await alfa.locator('[data-domino-room-leave]').click()
  await alfa.waitForSelector('[data-domino-list-heading]', { timeout: 15000 }); await alfa.waitForTimeout(800)
  check('Alfa: след напускане списъкът няма нейната маса', (await alfa.locator('[data-domino-room]').count()) === 0)
  await beta.waitForTimeout(800)
  check('Beta: списъкът без масата', (await beta.locator('[data-domino-room]').count()) === 0)

  // Баланс: нова отключена маса от Alfa, Delta не може да седне (баланс 1000 < 5000)
  await createTable(alfa, { capacity: 2, locked: false, manual: false, voice: false })
  await alfa.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
  await openDomino(delta)
  await delta.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await delta.locator('[data-domino-room-join]').first().click()
  await delta.waitForSelector('[data-domino-lobby-message]', { timeout: 15000 })
  const deltaMsg = await delta.locator('[data-domino-lobby-message]').innerText()
  check('Delta: отказ за недостатъчен баланс от сървъра', deltaMsg.length > 0, deltaMsg)
  await shot(delta, 's2-delta-refusal')
  check('Delta: не е седнала', (await delta.locator('[data-domino-waiting]').count()) === 0)

  // Автоматичен старт: Beta сяда на масата на Alfa → мачът започва, входът се удържа (балансът се опреснява), и двамата виждат ясно съобщение (полето още го няма)
  await openDomino(beta)
  await beta.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await beta.locator('[data-domino-room-join]').first().click()
  await alfa.waitForSelector('[data-domino-lobby-message]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-lobby-message]', { timeout: 30000 })
  const startedA = await alfa.locator('[data-domino-lobby-message]').innerText()
  const startedB = await beta.locator('[data-domino-lobby-message]').innerText()
  check('Автоматичен старт: и двамата получават съобщение за започнал мач', startedA.includes('Мачът започна') && startedB.includes('Мачът започна'), startedA)
  await alfa.waitForTimeout(1500)
  await shot(alfa, 's2-alfa-after-start')
  check('След старта няма чакалня и няма остаряла маса в списъка', (await alfa.locator('[data-domino-waiting]').count()) === 0 && (await alfa.locator('[data-domino-room]').count()) === 0)

  const errors = { alfa: alfa.errors, beta: beta.errors, delta: delta.errors, gama: gama.errors }
  check('Няма JavaScript грешки в страниците', Object.values(errors).every((list) => list.length === 0), errors)
  const failed = results.filter((r) => !r.ok)
  console.log(`\nРЕЗУЛТАТ: ${results.length - failed.length}/${results.length}`)
  await browser.close()
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FAILED', e); process.exit(1) })

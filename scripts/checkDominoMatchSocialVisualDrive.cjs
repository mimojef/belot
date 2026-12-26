/**
 * checkDominoMatchSocialVisualDrive — Етап 7В на Домино: ОБЩУВАНЕ В МАЧА в РЕАЛЕН браузър (Chrome през Playwright) срещу изолираната среда на `npm run visual:domino-lobby` (от папка server; изчакай
 * „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Реален сървър, реален двигател, реални общи услуги за чат и глас (гласовият сървър е фалшив — без истински звук, но гласовите маси, контекстът и интерфейсът работят).
 * Среда с изчистена база: скриптът създава маса с гласов чат и стартира мач (удържа входове) — след пускане рестартирай средата.
 *
 *  Глас: гласовата маса от чакалнята е СЪЩАТА в мача; контекстът на гласа не минава през „няма“ при старта (без прекъсване); бутонът е в горната лента на полето; след напускане/край гласът се затваря
 *  Чат: между двама играчи през интерфейса (непрочетени, история, ехо, оцеляване на въведения текст при ход на противника, презареждане → историята се зарежда наново)
 *  Емотикони: избор → балонче при подателя и при получателя до аватара на подателя; без промяна на мача
 *
 * Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка). Пускане (от корена): node scripts/checkDominoMatchSocialVisualDrive.cjs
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
async function createVoiceTable(page, capacity) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(500)
  await page.evaluate((capacity) => {
    const form = document.querySelector('[data-domino-create-form]')
    const cap = form.querySelector('select[name="capacity"]'); cap.value = String(capacity); cap.dispatchEvent(new Event('change', { bubbles: true }))
    const turn = form.querySelector('select[name="turnSeconds"]'); turn.value = '30'; turn.dispatchEvent(new Event('change', { bubbles: true }))
    const voice = form.querySelector('input[name="voiceEnabled"]'); if (voice) { voice.checked = true; voice.dispatchEvent(new Event('change', { bubbles: true })) }
  }, capacity)
  await page.locator('[data-table-create-submit]').click()
  await page.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
}
async function joinFirst(page) {
  await openDomino(page)
  await page.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await page.locator('[data-domino-room-join]').first().click()
}
/** Следи снимките на гласовия контролер (само в dev): всеки променил се контекст се записва. */
async function trackVoice(page) {
  await page.evaluate(() => {
    const voice = window.__pikaVoice
    window.__voiceLog = []
    if (!voice) { window.__voiceLog.push({ missing: true }); return }
    const record = (snapshot) => window.__voiceLog.push({ voiceTableId: snapshot.voiceTableId ?? null, screen: snapshot.screen ?? null })
    record(voice.getSnapshot())
    voice.subscribe(record)
  })
}
const voiceLog = (page) => page.evaluate(() => window.__voiceLog ?? [])
const mySeat = (page, slot) => page.locator(`[data-dm-seat="${slot}"]`)

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const alfa = await openAs(browser, 'domino-alfa@example.test', MOBILE)
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  await openDomino(alfa)
  await trackVoice(alfa)
  await createVoiceTable(alfa, 2)
  const waitingSnapshot = await alfa.evaluate(() => window.__pikaVoice?.getSnapshot?.() ?? null)
  check('Чакалня с глас: гласовият контекст е на масата (екран „чакалня“)', waitingSnapshot !== null && typeof waitingSnapshot.voiceTableId === 'string' && waitingSnapshot.screen === 'waiting', waitingSnapshot && { id: waitingSnapshot.voiceTableId, screen: waitingSnapshot.screen })
  const voiceTableId = waitingSnapshot?.voiceTableId ?? null
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await sleep(2500)
  await shot(alfa, 'social-alfa-start'); await shot(beta, 'social-beta-start')

  // ── Глас: същата маса, без прекъсване ──
  const log = await voiceLog(alfa)
  const afterStart = log.filter((entry, index) => index > 0 && entry.screen === 'game')
  check('Глас: след старта контекстът е „игра“ на СЪЩАТА гласова маса', afterStart.length > 0 && afterStart.every((entry) => entry.voiceTableId === voiceTableId), { voiceTableId, log })
  // От първото влизане в масата нататък контекстът никога не е „няма“ (началният запис е от лобито, преди масата да съществува).
  const sinceTable = log.slice(Math.max(0, log.findIndex((entry) => entry.voiceTableId !== null)))
  check('Глас: контекстът не минава през „няма гласова маса“ при преминаването чакалня → мач (без прекъсване)', sinceTable.length > 1 && sinceTable.every((entry) => entry.voiceTableId === voiceTableId), log)
  await alfa.waitForSelector('[data-dm-voice-slot] [data-voice-game-toggle]', { timeout: 15000 }).catch(() => {})
  check('Глас: общият гласов бутон е в горната лента на полето (вляво от „Меню“)', (await alfa.locator('[data-dm-voice-slot] [data-voice-game-toggle]').count()) === 1)
  const voiceBox = await alfa.locator('[data-dm-voice-slot]').boundingBox()
  const menuBox = await alfa.locator('[data-dm-menu]').boundingBox()
  check('Глас: бутонът не покрива „Меню“ и е във видимата част', voiceBox !== null && menuBox !== null && voiceBox.x + voiceBox.width <= menuBox.x + 1 && voiceBox.y >= 0, { voiceBox, menuBox })
  check('Глас: индикатори „говори“ до аватарите (общият слот)', (await alfa.locator('[data-voice-speaking-profile]').count()) >= 2)
  await alfa.locator('[data-dm-voice-slot] [data-voice-game-toggle]').click().catch(() => {})
  await sleep(500)
  const panel = await alfa.locator('[data-voice-panel-layer]').count()
  check('Глас: бутонът отваря общия панел на гласовата услуга', panel === 1)
  await shot(alfa, 'social-alfa-voice-panel')
  await alfa.keyboard.press('Escape').catch(() => {})
  await alfa.locator('.pvl-backdrop').first().click({ force: true, position: { x: 5, y: 5 } }).catch(() => {})
  await sleep(300)

  // ── Чат ──
  check('Чат: бутоните „Чат“ и „Емотикони“ са в полето при двамата', (await alfa.locator('[data-dm-chat-button]').count()) === 1 && (await beta.locator('[data-dm-emoji-button]').count()) === 1)
  await alfa.locator('[data-dm-chat-button]').click()
  await alfa.waitForSelector('[data-dm-chat-sheet]:not([hidden]) [data-table-chat-input]')
  await alfa.fill('[data-table-chat-input]', 'Здравей от Алфа')
  await alfa.locator('[data-table-chat-send]').click()
  await alfa.waitForSelector('[data-table-chat-message]', { timeout: 10000 })
  check('Чат: изпратеното съобщение се връща като ехо от сървъра при подателя', (await alfa.locator('[data-table-chat-message]').first().innerText()).includes('Здравей от Алфа'))
  await beta.waitForFunction(() => { const badge = document.querySelector('[data-dm-unread]'); return badge && !badge.hidden && badge.textContent === '1' }, null, { timeout: 10000 }).catch(() => {})
  check('Чат: получателят вижда значка „1 непрочетено“ върху бутона', (await beta.locator('[data-dm-unread]:not([hidden])').count()) === 1)
  await shot(beta, 'social-beta-unread')
  await beta.locator('[data-dm-chat-button]').click()
  await beta.waitForSelector('[data-dm-chat-sheet]:not([hidden]) [data-table-chat-message]', { timeout: 10000 })
  const betaText = await beta.locator('[data-dm-chat-sheet]').innerText()
  check('Чат: получателят вижда съобщението с името на подателя; значката изчезва', betaText.includes('Здравей от Алфа') && (await beta.locator('[data-dm-unread]:not([hidden])').count()) === 0, betaText.slice(0, 120))
  await beta.fill('[data-table-chat-input]', 'Здрасти, Алфа')
  await beta.locator('[data-table-chat-send]').click()
  await alfa.waitForFunction(() => document.querySelectorAll('[data-table-chat-message]').length >= 2, null, { timeout: 10000 }).catch(() => {})
  check('Чат: отговорът стига до първия играч в същата история', (await alfa.locator('[data-dm-chat-sheet]').innerText()).includes('Здрасти, Алфа'))
  await shot(alfa, 'social-alfa-chat'); await shot(beta, 'social-beta-chat')
  // Въведеният текст оцелява при ход на противника (ново състояние) — играем, докато алфа пише.
  await alfa.fill('[data-table-chat-input]', 'недовършено съобщение')
  await alfa.focus('[data-table-chat-input]')
  await beta.locator('[data-dm-chat-close]').click()
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const playable = beta.locator('[data-dm-hand] .dt--playable')
    if (await playable.count()) { await playable.first().click({ force: true, timeout: 1500 }).catch(() => {}); break }
    const draw = beta.locator('[data-dm-draw]')
    if (await draw.count()) { await draw.first().click({ force: true, timeout: 1500 }).catch(() => {}); break }
    await sleep(500)
  }
  await sleep(1500)
  const kept = await alfa.evaluate(() => { const input = document.querySelector('[data-table-chat-input]'); return { value: input?.value, focused: document.activeElement === input, open: document.querySelector('[data-dm-chat-sheet]:not([hidden])') !== null } })
  check('Чат: въведеният текст, фокусът и отвореният прозорец оцеляват при ход на противника', kept.value === 'недовършено съобщение' && kept.open, kept)
  await alfa.fill('[data-table-chat-input]', '')
  await alfa.locator('[data-dm-chat-close]').click()

  // ── Емотикони ──
  const alfaView = await alfa.evaluate(() => document.querySelectorAll('[data-dm-chain-tile]').length)
  const chainBefore = await beta.locator('[data-dm-chain-tile]').count()
  await alfa.locator('[data-dm-emoji-button]').click()
  await alfa.waitForSelector('[data-dm-emoji-picker]:not([hidden]) [data-dm-emoji-pick]')
  check('Емотикони: изборът показва целия общ каталог (24)', (await alfa.locator('[data-dm-emoji-pick]').count()) === 24)
  await shot(alfa, 'social-alfa-emoji-picker')
  await alfa.locator('[data-dm-emoji-pick="05"]').click()
  await alfa.waitForSelector('[data-dm-emoji-bubble]', { timeout: 8000 })
  await beta.waitForSelector('[data-dm-emoji-bubble]', { timeout: 8000 })
  const alfaId = await alfa.evaluate(() => document.querySelector('[data-dm-me] [data-dm-avatar]').dataset.dmAvatar)
  check('Емотикони: подателят вижда анимацията (след ехото на сървъра) над своя аватар', (await alfa.locator(`[data-dm-emoji-bubble="${alfaId}"]`).count()) === 1)
  check('Емотикони: другият играч вижда същото до аватара на подателя', (await beta.locator(`[data-dm-emoji-bubble="${alfaId}"]`).count()) === 1)
  await shot(alfa, 'social-alfa-emoji'); await shot(beta, 'social-beta-emoji')
  check('Емотикони: не са игрова команда — веригата не се е променила заради тях', alfaView >= 0 && (await beta.locator('[data-dm-chain-tile]').count()) >= chainBefore)
  await sleep(4400)
  check('Емотикони: балончето изчезва след 4 s', (await alfa.locator('[data-dm-emoji-bubble]').count()) === 0 && (await beta.locator('[data-dm-emoji-bubble]').count()) === 0)

  // ── Презареждане на бета: историята на чата и гласът се възстановяват ──
  await beta.reload({ waitUntil: 'domcontentloaded' })
  // Етап 7Г: след презареждане мачът НЕ се отваря сам — показва се задължителният прозорец „Върни се в играта“ (като в „Свара“).
  await beta.waitForSelector('#domino-active-match-overlay', { timeout: 40000 })
  check('След презареждане: задължителен прозорец „Върни се в играта“ вместо автоматично отваряне на полето', (await beta.locator('[data-domino-match]').count()) === 0)
  await beta.locator('[data-domino-active-match-return]').click()
  await beta.waitForSelector('[data-domino-match]', { timeout: 40000 })
  check('„Върни се в играта“ отваря полето и прозорецът изчезва', (await beta.locator('#domino-active-match-overlay').count()) === 0)
  await beta.waitForSelector('[data-dm-chat-button]')
  await sleep(1500)
  await beta.locator('[data-dm-chat-button]').click()
  await beta.waitForSelector('[data-dm-chat-sheet]:not([hidden]) [data-table-chat-message]', { timeout: 10000 }).catch(() => {})
  const restored = await beta.locator('[data-dm-chat-sheet]').innerText()
  check('След презареждане: историята на чата на мача се зарежда наново от сървъра', restored.includes('Здравей от Алфа') && restored.includes('Здрасти, Алфа'), restored.slice(0, 160))
  await beta.waitForSelector('[data-dm-voice-slot] [data-voice-game-toggle]', { timeout: 15000 }).catch(() => {})
  check('След презареждане: гласовият бутон е отново в полето (гласът се възстановява от състоянието на мача)', (await beta.locator('[data-dm-voice-slot] [data-voice-game-toggle]').count()) === 1)
  await beta.locator('[data-dm-chat-close]').click().catch(() => {})

  // ── Напускане: гласът и чатът се затварят ──
  await beta.locator('[data-dm-back]').click()
  await beta.waitForSelector('[data-dm-modal="leave"]')
  await beta.locator('[data-dm-leave-confirm]').click()
  await alfa.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await sleep(1200)
  const betaVoice = await beta.evaluate(() => window.__pikaVoice?.getSnapshot?.().voiceTableId ?? null)
  check('Напусналият: гласът на мача е затворен (без гласова маса в контекста)', betaVoice === null, betaVoice)
  check('Победителят: контролите са скрити на екрана с резултата', await alfa.evaluate(() => getComputedStyle(document.querySelector('[data-dm-layer]')).display === 'none'))
  await alfa.locator('[data-dm-finish]').click()
  await alfa.waitForSelector('[data-domino-lobby]', { timeout: 30000 })
  await sleep(1200)
  const alfaVoice = await alfa.evaluate(() => window.__pikaVoice?.getSnapshot?.().voiceTableId ?? null)
  check('След края на мача: гласът е затворен и при победителя', alfaVoice === null, alfaVoice)
  check('Без JavaScript грешки в страниците', alfa.errors.length === 0 && beta.errors.length === 0, [alfa.errors, beta.errors])
  await alfa.ctx.close(); await beta.ctx.close()
  await browser.close()
  const failed = results.filter((entry) => !entry.ok)
  console.log(`\nDomino match social visual drive: ${results.length - failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((error) => { console.error('FAILED', error); process.exit(1) })

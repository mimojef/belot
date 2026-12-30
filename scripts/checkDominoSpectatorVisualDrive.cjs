/**
 * checkDominoSpectatorVisualDrive — Домино „Гледай“ от край до край в РЕАЛЕН браузър (Chrome през Playwright) срещу РЕАЛНИЯ сървър и клиент.
 *
 * Среда: `npm run visual:domino-lobby` (от папка server; в друг терминал; изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Среда със СВЕЖА база: скриптът създава маси и мачове.
 * Профили: Alfa + Beta играят; Zeta (VIP) гледа на десктоп и телефон; Epsilon (без VIP) проверява прозореца „Наблюдението е VIP функция“.
 *
 * Проверява: бутон „Гледай“ само в „Играещи“ (не в „Чакащи“/„Приключили“, не за собствен мач); без VIP → прозорец и НИКАКВА заявка към сървъра; с VIP → полето се отваря със същия вид (гърбове долу, имена, табло);
 * публичният поток (всички `domino_spectator_update` съобщения) няма скрити стойности (ръце, купчина, slotId, seed) и броячите съвпадат с реалните ръце на играчите; живо проследяване на мача;
 * зрителят НЕ влияе (напускане/команда/емотикон/заявка за състояние през неговата връзка → отказ, мачът продължава, балансът е непроменен); изход → лобито; край на мача → неутрален резултат и „Към лобито“.
 * Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка).
 *
 * Пускане (от корена): node scripts/checkDominoSpectatorVisualDrive.cjs
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const OUT = process.env.DOMINO_VISUAL_SHOTS || path.join(require('os').tmpdir(), 'domino-spectator-shots-e2e')
require('fs').mkdirSync(OUT, { recursive: true })
const PASSWORD = 'DominoVisual1!'
const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
const DESKTOP = { viewport: { width: 1280, height: 860 } }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400))) }
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') })
const FORBIDDEN_KEYS = new Set(['slotId', 'slotIds', 'drawSlotIds', 'seed', 'snapshot', 'botActionAt', 'boneyard', 'hand', 'hands', 'actions', 'voiceTableId', 'voiceSpeak', 'prizeAmount'])

/** Влиза (HTTP), записва всички WS кадри (двете посоки) и позволява вмъкване на кадри към сървъра през същата връзка. */
async function openAs(browser, email, options) {
  const ctx = await browser.newContext(options)
  const page = await ctx.newPage()
  page.errors = []
  page.frames = []
  page.upstream = []
  page.on('pageerror', (e) => page.errors.push('pageerror: ' + e.message))
  await page.addInitScript(() => { try { localStorage.setItem('pika-cookie-consent', JSON.stringify({ analytics: false, marketing: false, necessary: true })) } catch {} })
  await page.routeWebSocket(/:3001\/ws/, (ws) => {
    const server = ws.connectToServer()
    page.serverSocket = server
    server.onMessage((message) => { if (typeof message === 'string') page.frames.push(message); ws.send(message) })
    ws.onMessage((message) => { if (typeof message === 'string') page.upstream.push(message); server.send(message) })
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
const balanceOf = (page) => page.evaluate(async () => { const r = await fetch('http://localhost:3001/api/auth/me', { credentials: 'include', cache: 'no-store' }); const b = await r.json(); return b.session?.profile?.yellowCoinsBalance ?? null })
const clickTab = async (page, tab) => { await page.locator(`[data-domino-lifecycle-tab="${tab}"]`).click(); await page.waitForTimeout(250) }
const chainCount = (page) => page.locator('[data-dm-chain-tile]').count()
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
  while (Date.now() < end) {
    for (const page of pages) await act(page)
    if (await predicate()) return true
    await sleep(350)
  }
  return false
}
const updatesOf = (page) => page.frames.map((frame) => { try { return JSON.parse(frame) } catch { return null } }).filter((message) => message !== null && message.type === 'domino_spectator_update')
function forbiddenKeysIn(value, found = new Set()) {
  if (Array.isArray(value)) { for (const item of value) forbiddenKeysIn(item, found); return found }
  if (value !== null && typeof value === 'object') { for (const [key, inner] of Object.entries(value)) { if (FORBIDDEN_KEYS.has(key)) found.add(key); forbiddenKeysIn(inner, found) } }
  return found
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const alfa = await openAs(browser, 'domino-alfa@example.test', DESKTOP)
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  const zeta = await openAs(browser, 'domino-zeta@example.test', DESKTOP)
  const epsilon = await openAs(browser, 'domino-epsilon@example.test', MOBILE)
  for (const page of [zeta, epsilon]) await openDomino(page)
  const zetaBalance = await balanceOf(zeta)

  // ── Чакаща маса: няма „Гледай“ никъде; мач → бутонът само в „Играещи“ ──
  await openDomino(alfa)
  await createTable(alfa)
  await zeta.waitForTimeout(1200)
  check('Чакаща маса: няма бутон „Гледай“ в „Чакащи“', (await zeta.locator('[data-domino-watch-match]').count()) === 0 && !(await zeta.locator('[data-domino-lobby]').innerText()).includes('Гледай'))
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await zeta.waitForFunction(() => document.querySelector('[data-domino-lifecycle-tab="playing"]')?.getAttribute('data-domino-tab-count') === '1', undefined, { timeout: 20000 })
  check('Мач в „Чакащи“: няма „Гледай“', (await zeta.locator('[data-domino-watch-match]').count()) === 0)
  await clickTab(zeta, 'playing')
  await clickTab(epsilon, 'playing')
  const matchCard = zeta.locator('[data-domino-game][data-domino-game-kind="playing"]').first()
  const matchId = await matchCard.getAttribute('data-domino-game')
  check('„Играещи“: бутон „Гледай“ в картата на играещ мач', (await matchCard.locator('[data-domino-watch-match]').count()) === 1 && /Гледай/.test(await matchCard.locator('[data-domino-watch-match]').innerText()), matchId)
  check('„Играещи“: бутонът е и на телефон', (await epsilon.locator('[data-domino-game][data-domino-game-kind="playing"] [data-domino-watch-match]').count()) === 1)
  await shot(zeta, 'e1-desktop-playing-watch-button'); await shot(epsilon, 'e1-mobile-playing-watch-button')
  const buttonFits = await epsilon.evaluate(() => { const b = document.querySelector('[data-domino-watch-match]').getBoundingClientRect(); return b.left >= 0 && b.right <= window.innerWidth + 1 && b.width > 40 })
  check('Телефон: бутонът „Гледай“ е в рамките на екрана', buttonFits)
  check('Играчите (Alfa, Beta) нямат бутон за собствения си мач (те са на полето)', (await alfa.locator('[data-domino-watch-match]').count()) === 0)

  // ── Без VIP: прозорец, никаква заявка ──
  const upstreamBefore = epsilon.upstream.length
  await epsilon.locator('[data-domino-watch-match]').first().click()
  await epsilon.waitForTimeout(900)
  const vipPopup = await epsilon.evaluate(() => ({ text: document.body.innerText.includes('Наблюдението е VIP функция'), dismiss: document.querySelectorAll('[data-belot-spectator-vip-popup-dismiss]').length }))
  const watchSent = epsilon.upstream.slice(upstreamBefore).filter((frame) => frame.includes('watch_domino_match'))
  check('Без VIP: общият прозорец „Наблюдението е VIP функция“ (като в Свара/Човече) и НИКАКВА заявка watch_domino_match към сървъра', vipPopup.text && vipPopup.dismiss >= 1 && watchSent.length === 0, { vipPopup, watchSent })
  check('Без VIP: полето не се отваря', (await epsilon.locator('[data-domino-match]').count()) === 0)
  await shot(epsilon, 'e2-mobile-vip-required')
  await epsilon.locator('[data-belot-spectator-vip-popup-dismiss]').first().click()
  await epsilon.waitForTimeout(600)
  const afterDismiss = await epsilon.evaluate(() => ({ popup: document.querySelectorAll('[data-belot-spectator-vip-popup-dismiss]').length, lobby: document.querySelectorAll('[data-domino-lobby]').length, playingActive: document.querySelector('[data-domino-lifecycle-tab="playing"]')?.getAttribute('data-active') === 'true', card: document.querySelectorAll('[data-domino-game][data-domino-game-kind="playing"]').length }))
  check('„Затвори“ маха прозореца; лобито остава на „Играещи“ с мача (списъкът не се губи)', afterDismiss.popup === 0 && afterDismiss.lobby === 1 && afterDismiss.card === 1, afterDismiss)

  // ── С VIP: полето се отваря ──
  const upstreamZeta = zeta.upstream.length
  await zeta.locator('[data-domino-watch-match]').first().click()
  await zeta.waitForSelector('[data-domino-match] [data-dm-spectator-hand]', { timeout: 15000 })
  await zeta.waitForTimeout(800)
  const watchFrames = zeta.upstream.slice(upstreamZeta).filter((frame) => frame.includes('watch_domino_match'))
  check('С VIP: една заявка watch_domino_match със правилния мач', watchFrames.length === 1 && JSON.parse(watchFrames[0]).matchId === matchId, watchFrames)
  const board = await zeta.evaluate(() => ({
    names: Array.from(document.querySelectorAll('[data-dm-score-row]')).map((row) => row.textContent ?? ''),
    seats: Array.from(document.querySelectorAll('[data-dm-seat]')).map((el) => el.dataset.dmSeat),
    backs: document.querySelectorAll('[data-dm-spectator-hand] .dtb').length,
    faces: document.querySelectorAll('[data-dm-hand] [data-dm-tile]').length,
    interactive: document.querySelectorAll('[data-dm-tile], [data-dm-draw], [data-dm-end], .dt--playable').length,
    chat: document.querySelectorAll('[data-dm-chat-button], [data-dm-emoji-button]').length,
  }))
  check('Полето: табло с Alfa и Beta, един противник горе, гърбове долу, без лицеви плочки/контроли', board.names.length === 2 && board.names.some((t) => t.includes('Alfa')) && board.names.some((t) => t.includes('Beta')) && JSON.stringify(board.seats) === '["top"]' && board.backs === 7 && board.faces === 0 && board.interactive === 0 && board.chat === 0, board)
  await shot(zeta, 'e3-desktop-spectator-start')

  // ── Играчите играт; зрителят следи на живо ──
  const reached = await playUntil([alfa, beta], async () => (await chainCount(alfa)) >= 6, 90000)
  check('Мачът тече на живо при зрителя: веригата му расте заедно с играчите', reached && (await chainCount(zeta)) === (await chainCount(alfa)), { zeta: await chainCount(zeta), alfa: await chainCount(alfa) })
  await shot(zeta, 'e4-desktop-spectator-live')
  const alfaHand = await alfa.locator('[data-dm-hand] [data-dm-tile]').count()
  const betaHand = await beta.locator('[data-dm-hand] [data-dm-tile]').count()
  await sleep(600)
  const last = updatesOf(zeta).at(-1)
  const counts = Object.fromEntries(last.view.round.players.map((p) => [p.playerId, p.handCount]))
  check('Броячите на зрителя = реалните ръце на играчите (сума)', Object.values(counts).sort().join(',') === [alfaHand, betaHand].sort().join(','), { counts, alfaHand, betaHand })

  // ── Публичният поток: без скрити стойности ──
  const updates = updatesOf(zeta)
  const leaked = new Set()
  for (const update of updates) forbiddenKeysIn(update, leaked)
  check(`Публичният поток (${updates.length} съобщения): няма ръце, купчина, slotId, seed, действия`, updates.length >= 5 && leaked.size === 0, [...leaked])
  check('Всяко съобщение: round.own = null, няма tile/slotId в tile-drawn', updates.every((u) => u.view.round.own === null && u.events.every((event) => event.type !== 'tile-drawn' || (event.tile === undefined && event.slotId === undefined))))
  const framesText = zeta.frames.filter((frame) => frame.includes('domino')).join('\n')
  check('В кадрите към зрителя няма стойности на чужди плочки в ключове за ръка', !/"hand"\s*:|"boneyard"\s*:|"drawSlotIds"\s*:/.test(framesText))

  // ── Зрителят не влияе ──
  const inject = (message) => zeta.serverSocket.send(JSON.stringify(message))
  const framesBefore = zeta.frames.length
  inject({ type: 'submit_domino_command', requestId: 'spec-leave', matchId, command: { type: 'leave' } })
  inject({ type: 'submit_domino_command', requestId: 'spec-place', matchId, command: { type: 'place', roundNo: 1, turnSeq: 1, step: 0, tile: 0 } })
  inject({ type: 'request_domino_match_state', matchId })
  inject({ type: 'send_domino_emoji_reaction', matchId, emojiId: '01' })
  inject({ type: 'acknowledge_domino_result', matchId })
  await sleep(1500)
  const replies = zeta.frames.slice(framesBefore).map((frame) => { try { return JSON.parse(frame) } catch { return null } }).filter(Boolean)
  const errorsOf = replies.filter((message) => message.type === 'domino_match_error')
  check('Команди на зрителя (leave/place) и заявка за състояние → отказ not_a_participant', errorsOf.length >= 3 && errorsOf.every((message) => message.code === 'not_a_participant'), errorsOf.map((message) => message.code))
  check('Зрителят не получава собствено/защитено състояние (domino_match_state) и не прекъсва наблюдението', !replies.some((message) => message.type === 'domino_match_state') && (await zeta.locator('[data-domino-match]').count()) === 1)
  check('Мачът продължава: никой от играчите не е напуснал/елиминиран; няма емотикон на масата', (await alfa.locator('[data-dm-modal="gone"], [data-dm-modal="finish"]').count()) === 0 && (await beta.locator('[data-dm-modal="gone"], [data-dm-modal="finish"]').count()) === 0 && (await alfa.locator('[data-dm-emoji-bubble]').count()) === 0)
  check('Балансът на зрителя е непроменен (без финансови операции)', (await balanceOf(zeta)) === zetaBalance, { before: zetaBalance, after: await balanceOf(zeta) })

  // ── Изход → лобито; наново ──
  await zeta.locator('[data-dm-back]').click()
  await zeta.waitForFunction(() => document.querySelector('[data-domino-match]') === null, undefined, { timeout: 8000 })
  await zeta.waitForSelector('[data-domino-lobby]', { timeout: 8000 })
  const unwatch = zeta.upstream.filter((frame) => frame.includes('unwatch_domino_match'))
  check('„Назад“ → направо в лобито (без потвърждение), изпратен unwatch_domino_match', unwatch.length >= 1 && (await zeta.locator('[data-domino-lobby]').count()) === 1, unwatch.length)
  await zeta.waitForTimeout(700)
  await clickTab(zeta, 'playing')
  check('Лобито: „Играещи“ все още показва мача с „Гледай“', (await zeta.locator('[data-domino-game][data-domino-game-kind="playing"] [data-domino-watch-match]').count()) === 1)
  await zeta.locator('[data-domino-watch-match]').first().click()
  await zeta.waitForSelector('[data-domino-match] [data-dm-spectator-hand]', { timeout: 15000 })
  check('Повторно „Гледай“ към същия мач отваря полето наново', (await chainCount(zeta)) === (await chainCount(alfa)))

  // ── Край на мача: Beta напуска → Alfa печели ──
  await beta.locator('[data-dm-back]').click()
  await beta.waitForSelector('[data-dm-modal="leave"]')
  await beta.locator('[data-dm-leave-confirm]').click()
  await zeta.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
  const finish = await zeta.evaluate(() => ({ text: document.querySelector('[data-dm-modal="finish"]').textContent, neutral: document.querySelector('[data-dm-modal="finish"]').hasAttribute('data-dm-spectator-finish'), prize: document.querySelectorAll('.dmx-prize, .dmx-campaign').length }))
  check('Край на мача: неутрален резултат „Мачът приключи“, победител Alfa, без победа/загуба/награда/кампания', finish.neutral && finish.text.includes('Мачът приключи') && finish.text.includes('Alfa') && !/Победа!|Загуба|Вие победихте/.test(finish.text) && finish.prize === 0, finish)
  await shot(zeta, 'e5-desktop-spectator-finished')
  await zeta.locator('[data-dm-finish]').click()
  await zeta.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
  await zeta.waitForSelector('[data-domino-lobby]')
  await zeta.waitForTimeout(800)
  await clickTab(zeta, 'finished')
  check('Приключилият мач е в „Приключили“ — без бутон „Гледай“', (await zeta.locator('[data-domino-game][data-domino-game-kind="finished"]').count()) === 1 && (await zeta.locator('[data-domino-watch-match]').count()) === 0)
  check('След края балансът на зрителя е непроменен', (await balanceOf(zeta)) === zetaBalance, await balanceOf(zeta))
  const sentAck = zeta.upstream.filter((frame) => /acknowledge_domino_result|submit_domino_command|request_domino_results/.test(frame) && !frame.includes('spec-'))
  check('Зрителят (UI) никога не е пращал команди/потвърждения/резултати', sentAck.length === 0, sentAck)

  // ── Телефон: нов мач, Zeta гледа от телефон ──
  await zeta.ctx.close()
  const zetaMobile = await openAs(browser, 'domino-zeta@example.test', MOBILE)
  await alfa.locator('[data-dm-finish]').click().catch(() => {})
  await alfa.waitForSelector('[data-domino-lobby]', { timeout: 20000 }).catch(() => {})
  await createTable(alfa)
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await openDomino(zetaMobile)
  await zetaMobile.waitForFunction(() => document.querySelector('[data-domino-lifecycle-tab="playing"]')?.getAttribute('data-domino-tab-count') === '1', undefined, { timeout: 20000 })
  await clickTab(zetaMobile, 'playing')
  await zetaMobile.locator('[data-domino-watch-match]').first().click()
  await zetaMobile.waitForSelector('[data-domino-match] [data-dm-spectator-hand]', { timeout: 15000 })
  await playUntil([alfa, beta], async () => (await chainCount(alfa)) >= 4, 60000)
  await zetaMobile.waitForTimeout(800)
  const mobile = await zetaMobile.evaluate(() => {
    const hand = document.querySelector('[data-dm-spectator-hand]').getBoundingClientRect()
    const backs = Array.from(document.querySelectorAll('[data-dm-spectator-hand] .dtb')).map((el) => el.getBoundingClientRect())
    return { handTop: hand.top, vh: window.innerHeight, vw: window.innerWidth, backs: backs.length, inside: backs.every((r) => r.left >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1), overflow: document.documentElement.scrollWidth > window.innerWidth + 1 }
  })
  check('Телефон: ръката от гърбове е долу и в рамките на екрана, без хоризонтално преливане', mobile.backs > 0 && mobile.inside && !mobile.overflow && mobile.handTop > mobile.vh * 0.5, mobile)
  check('Телефон: веригата е същата като при играча', (await chainCount(zetaMobile)) === (await chainCount(alfa)))
  await shot(zetaMobile, 'e6-mobile-spectator-live')
  await zetaMobile.locator('[data-dm-menu]').click()
  await zetaMobile.waitForSelector('[data-dm-menu-sheet]')
  const menu = await zetaMobile.locator('[data-dm-menu-sheet]').innerText()
  check('Менюто на зрителя: „Към лобито“ вместо „Напусни мача“', menu.includes('Към лобито') && !menu.includes('Напусни'), menu)
  await shot(zetaMobile, 'e7-mobile-spectator-menu')
  await zetaMobile.locator('[data-dm-menu-sheet] [data-dm-close-screen]').click()
  await zetaMobile.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
  check('Телефон: „Към лобито“ връща в лобито', (await zetaMobile.locator('[data-domino-lobby]').count()) === 1)

  const errors = { alfa: alfa.errors, beta: beta.errors, zeta: zeta.errors, zetaMobile: zetaMobile.errors, epsilon: epsilon.errors }
  check('Няма JavaScript грешки в страниците', Object.values(errors).every((list) => list.length === 0), errors)
  const failed = results.filter((r) => !r.ok)
  console.log(`\nРЕЗУЛТАТ: ${results.length - failed.length}/${results.length}  (снимки: ${OUT})`)
  await browser.close()
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FAILED', e); process.exit(1) })

/**
 * checkDominoLobbyGamesVisualDrive — разделите „Чакащи“ / „Играещи“ / „Приключили“ на лобито на Домино в РЕАЛЕН браузър (Chrome през Playwright) срещу изолираната среда
 * (`npm run visual:domino-lobby` от папка server; в друг терминал; изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“). Среда със СВЕЖА база: скриптът създава маса, стартира и прекратява мач — след пускане рестартирай средата.
 * Двама наблюдатели стоят в лобито (десктоп и телефон) и не презареждат: броячите и списъците трябва да се обновят от сървърния push при създаване на маса, старт и край на мач.
 * Проверява: табове и броячи, подредба (десктоп — един ред; телефон — „Играещи“+„Приключили“ над „Чакащи“), празни състояния, „Създай игра“ само в „Чакащи“, карта на играещ и на приключил мач
 * (играчи, вход, победител, час на края), възстановяване след презареждане, бутон „Гледай“ само в „Играещи“ (раздел 67). Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка).
 * Пускане (от корена): node scripts/checkDominoLobbyGamesVisualDrive.cjs
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const OUT = process.env.DOMINO_VISUAL_SHOTS || path.join(require('os').tmpdir(), 'domino-games-shots')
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
async function createOpenTable(page) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(700)
  await page.evaluate(() => {
    const form = document.querySelector('[data-domino-create-form]')
    const set = (name, want) => { const el = form.querySelector(`input[name="${name}"]`); if (el && el.checked !== want) el.click() }
    set('locked', false); set('startMode', false)
    const voice = form.querySelector('input[name="voiceEnabled"]'); if (voice && voice.checked) voice.click()
    const cap = form.querySelector('select[name="capacity"]'); cap.value = '2'; cap.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.locator('[data-table-create-submit]').click()
}
/** Броячите на трите таба (по data-атрибути) и кой е активен. */
const tabs = (page) => page.evaluate(() => {
  const out = {}
  document.querySelectorAll('[data-domino-lifecycle-tab]').forEach((el) => { out[el.getAttribute('data-domino-lifecycle-tab')] = { count: Number(el.getAttribute('data-domino-tab-count')), badge: el.querySelector('[data-domino-tab-badge]')?.textContent?.trim(), active: el.getAttribute('data-active') === 'true', label: el.firstElementChild?.textContent?.trim() } })
  return out
})
async function counts(page) { const t = await tabs(page); return [t.waiting?.count, t.playing?.count, t.finished?.count] }
async function waitCounts(page, expected, timeout = 20000) {
  const end = Date.now() + timeout
  let last = null
  while (Date.now() < end) { last = await counts(page); if (JSON.stringify(last) === JSON.stringify(expected)) return { ok: true, last }; await page.waitForTimeout(150) }
  return { ok: false, last }
}
const clickTab = async (page, tab) => { await page.locator(`[data-domino-lifecycle-tab="${tab}"]`).click(); await page.waitForTimeout(250) }
const boxes = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-domino-lifecycle-tab]')].map((el) => { const r = el.getBoundingClientRect(); return [el.getAttribute('data-domino-lifecycle-tab'), { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }] })))

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const gama = await openAs(browser, 'domino-gama@example.test', DESKTOP) // наблюдател, десктоп
  const epsilon = await openAs(browser, 'domino-epsilon@example.test', MOBILE) // наблюдател, телефон
  const delta = await openAs(browser, 'domino-delta@example.test', { viewport: { width: 420, height: 800 } }) // наблюдател, тесен десктоп прозорец (не мобилно устройство)
  const alfa = await openAs(browser, 'domino-alfa@example.test', DESKTOP)
  const beta = await openAs(browser, 'domino-beta@example.test', DESKTOP)
  for (const page of [gama, epsilon, delta]) { await openDomino(page); await clearPrompts(page) }
  const OBS = [['Десктоп', gama, 'desktop'], ['Телефон', epsilon, 'mobile'], ['Тесен прозорец', delta, 'narrow']]

  // ── Начално състояние: три таба, броячи 0/0/0, „Чакащи“ е активен ──
  for (const [name, page, tag] of OBS) {
    const t = await tabs(page)
    check(`${name}: три таба в ред Чакащи → Играещи → Приключили`, JSON.stringify(Object.keys(t)) === JSON.stringify(['waiting', 'playing', 'finished']) && t.waiting.label === 'Чакащи' && t.playing.label === 'Играещи' && t.finished.label === 'Приключили', t)
    check(`${name}: броячи 0/0/0 и бадж = брояч; „Чакащи“ е активен`, JSON.stringify(await counts(page)) === '[0,0,0]' && t.waiting.badge === '0' && t.waiting.active && !t.playing.active && !t.finished.active, t)
    check(`${name}: старият надпис „Чакащи маси (N)“ го няма`, !(await page.locator('[data-domino-lobby]').innerText()).includes('Чакащи маси'))
    check(`${name}: в „Чакащи“ има „Създай игра“`, (await page.locator('[data-domino-create-open]').count()) === 1)
  }
  // Подредба
  const bd = await boxes(gama)
  check('Десктоп: трите таба са на един ред (еднакво y), подредени отляво надясно', bd.waiting.y === bd.playing.y && bd.playing.y === bd.finished.y && bd.waiting.x < bd.playing.x && bd.playing.x < bd.finished.x, bd)
  // Подредбата зависи от варианта (както при „Човече“): светъл мобилен — три равни таба на един ред; тъмен до 480px — „Играещи“+„Приключили“ над „Чакащи“.
  const layout = async (name, page) => {
    const b = await boxes(page)
    const info = await page.evaluate(() => ({ light: document.querySelector('[data-domino-lobby]').getAttribute('data-domino-light') === '1', vw: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth + 1 }))
    if (info.light) {
      const sameRow = b.waiting.y === b.playing.y && b.playing.y === b.finished.y
      const ordered = b.waiting.x < b.playing.x && b.playing.x < b.finished.x
      const fits = b.waiting.x >= 0 && b.finished.x + b.finished.w <= info.vw
      const equal = Math.abs(b.waiting.w - b.playing.w) <= 2 && Math.abs(b.playing.w - b.finished.w) <= 2
      check(`${name}: светъл мобилен вариант — три равни таба на един ред, в рамките на екрана (като „Човече“)`, sameRow && ordered && fits && equal, { b, info })
    } else {
      const top = b.playing.y === b.finished.y && b.playing.x < b.finished.x
      const under = b.waiting.y >= b.playing.y + b.playing.h && b.waiting.w >= b.playing.w * 1.8
      check(`${name}: тъмен вариант до 480px — „Играещи“+„Приключили“ на първия ред, „Чакащи“ под тях на цялата ширина`, top && under, { b, info })
    }
    check(`${name}: няма хоризонтално преливане на страницата`, !info.overflow, info)
  }
  await layout('Телефон', epsilon)
  await layout('Тесен десктоп (420px)', delta)
  await shot(gama, 'g1-desktop-empty-waiting'); await shot(epsilon, 'g1-mobile-empty-waiting')

  // Празни състояния и „Създай игра“ само в „Чакащи“
  for (const [name, page, tag] of OBS) {
    await clickTab(page, 'playing')
    let text = await page.locator('[data-domino-lobby]').innerText()
    check(`${name}: „Играещи“ празно — „В момента няма играещи игри.“, без „Създай игра“`, text.includes('В момента няма играещи игри.') && (await page.locator('[data-domino-create-open]').count()) === 0 && (await tabs(page)).playing.active)
    await shot(page, `g2-${tag}-empty-playing`)
    await clickTab(page, 'finished')
    text = await page.locator('[data-domino-lobby]').innerText()
    check(`${name}: „Приключили“ празно — „В момента няма приключили игри.“, без „Създай игра“`, text.includes('В момента няма приключили игри.') && (await page.locator('[data-domino-create-open]').count()) === 0)
    await clickTab(page, 'waiting')
    check(`${name}: обратно в „Чакащи“ — „Създай игра“ се връща`, (await page.locator('[data-domino-create-open]').count()) === 1)
  }

  // ── Маса → старт → край; наблюдателите НЕ презареждат ──
  await openDomino(alfa); await clearPrompts(alfa)
  await createOpenTable(alfa)
  await alfa.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
  let waited = await Promise.all([waitCounts(gama, [1, 0, 0]), waitCounts(epsilon, [1, 0, 0]), waitCounts(delta, [1, 0, 0])])
  check('Нова маса: „Чакащи“ = 1 при двамата наблюдатели (без презареждане)', waited.every((w) => w.ok), waited.map((w) => w.last))

  await openDomino(beta); await clearPrompts(beta)
  await beta.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await beta.locator('[data-domino-room-join]').first().click()
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  waited = await Promise.all([waitCounts(gama, [0, 1, 0]), waitCounts(epsilon, [0, 1, 0]), waitCounts(delta, [0, 1, 0])])
  check('Старт на мач: „Чакащи“ 0, „Играещи“ 1 при двамата наблюдатели (push, без презареждане)', waited.every((w) => w.ok), waited.map((w) => w.last))

  for (const [name, page, tag] of OBS) {
    await clickTab(page, 'playing')
    const card = page.locator('[data-domino-game][data-domino-game-kind="playing"]').first()
    const text = (await card.innerText()).replace(/\s+/g, ' ')
    check(`${name}: карта на играещ мач — „Играе се“, „Вход“, Alfa и Beta, без победител/край`, text.includes('Играе се') && /Вход/.test(text) && text.includes('Alfa') && text.includes('Beta') && !text.includes('Победител') && (await card.locator('[data-domino-game-winner],[data-domino-game-finished-at]').count()) === 0, text)
    check(`${name}: „Играещи“ има точно един бутон „Гледай“ (раздел 67; не-участник), без други бутони в картата`, (await card.locator('[data-domino-watch-match]').count()) === 1 && /Гледай/.test(text) && (await page.locator('[data-domino-game] button').count()) === 1)
    check(`${name}: картата не излиза извън екрана`, await card.evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1 }))
    await shot(page, `g3-${tag}-playing-card`)
  }

  // Beta напуска → Alfa печели
  await beta.locator('[data-dm-back]').click()
  await beta.waitForSelector('[data-dm-modal="leave"]')
  await beta.locator('[data-dm-leave-confirm]').click()
  await alfa.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
  waited = await Promise.all([waitCounts(gama, [0, 0, 1]), waitCounts(epsilon, [0, 0, 1]), waitCounts(delta, [0, 0, 1])])
  check('Край на мач: „Играещи“ 0, „Приключили“ 1 при двамата наблюдатели (push, без презареждане)', waited.every((w) => w.ok), waited.map((w) => w.last))

  for (const [name, page, tag] of OBS) {
    await clickTab(page, 'finished')
    const card = page.locator('[data-domino-game][data-domino-game-kind="finished"]').first()
    const text = (await card.innerText()).replace(/\s+/g, ' ')
    const finishedAt = await card.locator('[data-domino-game-finished-at]').innerText().catch(() => '')
    check(`${name}: карта на приключил мач — „Приключила“, победител Alfa, час на края, играчите, без „Играе се“`, text.includes('Приключила') && text.includes('Победител') && text.includes('Alfa') && text.includes('Beta') && /\d{2}\.\d{2} \d{2}:\d{2}/.test(finishedAt) && !text.includes('Играе се'), { text, finishedAt })
    const winner = await card.locator('[data-domino-game-winner]').innerText().catch(() => '')
    check(`${name}: победителят е Alfa (Beta напусна)`, winner.includes('Alfa') && !winner.includes('Beta'), winner)
    await shot(page, `g4-${tag}-finished-card`)
  }

  // Напусналият се връща в лобито: списъците се искат наново при отваряне
  await beta.waitForSelector('[data-domino-lobby]', { timeout: 30000 }); await beta.waitForTimeout(800)
  const betaWait = await waitCounts(beta, [0, 0, 1])
  check('Beta (върната в лобито след мача): „Приключили“ = 1 без презареждане', betaWait.ok, betaWait.last)

  // Презареждане: състоянието идва наново от сървъра (заявка при отваряне)
  await gama.reload({ waitUntil: 'domcontentloaded' })
  await gama.waitForSelector('[data-domino-lobby]', { timeout: 45000 }); await dismissCookies(gama); await gama.waitForTimeout(1200)
  const afterReload = await waitCounts(gama, [0, 0, 1])
  check('Презареждане: „Приключили“ = 1 се възстановява от сървъра; „Чакащи“ е активен по подразбиране', afterReload.ok && (await tabs(gama)).waiting.active, afterReload.last)

  // ── Автоматично изтичане на 2-часовия прозорец (без презареждане и без нов push) ──
  // Реалното изтичане е след 2 часа: подменя се само `serverNow` в ОТГОВОРА на сървъра, така че мачът да изглежда приключил преди (2 часа − EXPIRY_MS). Контролерът, таймерът и прерисуването са истинските.
  let errors_extra = {}
  const EXPIRY_MS = 5000
  await gama.ctx.close() // освобождава връзката на Gama (една активна връзка на профил)
  const watcher = await openAs(browser, 'domino-gama@example.test', DESKTOP)
  let listMessages = 0
  await watcher.routeWebSocket(/:3001\/ws/, (ws) => {
    const server = ws.connectToServer()
    server.onMessage((message) => {
      if (typeof message === 'string' && message.includes('"domino_games_list"')) {
        try {
          const parsed = JSON.parse(message)
          listMessages += 1
          if (Array.isArray(parsed.finished) && parsed.finished.length > 0) {
            parsed.serverNow = Math.min(...parsed.finished.map((game) => game.finishedAt)) + 2 * 60 * 60 * 1000 - EXPIRY_MS
            ws.send(JSON.stringify(parsed))
            return
          }
        } catch { /* предава се непроменено */ }
      }
      ws.send(message)
    })
    ws.onMessage((message) => server.send(message))
    ws.onClose((code, reason) => server.close({ code, reason }))
    server.onClose((code, reason) => ws.close({ code, reason }))
  })
  await openDomino(watcher); await clearPrompts(watcher)
  await watcher.evaluate(() => { window.__noReloadMarker = 'same-document' })
  const seenAt = Date.now()
  const appeared = await waitCounts(watcher, [0, 0, 1], 15000)
  check('Изтичане: приключилият мач е видим при отваряне (още е в прозореца)', appeared.ok, appeared.last)
  await clickTab(watcher, 'finished')
  check('Изтичане: картата на мача е в „Приключили“, преди да изтече', (await watcher.locator('[data-domino-game][data-domino-game-kind="finished"]').count()) === 1)
  const gone = await waitCounts(watcher, [0, 0, 0], 20000)
  const goneAfter = Date.now() - seenAt
  check('Изтичане: броячът „Приключили“ става 0 САМ (без презареждане и без нов push)', gone.ok, { last: gone.last, ms: goneAfter })
  check(`Изтичане: не по-рано от срока (~${EXPIRY_MS / 1000} s) и не със закъснение`, gone.ok && goneAfter >= EXPIRY_MS - 1500 && goneAfter <= EXPIRY_MS + 6000, goneAfter)
  const afterText = await watcher.locator('[data-domino-lobby]').innerText()
  check('Изтичане: разделът показва „В момента няма приключили игри.“, картата е изчезнала', afterText.includes('В момента няма приключили игри.') && (await watcher.locator('[data-domino-game]').count()) === 0)
  check('Изтичане: същата страница (без презареждане) и само един списък от сървъра (без нов push)', (await watcher.evaluate(() => window.__noReloadMarker)) === 'same-document' && listMessages === 1, { listMessages })
  check('Изтичане: „Чакащи“ и „Играещи“ не са засегнати; „Създай игра“ не се показва в „Приключили“', JSON.stringify(await counts(watcher)) === '[0,0,0]' && (await watcher.locator('[data-domino-create-open]').count()) === 0)
  await shot(watcher, 'g5-desktop-after-expiry')
  errors_extra = { watcher: watcher.errors }

  // Нов мач на същата маса-конфигурация не е нужен; „Чакащи“ остава работещ: Alfa създава нова маса → „Чакащи“ 1, „Приключили“ 1
  await alfa.locator('[data-dm-modal="finish"]').waitFor({ timeout: 5000 }).catch(() => {})
  const errors = { gama: gama.errors, epsilon: epsilon.errors, delta: delta.errors, alfa: alfa.errors, beta: beta.errors, ...errors_extra }
  check('Няма JavaScript грешки в страниците', Object.values(errors).every((list) => list.length === 0), errors)
  const failed = results.filter((r) => !r.ok)
  console.log(`\nРЕЗУЛТАТ: ${results.length - failed.length}/${results.length}  (снимки: ${OUT})`)
  await browser.close()
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FAILED', e); process.exit(1) })

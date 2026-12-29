/**
 * checkDominoDrawSequenceVisualDrive — ЖИВА проверка (реален сървър + реален Chrome през Playwright, двама играчи) на две неща в игровото поле на Домино:
 *
 *   A. Последователността при задължително теглене след ход на противник: плочката каца → червени „−“ в двата края → (~600 ms) прозорец за теглене.
 *      Прозорецът НЕ се появява, докато някоя плочка още лети; червените знаци не са интерактивни; видът/анимацията им са като на зелените „+“ (само цвят и знак).
 *   B. Първата стойност на МОЯ брояч при начало на хода спрямо срока на сървъра (`data-started`/`data-deadline`) — при чист часовник и при часовник на клиента, изостанал/избързал с `SKEW_MS`
 *      (както на компютър без синхронизация на времето). Печата загубата на време между началото на хода (сървър) и момента, в който играчът го вижда.
 *
 * Среда: от папка server `npm run visual:domino-lobby` (изчакай „ДОМИНО — ЛОКАЛЕН ВИЗУАЛЕН ТЕСТ“); след пускане рестартирай средата (скриптът напуска мача в края, но балансите се променят).
 * Пускане (от корена): `node scripts/checkDominoDrawSequenceVisualDrive.cjs`
 *   TURN_SECONDS (5|10|15|20|30, по подразбиране 5) — времето за ход на масата;  SKEW_MS (по подразбиране 0) — отместване на часовника на играча Alfa (отрицателно = изостава);
 *   MIN_DRAWS (по подразбиране 2) — колко последователности „теглене след плочка на противник“ да се наблюдават;  MAX_MS (по подразбиране 240000) — таван на играта.
 *   Снимки: DOMINO_VISUAL_SHOTS (по подразбиране временна папка).
 */
const { chromium } = require('../node_modules/playwright-core')
const path = require('path')
const os = require('os')
const fs = require('fs')
const OUT = process.env.DOMINO_VISUAL_SHOTS || path.join(os.tmpdir(), 'domino-visual-shots')
fs.mkdirSync(OUT, { recursive: true })
const PASSWORD = 'DominoVisual1!'
const TURN_SECONDS = Number(process.env.TURN_SECONDS || 5)
const SKEW_MS = Number(process.env.SKEW_MS || 0)
const MIN_DRAWS = Number(process.env.MIN_DRAWS || 2)
const MAX_MS = Number(process.env.MAX_MS || 240000)
const DESKTOP = { viewport: { width: 1280, height: 800 } }
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Вграден в страницата наблюдател: записва във времето полетите на плочки, червените знаци, прозореца за теглене и началото на МОЯ ход (първата стойност на брояча). */
function pageInstrumentation(skewMs) {
  const RealDate = Date
  const realNow = () => RealDate.now()
  window.__realNow = realNow
  if (skewMs !== 0) {
    // Часовникът на този компютър върви с отместване спрямо сървъра (Date.now() и new Date() без аргументи).
    const Shifted = class extends RealDate {
      constructor(...args) { if (args.length === 0) super(RealDate.now() + skewMs); else super(...args) }
      static now() { return RealDate.now() + skewMs }
    }
    // eslint-disable-next-line no-global-assign
    Date = Shifted
  }
  const events = []
  window.__dmEvents = events
  const now = () => performance.now()
  let lastStarted = null
  const sample = (kind) => {
    const flying = document.querySelectorAll('[data-dm-chain-tile].dmx-flying').length
    const modal = document.querySelector('[data-dm-modal="draw"]') !== null
    if (kind !== undefined) events.push({ k: kind, t: now(), flying, modal })
    if (modal && flying > 0) events.push({ k: 'violation-modal-over-flight', t: now(), flying })
    const mine = document.querySelector('.dmx-me-row [data-dm-timer="turn"]')
    if (mine !== null) {
      const started = mine.getAttribute('data-started')
      if (started !== lastStarted) {
        lastStarted = started
        const clock = mine.querySelector('[data-dm-clock]')
        events.push({ k: 'myturn', t: now(), started: Number(started), deadline: Number(mine.getAttribute('data-deadline')), text: clock ? clock.textContent : null, realNow: realNow(), drawModal: modal })
      }
    } else lastStarted = null
  }
  const start = () => {
    let stopSeen = false
    let modalSeen = false
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          const el = record.target
          if (!el.hasAttribute('data-dm-chain-tile')) continue // само плочките на веригата (полетът на изтеглената плочка към ръката е по замисъл при отворен прозорец)
          const was = (record.oldValue || '').includes('dmx-flying')
          const is = el.classList.contains('dmx-flying')
          if (!was && is) events.push({ k: 'fly-start', t: now(), tile: el.getAttribute('data-dm-chain-tile') })
          if (was && !is) events.push({ k: 'fly-end', t: now(), tile: el.getAttribute('data-dm-chain-tile') })
        }
      }
      const stop = document.querySelectorAll('.dmx-end--stop').length
      const modal = document.querySelector('[data-dm-modal="draw"]') !== null
      if (stop > 0 && !stopSeen) events.push({ k: 'stop-on', t: now(), count: stop, flying: document.querySelectorAll('[data-dm-chain-tile].dmx-flying').length, modal })
      if (stop === 0 && stopSeen) events.push({ k: 'stop-off', t: now() })
      stopSeen = stop > 0
      if (modal && !modalSeen) events.push({ k: 'modal-on', t: now(), flying: document.querySelectorAll('[data-dm-chain-tile].dmx-flying').length, stop })
      if (!modal && modalSeen) events.push({ k: 'modal-off', t: now() })
      modalSeen = modal
      sample()
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start()
}

async function openAs(browser, email, skewMs) {
  const ctx = await browser.newContext(DESKTOP)
  await ctx.addInitScript(pageInstrumentation, skewMs)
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
async function createTable(page, turnSeconds) {
  await page.locator('[data-domino-create-open]').click()
  await page.waitForSelector('[data-domino-create-form]')
  await page.waitForTimeout(500)
  await page.evaluate((turn) => {
    const form = document.querySelector('[data-domino-create-form]')
    const cap = form.querySelector('select[name="capacity"]'); cap.value = '2'; cap.dispatchEvent(new Event('change', { bubbles: true }))
    const select = form.querySelector('select[name="turnSeconds"]'); select.value = String(turn); select.dispatchEvent(new Event('change', { bubbles: true }))
  }, turnSeconds)
  await page.locator('[data-table-create-submit]').click()
  await page.waitForSelector('[data-domino-waiting]', { timeout: 20000 })
}
async function joinFirst(page) {
  await openDomino(page)
  await page.waitForSelector('[data-domino-room-join]', { timeout: 20000 })
  await page.locator('[data-domino-room-join]').first().click()
}
/** Едно действие на играч през интерфейса (най-много едно). */
async function act(page) {
  try {
    if (await page.locator('[data-dm-draw]').count()) { await page.locator('[data-dm-draw]').first().click({ force: true, timeout: 1500 }); return 'draw' }
    if (await page.locator('[data-dm-end]').count()) { await page.locator('[data-dm-end]').first().click({ force: true, timeout: 1500 }); return 'end' }
    const playable = page.locator('[data-dm-hand] .dt--playable')
    if (await playable.count()) { await playable.first().click({ force: true, timeout: 1500 }); return 'place' }
  } catch { /* състоянието се е променило — следващият опит */ }
  return null
}
const eventsOf = (page) => page.evaluate(() => window.__dmEvents.slice())
/** Колко последователности „червени знаци → прозорец“ има в записа. */
const drawSequences = (events) => {
  const sequences = []
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].k !== 'stop-on') continue
    const modal = events.slice(index).find((event) => event.k === 'modal-on')
    const flyEnd = [...events.slice(0, index)].reverse().find((event) => event.k === 'fly-end')
    sequences.push({ stopAt: events[index].t, modalAt: modal ? modal.t : null, flyEndAt: flyEnd ? flyEnd.t : null, stopFlying: events[index].flying, stopModal: events[index].modal, modalFlying: modal ? modal.flying : null })
  }
  return sequences
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  console.log(`TURN_SECONDS=${TURN_SECONDS} SKEW_MS(Alfa)=${SKEW_MS} MIN_DRAWS=${MIN_DRAWS}`)
  const alfa = await openAs(browser, 'domino-alfa@example.test', SKEW_MS)
  const beta = await openAs(browser, 'domino-beta@example.test', 0)
  await openDomino(alfa)
  await createTable(alfa, TURN_SECONDS)
  await joinFirst(beta)
  await alfa.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await beta.waitForSelector('[data-domino-match]', { timeout: 30000 })
  await sleep(2500)

  let shotTaken = false
  let nonInteractive = null
  const end = Date.now() + MAX_MS
  while (Date.now() < end) {
    for (const page of [alfa, beta]) await act(page)
    // Снимка и проверка на неинтерактивността в момента на червените знаци (без прозорец).
    for (const [name, page] of [['alfa', alfa], ['beta', beta]]) {
      if (nonInteractive !== null) break
      if ((await page.locator('.dmx-end--stop').count()) > 0 && (await page.locator('[data-dm-modal="draw"]').count()) === 0) {
        const probe = await page.evaluate(() => {
          const marker = document.querySelector('.dmx-end--stop')
          const box = marker.getBoundingClientRect()
          const topAtCenter = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          const stopStyle = getComputedStyle(marker)
          const area = document.querySelector('[data-dm-chain]')
          const probeGreen = document.createElement('button')
          probeGreen.className = 'dmx-end'
          probeGreen.setAttribute('style', marker.getAttribute('style'))
          probeGreen.innerHTML = '<span>+</span>'
          area.appendChild(probeGreen)
          const greenStyle = getComputedStyle(probeGreen)
          const keys = ['animationName', 'animationDuration', 'animationTimingFunction', 'animationIterationCount', 'borderTopWidth', 'borderTopStyle', 'borderRadius', 'width', 'height', 'fontWeight', 'zIndex', 'position', 'display']
          const same = Object.fromEntries(keys.map((key) => [key, stopStyle[key] === greenStyle[key]]))
          const colors = { stop: { border: stopStyle.borderTopColor, shadow: stopStyle.boxShadow }, green: { border: greenStyle.borderTopColor, shadow: greenStyle.boxShadow } }
          const text = { stop: marker.textContent, green: probeGreen.textContent }
          const clickable = { dataDmEnd: marker.hasAttribute('data-dm-end'), disabled: marker.disabled, pointerEvents: stopStyle.pointerEvents, hitIsMarker: topAtCenter === marker || marker.contains(topAtCenter) }
          probeGreen.remove()
          return { same, colors, text, clickable, count: document.querySelectorAll('.dmx-end--stop').length }
        })
        nonInteractive = { name, ...probe }
        await page.screenshot({ path: path.join(OUT, `draw-seq-${name}-stop-markers.png`) })
        shotTaken = true
      }
    }
    const [ea, eb] = await Promise.all([eventsOf(alfa), eventsOf(beta)])
    if (drawSequences(ea).length + drawSequences(eb).length >= MIN_DRAWS && nonInteractive !== null) break
    await sleep(120)
  }
  // Още малко игра, за да се изиграят/запишат последните събития.
  await sleep(1500)
  const evAlfa = await eventsOf(alfa)
  const evBeta = await eventsOf(beta)
  const all = [['alfa', evAlfa], ['beta', evBeta]]

  // ── A. Последователността при теглене ──
  const sequences = all.flatMap(([name, events]) => drawSequences(events).map((sequence) => ({ name, ...sequence })))
  console.log('— A. последователности (ms между събитията):', JSON.stringify(sequences.map((s) => ({ who: s.name, flyEnd_to_stop: s.flyEndAt === null ? null : Math.round(s.stopAt - s.flyEndAt), stop_to_modal: s.modalAt === null ? null : Math.round(s.modalAt - s.stopAt), modalFlying: s.modalFlying }))))
  check(`A1. наблюдавани последователности „червени знаци → прозорец“ (≥ ${MIN_DRAWS})`, sequences.length >= MIN_DRAWS, sequences.length)
  check('A2. червените знаци се появяват СЛЕД края на полета (никоя плочка не лети в този миг)', sequences.length > 0 && sequences.every((s) => s.stopFlying === 0 && s.flyEndAt !== null && s.stopAt >= s.flyEndAt - 5))
  check('A3. в мига на червените знаци прозорецът за теглене още НЕ е отворен', sequences.length > 0 && sequences.every((s) => s.stopModal === false))
  check('A4. прозорецът се отваря ≈ 600 ms след червените знаци (550–900 ms) и без летяща плочка', sequences.length > 0 && sequences.every((s) => s.modalAt !== null && s.modalAt - s.stopAt >= 550 && s.modalAt - s.stopAt <= 900 && s.modalFlying === 0), sequences.map((s) => s.modalAt === null ? null : Math.round(s.modalAt - s.stopAt)))
  const violations = all.flatMap(([name, events]) => events.filter((event) => event.k === 'violation-modal-over-flight').map((event) => ({ name, t: Math.round(event.t) })))
  check('A5. НИКОГА няма прозорец за теглене, докато плочка още лети', violations.length === 0, violations)
  check('A6. червените знаци са два (по един във всеки край), без бутона „+“ в този миг', nonInteractive !== null && nonInteractive.count === 2, nonInteractive && nonInteractive.count)
  check('A7. червените знаци не са интерактивни: изключен бутон, без data-dm-end, pointer-events:none, не получават натискане', nonInteractive !== null && nonInteractive.clickable.disabled === true && nonInteractive.clickable.dataDmEnd === false && nonInteractive.clickable.pointerEvents === 'none' && nonInteractive.clickable.hitIsMarker === false, nonInteractive && nonInteractive.clickable)
  check('A8. видът и анимацията са като на зелените „+“ (размер, форма, рамка, анимация, ниво) — различават се само цветът и знакът', nonInteractive !== null && Object.values(nonInteractive.same).every(Boolean) && nonInteractive.text.stop === '−' && nonInteractive.text.green === '+' && nonInteractive.colors.stop.border !== nonInteractive.colors.green.border, nonInteractive && { same: nonInteractive.same, text: nonInteractive.text, colors: nonInteractive.colors })
  check('A9. няма грешки в страниците', alfa.errors.length === 0 && beta.errors.length === 0, [alfa.errors, beta.errors])

  // ── B. Първата стойност на брояча при начало на моя ход ──
  const turns = all.flatMap(([name, events]) => events.filter((event) => event.k === 'myturn' && !event.drawModal).map((event) => {
    const total = event.deadline - event.started
    const shown = event.text === null ? null : Number(event.text.split(':')[0]) * 60 + Number(event.text.split(':')[1])
    return { name, total, shown, lossMs: Math.round(event.realNow - event.started) }
  }))
  const placeTurns = turns.filter((turn) => turn.total === TURN_SECONDS * 1000)
  const byName = (name) => placeTurns.filter((turn) => turn.name === name)
  const fmt = (list) => ({ turns: list.length, shown: [...new Set(list.map((turn) => turn.shown))].sort(), loss_ms: list.length === 0 ? null : { min: Math.min(...list.map((t) => t.lossMs)), max: Math.max(...list.map((t) => t.lossMs)) } })
  console.log('— B. срок на сървъра = началото + ' + TURN_SECONDS + ' s; първа показана стойност на МОЯ брояч при начало на ход:')
  console.log('   Alfa (часовник ' + (SKEW_MS === 0 ? 'точен' : SKEW_MS + ' ms') + '):', JSON.stringify(fmt(byName('alfa'))))
  console.log('   Beta (часовник точен)              :', JSON.stringify(fmt(byName('beta'))))
  check(`B1. срокът на сървъра е точно ${TURN_SECONDS} s от началото на хода (за всички наблюдавани ходове за поставяне)`, placeTurns.length > 0 && turns.filter((turn) => turn.total !== TURN_SECONDS * 1000 && turn.total !== 30000).length === 0, turns.map((turn) => turn.total))
  const maxShown = (list) => (list.length === 0 ? null : Math.max(...list.map((turn) => turn.shown)))
  check(`B2. Beta (точен часовник): първата стойност е ≤ ${TURN_SECONDS} (не надвишава времето за ход)`, byName('beta').length > 0 && maxShown(byName('beta')) <= TURN_SECONDS, fmt(byName('beta')))
  check(`B3. Alfa${SKEW_MS === 0 ? '' : ' (часовник с отместване ' + SKEW_MS + ' ms)'}: първата стойност е ≤ ${TURN_SECONDS} (не надвишава времето за ход)`, byName('alfa').length > 0 && maxShown(byName('alfa')) <= TURN_SECONDS, fmt(byName('alfa')))
  // Загубата (от началото на хода до момента, в който играчът го вижда) — само за играча с точен часовник; тя е мрежа + рисуване.
  check('B4. Beta вижда хода си в рамките на 400 ms от началото му (времето не се губи в анимации, раздаване или теглене)', byName('beta').length > 0 && byName('beta').every((turn) => turn.lossMs <= 400), byName('beta').map((turn) => turn.lossMs))

  // ── Край: Beta напуска → без активен мач ──
  try {
    // Програмно натискане (прозорец за теглене може да покрива бутона „Назад“ в този миг).
    await beta.evaluate(() => document.querySelector('[data-dm-back]').click())
    await beta.waitForSelector('[data-dm-modal="leave"]', { timeout: 5000 })
    await beta.evaluate(() => document.querySelector('[data-dm-leave-confirm]').click())
    await alfa.waitForSelector('[data-dm-modal="finish"]', { timeout: 30000 })
    await alfa.evaluate(() => document.querySelector('[data-dm-finish]').click())
  } catch (error) { console.log('(край на мача не е изчистен автоматично: ' + error.message + ')') }
  await alfa.ctx.close(); await beta.ctx.close(); await browser.close()
  const failed = results.filter((result) => !result.ok)
  console.log(`\nDomino draw sequence + turn clock (live): ${results.length - failed.length} passed, ${failed.length} failed (снимки: ${OUT}${shotTaken ? '' : ', без снимка на знаци'})`)
  process.exit(failed.length === 0 ? 0 : 1)
}
main().catch((error) => { console.error(error); process.exit(1) })

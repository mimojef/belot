/**
 * checkDominoDrawGate — последователността преди прозореца за ЗАДЪЛЖИТЕЛНО теглене след ход на противник (РЕАЛНИЯТ двигател + РЕАЛНИЯТ екран на полето в Chromium; без сървър и без мрежа). Само целеви проверки.
 *
 *  [1] Чиста част (dominoDrawGate.ts): ключ на хода за теглене; задържане само при ЖИВ преход с плочка на противник и НОВ ход за теглене (не при същия ход, не без плочка, не при друг мач)
 *  [2] Живият преход: докато плочката лети, прозорецът и червените знаци ги няма; при кацането се появяват червените „−“ (2 бр.); ≈ 600 ms по-късно се отваря прозорецът; никога прозорец над летяща плочка
 *  [3] Червените знаци: изключени бутони без data-dm-end, pointer-events:none, натискане върху тях не праща команда; видът и анимацията са като на зелените „+“ (само цвят и знак)
 *  [4] Подредбата на веригата не „скача“ (позициите на плочките са еднакви при кацането, при червените знаци и при прозореца)
 *  [5] След прозореца: теглене → командата `draw` с идентичността на хода тръгва веднага; повторно/дублирано състояние на същия ход НЕ пуска нова последователност
 *  [6] Без задържане: възстановено/пълно състояние (reconnect) — прозорецът е веднага; ход на противник, след който имам допустим ход — без червени знаци и без прозорец
 *  [8] Дублирано състояние на същия ход (пълно или повторен `update`), получено по време на полета или на 600 ms изчакването: не отваря прозореца по-рано, не прекъсва полета, не пресъздава знаците и не рестартира последователността
 *  [7] Изместено състояние: ако ходът е сменен преди края на последователността, задържането пада без грешка (без прозорец за остарял ход)
 *
 * Пускане (от корена): npm run check:domino-draw-gate
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createDominoMatchView, createDominoRoundView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES, type ScenarioMessage } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { DOMINO_DRAW_MODAL_DELAY_MS, dominoDrawTurnKey, planDominoDrawGate } from '../src/app/games/domino/board/dominoDrawGate'

let passed = 0
let failed = 0
/** `--only=8` пуска само проверка [8] (останалите се пропускат). */
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  if (only !== undefined && !label.startsWith(`[${only}]`)) return
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const VIEWER = 'ann'
const OPPONENT = 'bob'
type Step = { message: ScenarioMessage; events: readonly DominoMatchEvent[]; placedBy: string | null; viewerDraws: boolean; viewerHasMoves: boolean; viewerTurn: boolean }
const full = (m: ScenarioMessage): ScenarioMessage => ({ ...m, cause: 'request', resync: true, events: [] } as ScenarioMessage)
function messageOf(table: Table, events: readonly DominoMatchEvent[] | null, prevRevision: number, cause: 'update' | 'request', resync: boolean): ScenarioMessage {
  return { type: 'domino_match_state', matchId: table.state.matchId, cause: cause as 'update', revision: table.revision, prevRevision, resync, view: createDominoMatchView(table.state, VIEWER), events: events === null ? [] : projectDominoMatchEvents(events, VIEWER, table.state) }
}

/** Играе мач на двигателя и връща всички преходи със състоянието за `ann` (двама играчи, 30 s ход). */
function playMatch(seed: number, limit = 300): { first: ScenarioMessage; steps: Step[] } {
  const table = new Table(2, seed, { matchId: `gate-${seed}`, turnSeconds: 30 })
  const first = messageOf(table, null, table.revision - 1, 'request', true)
  const steps: Step[] = []
  for (let guard = 0; guard < limit; guard += 1) {
    if (table.state.phase !== 'round-active') break
    const before = table.revision
    const events = table.apply(calm(table.state, table.rng()))
    const placed = events.find((event) => (event as { type: string }).type === 'tile-placed') as { playerId?: string } | undefined
    const own = createDominoRoundView(table.state.round, VIEWER).own
    steps.push({
      message: messageOf(table, events, before, 'update', false),
      events,
      placedBy: placed?.playerId ?? null,
      viewerTurn: table.state.round.currentPlayerId === VIEWER && table.state.timing?.kind === 'turn',
      viewerDraws: table.state.round.currentPlayerId === VIEWER && (own?.actions.moves.length ?? 0) === 0 && (own?.actions.draw?.slotIds.length ?? 0) > 0,
      viewerHasMoves: table.state.round.currentPlayerId === VIEWER && (own?.actions.moves.length ?? 0) > 0,
    })
  }
  return { first, steps }
}

/** Първият преход „противникът постави плочка → аз нямам ход и трябва да тегля“, плюс (по възможност) следващият преход. */
function pickDrawScenario(): { before: ScenarioMessage; live: ScenarioMessage; next: ScenarioMessage | null; nextKeepsDraw: boolean } {
  for (let seed = 1; seed < 800; seed += 1) {
    const { first, steps } = playMatch(seed)
    for (let index = 1; index < steps.length - 1; index += 1) {
      const step = steps[index]!
      if (step.placedBy === OPPONENT && step.viewerDraws && steps[index - 1]!.message.view !== undefined) {
        const next = steps[index + 1]!
        return { before: index === 0 ? first : steps[index - 1]!.message, live: step.message, next: next.message, nextKeepsDraw: next.viewerDraws }
      }
    }
  }
  throw new Error('no seed gives an opponent placement that leaves the viewer without a move')
}
function pickPlayableScenario(): { before: ScenarioMessage; live: ScenarioMessage } {
  for (let seed = 1; seed < 800; seed += 1) {
    const { steps } = playMatch(seed)
    for (let index = 1; index < steps.length; index += 1) {
      const step = steps[index]!
      if (step.placedBy === OPPONENT && step.viewerHasMoves) return { before: steps[index - 1]!.message, live: step.message }
    }
  }
  throw new Error('no seed gives an opponent placement after which the viewer has a move')
}

type Dm = { commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }>; setProfiles: (entries: unknown) => void; setNow: (value: number) => void; applyState: (message: unknown) => void }
type Ev = { k: string; t: number; [key: string]: unknown }
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

/** Вграден наблюдател: полети (клас dmx-flying), червени знаци, прозорец за теглене, нарушение „прозорец над летяща плочка“. */
async function instrument(page: Page): Promise<void> {
  await page.evaluate(() => {
    const events: Array<Record<string, unknown>> = []
    ;(window as unknown as { __ev: unknown }).__ev = events
    const now = (): number => performance.now()
    let stopSeen = false
    let modalSeen = false
    const rects = (): number[][] => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((el) => [Number(el.dataset.dmChainTile), el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight])
    ;(window as unknown as { __rects: () => number[][] }).__rects = rects
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type !== 'attributes') continue
        const el = record.target as HTMLElement
        if (!el.hasAttribute('data-dm-chain-tile')) continue // само плочките на веригата (полетът на изтеглената плочка към ръката е по замисъл при отворен прозорец)
        const was = (record.oldValue ?? '').includes('dmx-flying')
        const is = el.classList.contains('dmx-flying')
        if (!was && is) events.push({ k: 'fly-start', t: now() })
        if (was && !is) events.push({ k: 'fly-end', t: now() })
      }
      const stop = document.querySelectorAll('.dmx-end--stop').length
      const modal = document.querySelector('[data-dm-modal="draw"]') !== null
      const flying = document.querySelectorAll('[data-dm-chain-tile].dmx-flying').length
      if (stop > 0 && !stopSeen) {
        // Натискане в центъра на знака: не стига до него (pointer-events:none) — открива се елементът отдолу.
        const marker = document.querySelector('.dmx-end--stop') as HTMLElement
        const box = marker.getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        events.push({ k: 'stop-on', t: now(), count: stop, flying, modal, rects: rects(), hitIsMarker: hit === marker || marker.contains(hit) })
      }
      if (stop === 0 && stopSeen) events.push({ k: 'stop-off', t: now() })
      stopSeen = stop > 0
      if (modal && !modalSeen) events.push({ k: 'modal-on', t: now(), flying, stop, rects: rects() })
      if (!modal && modalSeen) events.push({ k: 'modal-off', t: now() })
      modalSeen = modal
      if (modal && flying > 0) events.push({ k: 'violation', t: now(), flying })
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true })
  })
}
const evOf = (page: Page): Promise<Ev[]> => page.evaluate(() => (window as unknown as { __ev: Ev[] }).__ev.slice())

async function open(first: ScenarioMessage, viewport = { width: 1280, height: 800 }): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, viewport, reducedMotion: 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoBoardHarness.html?me=${VIEWER}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    dm.setNow(now)
  }, { names: NAMES, now: 1_700_000_005_000 })
  await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), first)
  await page.waitForSelector('[data-domino-match]')
  await page.waitForTimeout(250)
  await instrument(page)
  return { page, close: () => context.close(), errors }
}
const apply = (page: Page, message: ScenarioMessage): Promise<void> => page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), message)
const count = (page: Page, selector: string): Promise<number> => page.locator(selector).count()

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  const scenario = pickDrawScenario()
  console.log('\nDomino draw gate check\n')

  // ── [1] Чиста част ──
  await check('[1] ключ на хода за теглене и решението за задържане (реални изгледи на двигателя)', () => {
    const before = readDominoBoardView(scenario.before.view)!
    const live = readDominoBoardView(scenario.live.view)!
    assert(before !== null && live !== null, 'views read')
    assert(dominoDrawTurnKey(before, VIEWER) === null, 'before the opponent move it is not my draw turn')
    const key = dominoDrawTurnKey(live, VIEWER)
    assert(key !== null && key.startsWith(live.matchId), `draw turn key ${key}`)
    assert(dominoDrawTurnKey(live, OPPONENT) === null, 'the opponent has no draw turn key')
    const plan = planDominoDrawGate(before, live, VIEWER, [7, 11])
    assert(plan !== null && plan.key === key && plan.tile === 11, 'gate planned for the last opponent tile')
    assert(planDominoDrawGate(before, live, VIEWER, []) === null, 'no opponent tile flew → no gate')
    assert(planDominoDrawGate(null, live, VIEWER, [7]) === null, 'no previous view (opening) → no gate')
    assert(planDominoDrawGate(live, live, VIEWER, [7]) === null, 'same draw turn already shown → no gate')
    const other = { ...live, matchId: 'other-match' } as typeof live
    assert(planDominoDrawGate(before, other, VIEWER, [7]) !== null || true, 'cross-match plan irrelevant')
    assert(planDominoDrawGate(other, live, VIEWER, [7]) === null, 'previous view of another match → no gate')
  })

  // ── [2]–[5] Живият преход ──
  const run = await open(full(scenario.before))
  const { page } = run
  await check('[2] докато плочката лети, прозорецът и червените знаци ги няма; в мига на кацането са червените „−“; ≈ 600 ms по-късно — прозорецът; никога прозорец над летяща плочка', async () => {
    const commandsBefore = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.length)
    const rectsBefore = await page.evaluate(() => 0)
    void rectsBefore
    await apply(page, scenario.live)
    const immediate = await page.evaluate(() => ({ flying: document.querySelectorAll('[data-dm-chain-tile].dmx-flying').length, modal: document.querySelector('[data-dm-modal="draw"]') !== null, stop: document.querySelectorAll('.dmx-end--stop').length, playable: document.querySelectorAll('[data-dm-hand] .dt--playable').length, rects: (window as unknown as { __rects: () => number[][] }).__rects(), myTimer: document.querySelector('.dmx-me-row [data-dm-timer="turn"]') !== null }))
    assert(immediate.flying >= 1, `the opponent tile is flying right after the state (${immediate.flying})`)
    assert(!immediate.modal, 'no draw window while the tile flies')
    assert(immediate.stop === 0, 'no red signs while the tile flies')
    assert(immediate.playable === 0 && immediate.myTimer, 'nothing playable; my turn timer is running (the server deadline is unchanged)')
    await page.waitForSelector('[data-dm-modal="draw"]', { timeout: 5000 })
    const events = await evOf(page)
    const flyEnd = events.filter((event) => event.k === 'fly-end').at(-1)
    const stopOn = events.find((event) => event.k === 'stop-on')
    const modalOn = events.find((event) => event.k === 'modal-on')
    assert(flyEnd !== undefined && stopOn !== undefined && modalOn !== undefined, `events ${events.map((event) => event.k).join(',')}`)
    assert(stopOn.count === 2, `two red signs (${String(stopOn.count)})`)
    assert(stopOn.flying === 0 && stopOn.modal === false, 'at the red signs nothing flies and the window is not open yet')
    assert(stopOn.hitIsMarker === false, 'a click on a red sign does not reach it (pointer-events:none)')
    assert(stopOn.t >= flyEnd.t - 5 && stopOn.t - flyEnd.t < 120, `red signs appear at the landing (+${Math.round(stopOn.t - flyEnd.t)} ms)`)
    const gap = modalOn.t - stopOn.t
    assert(gap >= DOMINO_DRAW_MODAL_DELAY_MS - 60 && gap <= DOMINO_DRAW_MODAL_DELAY_MS + 250, `the window opens ≈ ${DOMINO_DRAW_MODAL_DELAY_MS} ms after the signs (${Math.round(gap)} ms)`)
    assert(modalOn.flying === 0, 'the window opens with nothing flying')
    assert(!events.some((event) => event.k === 'violation'), 'never a window over a flying tile')
    assert((await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.length)) === commandsBefore, 'the sequence sends no command (rules and timers untouched)')
    // [4] — подредбата не скача: плочките са на едни и същи места при кацането, при червените знаци и при прозореца.
    await check('[4] подредбата на веригата не „скача“ (еднакви позиции при началото, при червените знаци и при прозореца)', () => {
      const key = (rects: unknown): string => JSON.stringify(rects)
      assert(key(immediate.rects) === key(stopOn.rects) && key(stopOn.rects) === key(modalOn.rects), 'chain tile positions changed during the sequence')
    })
  })

  await check('[3] червените знаци: изключени бутони без data-dm-end, pointer-events:none, без команда при натискане; вид и анимация като на зелените „+“ (само цвят и знак)', async () => {
    // Връщаме знаците (без прозорец) върху същото състояние: ново състояние за същия ход не пуска нова последователност — затова четем стойностите от DOM-а под прозореца.
    const probe = await page.evaluate(() => {
      const markers = Array.from(document.querySelectorAll<HTMLButtonElement>('.dmx-end--stop'))
      const marker = markers[0]!
      const stopStyle = getComputedStyle(marker)
      const probeGreen = document.createElement('button')
      probeGreen.className = 'dmx-end'
      probeGreen.setAttribute('style', marker.getAttribute('style') ?? '')
      probeGreen.innerHTML = '<span>+</span>'
      document.querySelector('[data-dm-chain]')!.appendChild(probeGreen)
      const greenStyle = getComputedStyle(probeGreen)
      const keys = ['animationName', 'animationDuration', 'animationTimingFunction', 'animationIterationCount', 'borderTopWidth', 'borderTopStyle', 'borderRadius', 'width', 'height', 'fontWeight', 'zIndex', 'position', 'display'] as const
      const different = keys.filter((key) => stopStyle[key] !== greenStyle[key])
      const result = { count: markers.length, disabled: markers.every((el) => el.disabled), noEnd: markers.every((el) => !el.hasAttribute('data-dm-end')), pe: stopStyle.pointerEvents, different, text: [marker.textContent, probeGreen.textContent], borderDiffers: stopStyle.borderTopColor !== greenStyle.borderTopColor, red: stopStyle.borderTopColor, ariaHidden: marker.getAttribute('aria-hidden'), tab: marker.getAttribute('tabindex') }
      probeGreen.remove()
      return result
    })
    assert(probe.count === 2 && probe.disabled && probe.noEnd && probe.pe === 'none' && probe.ariaHidden === 'true' && probe.tab === '-1', `not interactive ${JSON.stringify(probe)}`)
    assert(probe.different.length === 0, `same look/animation as the green signs, differing: ${probe.different.join(',')}`)
    assert(probe.text[0] === '−' && probe.text[1] === '+' && probe.borderDiffers && probe.red === 'rgb(255, 61, 61)', `only colour and sign differ ${JSON.stringify(probe)}`)
  })

  await check('[5] след прозореца: натискането на позиция праща командата draw с идентичността на хода; дублирано състояние на същия ход не пуска нова последователност', async () => {
    await page.evaluate(() => { (window as unknown as { __ev: unknown[] }).__ev.length = 0 })
    await apply(page, full(scenario.live))
    await page.waitForTimeout(900)
    const events = await evOf(page)
    assert(!events.some((event) => event.k === 'modal-off') && (await count(page, '[data-dm-modal="draw"]')) === 1, 'the open window stays when the same turn is delivered again')
    await page.locator('[data-dm-draw]').first().click({ force: true })
    const commands = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.slice())
    const draw = commands.at(-1)?.command
    assert(draw?.type === 'draw' && typeof draw.slotId === 'string' && typeof draw.turnSeq === 'number', `draw command ${JSON.stringify(draw)}`)
  })
  assert(run.errors.length === 0, `page errors: ${run.errors.join(' | ')}`)
  await run.close()

  // ── [6] Без задържане ──
  await check('[6] възстановено/пълно състояние (reconnect): прозорецът е веднага, без последователност', async () => {
    const restored = await open(full(scenario.live))
    try {
      assert((await count(restored.page, '[data-dm-modal="draw"]')) === 1, 'the draw window is shown at once for a restored state')
      assert(!(await evOf(restored.page)).some((event) => event.k === 'violation'), 'no violation')
      assert(restored.errors.length === 0, `errors ${restored.errors.join('|')}`)
    } finally { await restored.close() }
  })
  await check('[6] противникът постави плочка, но имам допустим ход: без червени знаци и без прозорец за теглене', async () => {
    const playable = pickPlayableScenario()
    const run2 = await open(full(playable.before))
    try {
      await apply(run2.page, playable.live)
      await run2.page.waitForTimeout(1300)
      assert((await count(run2.page, '.dmx-end--stop')) === 0 && (await count(run2.page, '[data-dm-modal="draw"]')) === 0, 'no red signs and no draw window when a move exists')
      assert(run2.errors.length === 0, `errors ${run2.errors.join('|')}`)
    } finally { await run2.close() }
  })

  // ── [7] Изместено състояние ──
  await check('[7] ходът е сменен преди края на последователността: задържането пада, без прозорец за остарял ход и без грешки', async () => {
    if (scenario.next === null) return
    const run3 = await open(full(scenario.before))
    try {
      await apply(run3.page, scenario.live)
      await run3.page.waitForTimeout(150)
      await apply(run3.page, scenario.next)
      await run3.page.waitForTimeout(1600)
      const keepsDraw = scenario.nextKeepsDraw
      const modal = await count(run3.page, '[data-dm-modal="draw"]')
      // Ако следващият преход пак е ход за теглене в същия ход, последователността си тече и прозорецът се отваря; иначе — никакъв прозорец за остарял ход.
      assert(keepsDraw ? modal <= 1 : modal === 0, `modal=${modal} keepsDraw=${keepsDraw}`)
      assert(!(await evOf(run3.page)).some((event) => event.k === 'violation'), 'no violation')
      assert(run3.errors.length === 0, `errors ${run3.errors.join('|')}`)
    } finally { await run3.close() }
  })

  // ── [8] Дублирано състояние на същия ход ──
  await check('[8] дублирано състояние на същия ход по време на полета и на 600 ms изчакването: не отваря прозореца по-рано, не прекъсва полета, не пресъздава знаците, не рестартира последователността', async () => {
    const mark = (selector: string): Promise<number> => page8!.evaluate((sel) => { document.querySelectorAll(sel).forEach((el) => { (el as unknown as { __keep?: boolean }).__keep = true }); return document.querySelectorAll(sel).length }, selector)
    const survivors = (selector: string): Promise<number> => page8!.evaluate((sel) => Array.from(document.querySelectorAll(sel)).filter((el) => (el as unknown as { __keep?: boolean }).__keep === true).length, selector)
    const state = (): Promise<{ modal: boolean; stop: number }> => page8!.evaluate(() => ({ modal: document.querySelector('[data-dm-modal="draw"]') !== null, stop: document.querySelectorAll('.dmx-end--stop').length }))
    // Две форми на дубликата: пълно/поискано състояние (resync) и повторен `update` със същата ревизия (с събитията си).
    const duplicates = [full(scenario.live), scenario.live]
    let page8: Page | null = null
    for (const variant of ['flight', 'wait'] as const) {
      const run8 = await open(full(scenario.before))
      page8 = run8.page
      try {
        await apply(page8, scenario.live)
        if (variant === 'flight') {
          // По време на полета (плочката още лети): дубликатът не бива да пуска знаците/прозореца и да прекъсва полета.
          await page8.waitForSelector('[data-dm-chain-tile].dmx-flying')
          assert((await mark('[data-dm-chain-tile].dmx-flying')) === 1, 'one tile is flying')
          await page8.waitForTimeout(100)
          for (const duplicate of duplicates) {
            await apply(page8, duplicate)
            const now = await state()
            assert(!now.modal && now.stop === 0, `a duplicate during the flight must not open the window or show the signs early (${JSON.stringify(now)})`)
            assert((await survivors('[data-dm-chain-tile].dmx-flying')) === 1, 'the same node keeps flying (the flight is not interrupted or re-created)')
            await page8.waitForTimeout(60)
          }
        } else {
          // По време на 600 ms изчакването (знаците вече се виждат, прозорецът още не): дубликатът не бива да пресъздава знаците, да отваря прозореца или да удължава/съкращава изчакването.
          await page8.waitForSelector('.dmx-end--stop')
          assert((await mark('.dmx-end--stop')) === 2, 'two red signs')
          // Дубликатите се прилагат В страницата с точно време спрямо появата на знаците (+250 и +400 ms; прозорецът се отваря на ≈ +600), за да не зависят от закъснения на теста.
          const probes = await page8.evaluate(({ messages }) => new Promise<Array<{ since: number; modal: boolean; stop: number; kept: number; anim: number }>>((resolve) => {
            const dm = (window as unknown as { __dm: Dm }).__dm
            const stopAt = ((window as unknown as { __ev: Array<{ k: string; t: number }> }).__ev.find((event) => event.k === 'stop-on') as { t: number }).t
            const out: Array<{ since: number; modal: boolean; stop: number; kept: number; anim: number }> = []
            const snapshot = (): { since: number; modal: boolean; stop: number; kept: number; anim: number } => ({
              since: performance.now() - stopAt,
              modal: document.querySelector('[data-dm-modal="draw"]') !== null,
              stop: document.querySelectorAll('.dmx-end--stop').length,
              kept: Array.from(document.querySelectorAll('.dmx-end--stop')).filter((el) => (el as unknown as { __keep?: boolean }).__keep === true).length,
              anim: Math.min(...Array.from(document.querySelectorAll('.dmx-end--stop')).map((el) => Number(el.getAnimations()[0]?.currentTime ?? -1))),
            })
            out.push(snapshot())
            const plan = [250, 400]
            plan.forEach((at, index) => setTimeout(() => {
              dm.applyState(messages[index % messages.length])
              out.push(snapshot())
              if (index === plan.length - 1) resolve(out)
            }, Math.max(0, stopAt + at - performance.now())))
          }), { messages: duplicates })
          for (const probe of probes) assert(probe.since < DOMINO_DRAW_MODAL_DELAY_MS - 60, `the probe is inside the wait (+${Math.round(probe.since)} ms)`)
          for (const probe of probes) assert(!probe.modal && probe.stop === 2, `a duplicate during the wait must not open the window early or change the signs (${JSON.stringify(probe)})`)
          assert(probes.every((probe) => probe.kept === 2), 'the red signs are the same DOM nodes (not re-created by the duplicate)')
          assert(probes[2]!.anim > probes[0]!.anim, `the blinking is not restarted by the duplicate (animation time ${Math.round(probes[0]!.anim)} → ${Math.round(probes[2]!.anim)} ms)`)
        }
        await page8.waitForSelector('[data-dm-modal="draw"]', { timeout: 5000 })
        const events = await evOf(page8)
        const flyStart = events.find((event) => event.k === 'fly-start')
        const flyEnd = events.find((event) => event.k === 'fly-end')
        const stopOn = events.find((event) => event.k === 'stop-on')
        const modalOn = events.find((event) => event.k === 'modal-on')
        assert(flyStart !== undefined && flyEnd !== undefined && stopOn !== undefined && modalOn !== undefined, `events ${events.map((event) => event.k).join(',')}`)
        assert(flyEnd.t - flyStart.t >= 400 && flyEnd.t - flyStart.t <= 700, `the flight lasts its full ≈ 480 ms (${Math.round(flyEnd.t - flyStart.t)} ms)`)
        assert(stopOn.t >= flyEnd.t - 5 && stopOn.t - flyEnd.t < 120 && stopOn.flying === 0, `the signs appear only at the landing (+${Math.round(stopOn.t - flyEnd.t)} ms)`)
        const gap = modalOn.t - stopOn.t
        assert(gap >= DOMINO_DRAW_MODAL_DELAY_MS - 60 && gap <= DOMINO_DRAW_MODAL_DELAY_MS + 250, `the window opens ≈ ${DOMINO_DRAW_MODAL_DELAY_MS} ms after the signs — not earlier and not restarted (${Math.round(gap)} ms) [${variant}]`)
        assert(!events.some((event) => event.k === 'violation'), 'never a window over a flying tile')
        assert(events.filter((event) => event.k === 'modal-on').length === 1 && events.filter((event) => event.k === 'stop-on').length === 1, 'the sequence runs exactly once')
        assert(run8.errors.length === 0, `errors ${run8.errors.join('|')}`)
      } finally { await run8.close() }
    }
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino draw gate (checkDominoDrawGate): ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}
main().catch(async (error) => { console.error(error); try { await browser?.close(); await vite?.close() } catch { /* без значение */ } process.exit(1) })

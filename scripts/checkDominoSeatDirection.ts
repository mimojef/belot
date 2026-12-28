/**
 * checkDominoSeatDirection — визуалната посока на играта в Домино е ОБРАТНО на часовниковата стрелка, както в Белот и Свара: долу → дясно → горе → ляво → долу
 * (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи от РЕАЛНИЯ двигател; без сървър и без мрежа). Само целеви проверки. Редът на ходовете и на раздаването в двигателя не се променя.
 *
 *  [1] Модел (Node): за 4, 3 (след напускане на един) и 2 (след напускане на двама) оставащи — от гледната точка на ВСЕКИ участник собственото място е долу, а следващите в реда на масата са
 *      4 → дясно, горе, ляво; 3 → дясно, ляво; 2 → горе; за напусналия (без място в рунда) — същите позиции по реда на рунда. Редът на играчите в изгледа е точно сървърният `playerOrder`
 *  [2] Реален екран (мобилен и десктоп): ъглите на местата около масата растат обратно на часовниковата стрелка в реда на масата (4, 3 и 2 играча, след елиминиране; от гледната точка на двама различни участници)
 *  [3] Раздаване (реално време): плочките излитат към местата в реда на масата — собственото, после дясно, горе, ляво (4 играча; 3 след елиминиране) — и всяко място получава плочка във всеки кръг в този ред
 *
 * Пускане (от корена): npm run check:domino-seat-direction
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createDominoMatchView, dominoDealMsForPlayers, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { computeDominoSeats } from '../src/app/games/domino/board/dominoBoardModel'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
function eq(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual); const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${message}: expected ${b}, got ${a}`)
}
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

/** Обратно на часовниковата стрелка по реда на масата след мен (Белот/Свара): 2 оставащи → горе; 3 → дясно, ляво; 4 → дясно, горе, ляво. */
const EXPECTED_AFTER_ME: Readonly<Record<number, readonly string[]>> = { 2: ['top'], 3: ['right', 'left'], 4: ['right', 'top', 'left'] }

type Message = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
const productTable = (n: 2 | 4, seed: number, options: ConstructorParameters<typeof Table>[2] = {}): Table => new Table(n, seed, { dealMs: dominoDealMsForPlayers(n), ...options })
const message = (table: Table, viewer: string, cause: Message['cause'] = 'update', events: readonly DominoMatchEvent[] = []): Message => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision: table.revision - 1, resync: cause !== 'update', view: createDominoMatchView(table.state, viewer), events: projectDominoMatchEvents(events, viewer, table.state),
})
const viewOf = (table: Table, viewer: string) => readDominoBoardView(JSON.parse(JSON.stringify(createDominoMatchView(table.state, viewer))))!

/** Мач за четирима, от който напускат `leavers` в първия рунд; върната е маса в раздаването на първия следващ рунд (с оставащите играчи). */
function tableAfterLeaves(leavers: readonly string[], salt: string, phase: 'deal' | 'turn' = 'deal'): Table {
  for (let seed = 1; seed < 80; seed += 1) {
    const table = productTable(4, seed, { matchId: `sd-${salt}-${seed}`, turnSeconds: 10, targetScore: 400 })
    try {
      table.until((s) => s.timing !== null && s.timing.kind === 'turn' && s.round.status === 'playing')
      for (const playerId of leavers) table.apply({ kind: 'leave', playerId, at: table.state.updatedAt + 5 })
      if (table.until((s) => s.timing !== null && s.timing.kind === phase && s.roundNo >= 2 && s.round.playerOrder.length === 4 - leavers.length)) return table
    } catch { /* следващият seed */ }
  }
  throw new Error('no seed reaches the next round after the eliminations')
}

// ═══ Браузър ═══
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dm = { alignClock: (t: number) => void; setProfiles: (e: unknown) => void; applyState: (m: unknown) => void }
const VIEWPORTS = {
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
} as const
type ViewportName = keyof typeof VIEWPORTS

async function open(viewport: ViewportName, me: string): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[viewport], reducedMotion: 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoDealHarness.html?me=${me}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate((names) => (window as unknown as { __dm: Dm }).__dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  return { page, close: () => context.close(), errors }
}

type SeatPoint = { slot: string; playerId: string; cx: number; cy: number }
/** Центровете на местата на екрана (след края на раздаването); собственото място е ръката долу. */
async function seatPoints(page: Page): Promise<{ seats: SeatPoint[]; hand: { cx: number; cy: number }; area: { cx: number; cy: number } }> {
  return page.evaluate(() => {
    const centre = (el: Element): { cx: number; cy: number } => { const r = el.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 } }
    const seats = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((el) => ({ slot: el.dataset.dmSeat ?? '', playerId: el.dataset.dmPlayer ?? '', ...centre(el) }))
    const hand = document.querySelector('[data-dm-hand]')!
    const area = document.querySelector('[data-domino-match]')!
    return { seats, hand: centre(hand), area: centre(area) }
  })
}

/** Ъгъл на точката около центъра на полето: 0° = вдясно, 90° = горе, 180° = вляво, 270° = долу (обратно на часовниковата стрелка расте на екрана, оста Y е надолу → обръща се знакът). */
const angleOf = (point: { cx: number; cy: number }, centre: { cx: number; cy: number }): number => ((Math.atan2(-(point.cy - centre.cy), point.cx - centre.cx) * 180) / Math.PI + 360) % 360

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino seat direction check (counter-clockwise: bottom → right → top → left)\n')

  const four = productTable(4, 5, { matchId: 'sd-4', turnSeconds: 10 })
  const three = tableAfterLeaves(['dan'], 'three')
  const two = tableAfterLeaves(['cid', 'dan'], 'two')

  await check('[1] модел: 4 / 3 / 2 оставащи — собственото място долу, следващите в реда на масата обратно на часовниковата стрелка (от гледната точка на всеки участник и на напусналия); редът в изгледа е сървърният', () => {
    const scenarios: Array<{ name: string; table: Table; remaining: number }> = [{ name: '4 играча', table: four, remaining: 4 }, { name: '3 оставащи', table: three, remaining: 3 }, { name: '2 оставащи', table: two, remaining: 2 }]
    for (const { name, table, remaining } of scenarios) {
      const order = [...table.state.round.playerOrder]
      eq(order.length, remaining, `${name}: players in the round`)
      for (const viewer of order) {
        const view = viewOf(table, viewer)
        // редът на играчите в изгледа е сървърният (двигателят не е пипан)
        eq(view.round.players.map((entry) => entry.playerId), order, `${name} as ${viewer}: the view keeps the server order`)
        const { seats, selfInRound } = computeDominoSeats(view, viewer)
        assert(selfInRound, `${name} as ${viewer}: in the round`)
        const slotOf = new Map(seats.map((seat) => [seat.playerId, seat.slot]))
        eq(slotOf.get(viewer), 'bottom', `${name} as ${viewer}: own seat`)
        const after = Array.from({ length: remaining - 1 }, (_, index) => order[(order.indexOf(viewer) + 1 + index) % remaining]!)
        eq(after.map((id) => slotOf.get(id)), EXPECTED_AFTER_ME[remaining], `${name} as ${viewer}: opponents after me, in table order`)
      }
    }
    // Напуснал (без място в рунда): няма долно място; противниците са по реда на рунда със същите позиции (3 → дясно, горе, ляво).
    for (const [name, table, leaver, remaining] of [['3 оставащи', three, 'dan', 3], ['2 оставащи', two, 'dan', 2]] as const) {
      const view = viewOf(table, leaver)
      const { seats, selfInRound } = computeDominoSeats(view, leaver)
      assert(!selfInRound && !seats.some((seat) => seat.slot === 'bottom'), `${name}: the leaver has no own seat`)
      eq(seats.map((seat) => seat.slot), remaining === 3 ? ['right', 'top', 'left'] : ['right', 'left'], `${name}: seats of the leaver's view, in round order`)
      eq(seats.map((seat) => seat.playerId), table.state.round.playerOrder, `${name}: the leaver's seats follow the round order`)
    }
  })

  for (const viewport of ['mobile', 'desktop'] as const) {
    await check(`[2] @${viewport} реален екран: ъглите на местата растат обратно на часовниковата стрелка в реда на масата — 4 играча, 3 и 2 след елиминиране, от гледната точка на двама участници`, async () => {
      for (const [name, table] of [['4 играча', four], ['3 оставащи', three], ['2 оставащи', two]] as const) {
        const order = [...table.state.round.playerOrder]
        for (const viewer of [order[0]!, order[order.length - 1]!]) {
          const { page, close, errors } = await open(viewport, viewer)
          // състоянието в края на раздаването (без анимация): ръцете са по местата си
          const timing = table.state.timing as { startedAt: number; endsAt: number }
          await page.evaluate(({ msg, now }) => { const dm = (window as unknown as { __dm: Dm }).__dm; dm.alignClock(now); dm.applyState(msg) }, { msg: message(table, viewer), now: timing.endsAt - 5 })
          await page.waitForSelector('[data-dm-seat]')
          await page.waitForTimeout(400)
          const { seats, hand, area } = await seatPoints(page)
          const label = `${viewport} ${name} as ${viewer}`
          eq(seats.length, order.length - 1, `${label}: opponent seats on screen`)
          // собственото място (ръката) е долу; противниците — по реда на масата след мен: растящ ъгъл (обратно на часовниковата стрелка), започвайки от долу (270°)
          const ownAngle = angleOf(hand, area)
          assert(ownAngle > 225 && ownAngle < 315, `${label}: own hand is at ${ownAngle.toFixed(0)}° (expected at the bottom)`)
          const after = Array.from({ length: order.length - 1 }, (_, index) => order[(order.indexOf(viewer) + 1 + index) % order.length]!)
          const sweep = after.map((id) => {
            const seat = seats.find((entry) => entry.playerId === id)
            assert(seat !== undefined, `${label}: ${id} has no seat`)
            return { id, slot: seat!.slot, rel: (angleOf(seat!, area) - ownAngle + 360) % 360 }
          })
          eq(sweep.map((entry) => entry.slot), EXPECTED_AFTER_ME[order.length], `${label}: slots after me`)
          for (let index = 1; index < sweep.length; index += 1) assert(sweep[index]!.rel > sweep[index - 1]!.rel, `${label}: the angle does not grow counter-clockwise (${sweep.map((entry) => `${entry.slot}:${entry.rel.toFixed(0)}°`).join(' → ')})`)
          assert(sweep.every((entry) => entry.rel > 0 && entry.rel < 360), `${label}: a seat sits at the own position`)
          assert(errors.length === 0, errors.join(' | '))
          await close()
        }
      }
    })
  }

  /** Раздаване в реално време: първият кадър, в който на всяко място (собственото = ръката) се вижда първата плочка, и поредицата от излитания по места. */
  async function dealOrder(viewer: string, table: Table): Promise<{ firstDepart: Array<{ slot: string; at: number }> }> {
    const timing = table.state.timing as { startedAt: number; endsAt: number }
    const { page, close, errors } = await open('desktop', viewer)
    const lag = 20
    const result = await page.evaluate(async ({ msg, now, ms }) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      dm.alignClock(now)
      const first = new Map<string, number>()
      const sample = (t: number): void => {
        const mark = (slot: string, nodes: Element[]): void => { if (!first.has(slot) && nodes.some((node) => Number(getComputedStyle(node).opacity) > 0.01)) first.set(slot, t) }
        mark('bottom', Array.from(document.querySelectorAll('[data-dm-hand] [data-dm-tile]')))
        for (const seat of Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]'))) mark(seat.dataset.dmSeat ?? '', Array.from(seat.querySelectorAll('[data-dm-backs] > .dtb')))
      }
      const t0 = performance.now()
      dm.applyState(msg)
      sample(0)
      await new Promise<void>((resolve) => { const tick = (): void => { const t = performance.now() - t0; sample(t); if (t < ms) requestAnimationFrame(tick); else resolve() }; requestAnimationFrame(tick) })
      return Array.from(first.entries()).map(([slot, at]) => ({ slot, at })).sort((a, b) => a.at - b.at)
    }, { msg: message(table, viewer), now: timing.startedAt + lag, ms: timing.endsAt - timing.startedAt + 100 })
    assert(errors.length === 0, errors.join(' | '))
    await close()
    return { firstDepart: result }
  }

  await check('[3] раздаване (реално време): плочките излитат към местата в реда на масата — собственото, дясно, горе, ляво (4 играча); собственото, дясно, ляво (3 оставащи)', async () => {
    for (const [name, table] of [['4 играча', four], ['3 оставащи', three]] as const) {
      const viewer = table.state.round.playerOrder[0]!
      const { firstDepart } = await dealOrder(viewer, table)
      eq(firstDepart.map((entry) => entry.slot), ['bottom', ...EXPECTED_AFTER_ME[table.state.round.playerOrder.length]!], `${name}: the order of the first tile at every seat`)
      for (let index = 1; index < firstDepart.length; index += 1) assert(firstDepart[index]!.at - firstDepart[index - 1]!.at >= 15, `${name}: seats ${firstDepart[index - 1]!.slot} and ${firstDepart[index]!.slot} are served within ${(firstDepart[index]!.at - firstDepart[index - 1]!.at).toFixed(0)} ms — not one after the other`)
    }
  })

  await browser.close()
  await vite.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

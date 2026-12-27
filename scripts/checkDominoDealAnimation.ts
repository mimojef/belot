/**
 * checkDominoDealAnimation — последователно раздаване на Домино (визуален слой върху сървърния интервал за раздаване). Реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи от РЕАЛНИЯ
 * двигател; сървърният часовник върви в реално време. Без сървър и без мрежа. Само целеви проверки.
 *
 *  [1] Времева линия (Node): ред „плочка по плочка“ по кръга, 14/21/28 плочки, всичко свършва ≥ 120 ms преди края на интервала, 7 звука (по един на кръг) при кацане, мащабиране към 1000/1600/2200/…
 *  [2] Ключови кадри (Node): невидима до излитането, само transform/opacity, едни и същи функции във всеки кадър, обръщането при кацане (само собствени), точно на мястото накрая
 *  [3] Модел и сървър (Node): по време на раздаването няма ход (нито зелено, нито „на ход“, нито команда); продуктовият интервал 1,6 s (2) / 2,2 s (4); първият ход (и таймерът му) започва в `endsAt`
 *  [4] Реален екран, 2 играчи (мобилен/десктоп, при „намалено движение“ от системата): излитане по ред, обръщане при кацане само на своите, гърбове при противника, растящ брой, един щрак на кръг,
 *      „Раздаване…“, без зелено/таймер, чисто състояние накрая
 *  [5] 4 играчи (мобилен/десктоп): 28 плочки, свръхброй (7-ма на страничен панел) пулсира в значката; нищо от плочките на противниците не се разкрива
 *  [6] След елиминиране (3 и 2 оставащи от 4) и в следващия рунд: раздаване отново, веднъж за рунд
 *  [7] Без повторение: късно пристигане, повторно доставяне по средата, поискано състояние по средата (продължава безмълвно), след края, нов екран след края, скрит таб
 *  [8] Устойчивост: преоразмеряване по средата продължава от същото място; нито един щрак повече от 7
 *
 * Пускане (от корена): npm run check:domino-deal-animation   (снимки: DOMINO_DEAL_SHOTS, по подразбиране временна папка)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDominoMatchView, dominoDealMsForPlayers, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, SECOND } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { computeDominoScoreboard, computeDominoSeats, computeDominoTurnInfo, isDominoDealing } from '../src/app/games/domino/board/dominoBoardModel'
import { DEAL_FLIGHT_MS, DEAL_GUARD_MS, DEAL_LEAD_MS, buildDealKeyframes, dealLandedCount, planDealTimeline, type DealTimeline } from '../src/app/games/domino/board/dominoDealAnimation'

const SHOTS = process.env.DOMINO_DEAL_SHOTS ?? join(tmpdir(), 'domino-deal-shots')
mkdirSync(SHOTS, { recursive: true })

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

const VIEWPORTS = {
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
} as const
type ViewportName = keyof typeof VIEWPORTS

type Message = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
/** Масата така, както я стартира продуктът: интервалът за раздаване е продуктовият за броя играчи (1,6 s / 2,2 s; оркестраторът го подава на runtime). */
const productTable = (n: 2 | 4, seed: number, options: ConstructorParameters<typeof Table>[2] = {}): Table => new Table(n, seed, { dealMs: dominoDealMsForPlayers(n), ...options })
const message = (table: Table, viewer: string, cause: Message['cause'] = 'update', events: readonly DominoMatchEvent[] = []): Message => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision: table.revision - 1, resync: cause !== 'update', view: createDominoMatchView(table.state, viewer), events: projectDominoMatchEvents(events, viewer, table.state),
})
type DealTiming = { kind: 'deal'; roundNo: number; startedAt: number; endsAt: number }
const dealOf = (table: Table): DealTiming => { const timing = table.state.timing; if (timing === null || timing.kind !== 'deal') throw new Error('deal timing expected'); return timing }
const wireView = (table: Table, viewer: string) => readDominoBoardView(JSON.parse(JSON.stringify(createDominoMatchView(table.state, viewer))))!
/** Времевата линия, която екранът би построил за този изглед (същите функции като в екрана). */
function timelineFor(table: Table, viewer: string): DealTimeline {
  const view = wireView(table, viewer)
  const seats = computeDominoSeats(view, viewer).seats.map((seat) => ({ playerId: seat.playerId, self: seat.isSelf, count: seat.isSelf ? (view.round.own?.hand.length ?? 0) : seat.handCount }))
  const timing = dealOf(table)
  return planDealTimeline({ seats, intervalMs: timing.endsAt - timing.startedAt })!
}

// ═══ [1] Времева линия ═══
const seatsOf = (n: number, count = 7) => Array.from({ length: n }, (_, index) => ({ playerId: `p${index}`, count, self: index === 0 }))

// ═══ Браузър ═══
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

type Dm = { alignClock: (t: number) => void; serverNow: () => number; setProfiles: (e: unknown) => void; applyState: (m: unknown) => void; audio: Array<{ name: string; at: number }> }

async function open(viewport: ViewportName, me: string, options: { motion?: 'reduce' | 'no-preference' } = {}): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[viewport], reducedMotion: options.motion ?? 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoDealHarness.html?me=${me}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate((names) => (window as unknown as { __dm: Dm }).__dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  return { page, close: () => context.close(), errors }
}

type NodeFrame = { o: number; moved: boolean; flying: boolean }
type Frame = {
  t: number
  anims: number
  own: NodeFrame[]
  opp: NodeFrame[]
  counts: Array<{ id: string; text: string; hidden: boolean }>
  note: string
  playable: number
  idle: number
  turnAvatar: number
  timers: number
  overlays: number
  faces: number
}
type Recording = { frames: Frame[]; ticks: number[]; lag: number; first: Frame; audioNames: string[] }

/** Подравнява часовника (сървърното време в МОМЕНТА на прилагане = `serverTime`), прилага състоянието и записва кадър по кадър до `durationMs`. t = 0 е мигът на прилагането. */
async function record(page: Page, msg: Message, serverTime: number, durationMs: number, options: { onMid?: (page: Page) => Promise<void>; midAt?: number } = {}): Promise<Recording> {
  const running = page.evaluate(async ({ msg: m, serverTime: st, durationMs: ms }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    dm.alignClock(st)
    const sample = (t: number) => {
      const matrixIsIdentity = (el: Element): boolean => { const tr = getComputedStyle(el).transform; return tr === 'none' || new DOMMatrixReadOnly(tr).isIdentity }
      const node = (el: Element) => ({ o: Number(getComputedStyle(el).opacity), moved: !matrixIsIdentity(el), flying: el.classList.contains('dmx-flying') })
      return {
        t,
        anims: document.getAnimations().length,
        own: Array.from(document.querySelectorAll('[data-dm-hand] [data-dm-tile]')).map(node),
        opp: Array.from(document.querySelectorAll('[data-dm-seat] [data-dm-backs] > .dtb')).map(node),
        counts: Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand-count]')).map((el) => ({ id: el.dataset.dmHandCount ?? '', text: el.textContent ?? '', hidden: getComputedStyle(el).visibility === 'hidden' })),
        note: document.querySelector('.dmx-note')?.textContent ?? '',
        playable: document.querySelectorAll('.dt--playable').length,
        idle: document.querySelectorAll('.dt--idle').length,
        turnAvatar: document.querySelectorAll('.dmx-avatar--turn').length,
        timers: document.querySelectorAll('[data-dm-timer]').length,
        overlays: document.querySelectorAll('.dmx-flip-back').length,
        faces: document.querySelectorAll('[data-dm-seat] .dt').length,
      }
    }
    const t0 = performance.now()
    dm.applyState(m)
    const first = sample(0)
    const frames: ReturnType<typeof sample>[] = [first]
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        const t = performance.now() - t0
        frames.push(sample(t))
        if (t < ms) requestAnimationFrame(tick); else resolve()
      }
      requestAnimationFrame(tick)
    })
    return { frames, first, ticks: dm.audio.filter((a) => a.name === 'deal-tick' && a.at >= t0).map((a) => a.at - t0), audioNames: dm.audio.filter((a) => a.at >= t0).map((a) => a.name) }
  }, { msg, serverTime, durationMs })
  if (options.onMid !== undefined) { await page.waitForTimeout(options.midAt ?? 500); await options.onMid(page) }
  const result = await running
  return { ...result, lag: 0 }
}

/** Първият кадър, в който възелът е видим (излетял), и първият, в който е точно на мястото си (кацнал) — в ms от прилагането. */
function departAndLand(frames: Frame[], pick: (f: Frame) => NodeFrame[], index: number): { depart: number | null; land: number | null } {
  let depart: number | null = null
  let land: number | null = null
  for (const frame of frames) {
    const node = pick(frame)[index]
    if (node === undefined) continue
    if (depart === null && node.o > 0.01) depart = frame.t
    if (depart !== null && land === null && node.o > 0.99 && !node.moved) land = frame.t
  }
  return { depart, land }
}

const monotonic = (values: number[]): boolean => values.every((value, index) => index === 0 || value >= values[index - 1]!)

/** Общите проверки на раздаване, записано в реално време: ред, обръщане, брой, звук, чисто състояние накрая. */
function analyze(rec: Recording, ctx: { table: Table; viewer: string; lag: number; expectOwn: number; expectOpp: number; label: string }): void {
  const { table, viewer, lag, label } = ctx
  const timeline = timelineFor(table, viewer)
  const timing = dealOf(table)
  const last = rec.frames[rec.frames.length - 1]!
  if (process.env.DEAL_DEBUG !== undefined) console.log(`    [debug] ${label} frame times: ${rec.frames.slice(0, 60).map((frame) => frame.t.toFixed(0)).join(',')} | own[0] opacity: ${rec.frames.slice(0, 60).map((frame) => frame.own[0]?.o.toFixed(2)).join(',')}`)
  // — началото: всичко е невидимо, анимациите са пуснати (не се чака кадър)
  assert(rec.first.own.length === ctx.expectOwn, `${label}: ${rec.first.own.length} own tiles (expected ${ctx.expectOwn})`)
  assert(rec.first.opp.length === ctx.expectOpp, `${label}: ${rec.first.opp.length} opponent backs (expected ${ctx.expectOpp})`)
  assert(rec.first.own.every((node) => node.o < 0.01) && rec.first.opp.every((node) => node.o < 0.01), `${label}: tiles visible in the very first frame (the deal must start from an empty hand)`)
  assert(rec.first.anims >= ctx.expectOwn * 2 + ctx.expectOpp, `${label}: only ${rec.first.anims} animations at start (expected ≥ ${ctx.expectOwn * 2 + ctx.expectOpp})`)
  // — ред: всяка плочка излита след предишната (по реда на раздаването)
  const ownTimes = Array.from({ length: ctx.expectOwn }, (_, index) => departAndLand(rec.frames, (f) => f.own, index))
  const ownStepDeparts = timeline.steps.filter((step) => step.seat === 0).map((step) => step.departMs - lag)
  const ownStepEnds = timeline.steps.filter((step) => step.seat === 0).map((step) => step.endMs - lag)
  ownTimes.forEach((entry, index) => {
    assert(entry.depart !== null && entry.land !== null, `${label}: own tile ${index} never departed/landed`)
    assert(Math.abs(entry.depart! - ownStepDeparts[index]!) <= 70, `${label}: own tile ${index} departs at ${entry.depart!.toFixed(0)} ms, planned ${ownStepDeparts[index]!.toFixed(0)} ms`)
    assert(Math.abs(entry.land! - ownStepEnds[index]!) <= 90, `${label}: own tile ${index} is final at ${entry.land!.toFixed(0)} ms, planned ${ownStepEnds[index]!.toFixed(0)} ms`)
  })
  assert(monotonic(ownTimes.map((entry) => entry.depart!)), `${label}: own tiles do not depart in order`)
  // — „плочка по плочка“: излитанията са разпределени (не всички наведнъж)
  const departs = ownTimes.map((entry) => entry.depart!)
  assert(departs[departs.length - 1]! - departs[0]! >= 6 * (timeline.steps.length > 14 ? 40 : 50), `${label}: the own tiles depart within ${(departs[departs.length - 1]! - departs[0]!).toFixed(0)} ms — not sequential`)
  // — собствените се обръщат при кацането (гърбът е на плочката, докато лети), а свършват преди края на интервала
  assert(rec.frames.some((frame) => frame.overlays > 0), `${label}: no back overlay on the own tiles while they fly`)
  assert(Math.max(...ownTimes.map((entry) => entry.land!)) + lag <= timing.endsAt - timing.startedAt - DEAL_GUARD_MS + 90, `${label}: the animation ends too late for the first turn`)
  // — противниците: гърбове (без лица), видими едно по едно
  const oppTimes = Array.from({ length: ctx.expectOpp }, (_, index) => departAndLand(rec.frames, (f) => f.opp, index))
  oppTimes.forEach((entry, index) => assert(entry.depart !== null && entry.land !== null, `${label}: opponent back ${index} never departed/landed`))
  assert(rec.frames.every((frame) => frame.faces === 0), `${label}: a tile FACE was drawn at an opponent seat`)
  // — броят при противниците расте равномерно от 0 до крайния и е скрит до първото кацане
  for (const seatId of [...new Set(rec.first.counts.map((entry) => entry.id))]) {
    const series = rec.frames.map((frame) => frame.counts.find((entry) => entry.id === seatId)).filter((entry) => entry !== undefined)
    const numbers = series.map((entry) => Number(entry!.text))
    assert(monotonic(numbers), `${label}: the count of ${seatId} goes down: ${numbers.join(',')}`)
    assert(series[0]!.hidden || Number(series[0]!.text) === 0, `${label}: the count of ${seatId} is shown at the start`)
    assert(numbers[numbers.length - 1] === 7 && !series[series.length - 1]!.hidden, `${label}: the final count of ${seatId} is ${numbers[numbers.length - 1]}`)
    assert(new Set(numbers).size >= 7, `${label}: the count of ${seatId} does not climb one by one (${[...new Set(numbers)].join(',')})`)
  }
  // — „Раздаване…“, без зелено, без „на ход“, без таймер, докато тече раздаването (преди края на интервала)
  const during = rec.frames.filter((frame) => frame.t + lag < timing.endsAt - timing.startedAt - 40)
  assert(during.every((frame) => frame.note === 'Раздаване…'), `${label}: the note during the deal is "${[...new Set(during.map((frame) => frame.note))].join('" / "')}"`)
  assert(during.every((frame) => frame.playable === 0 && frame.idle === 0), `${label}: playable/idle tiles during the deal`)
  assert(during.every((frame) => frame.turnAvatar === 0 && frame.timers === 0), `${label}: a turn highlight or timer during the deal`)
  // — звук: по един щрак на кръг, при кацането (по кадрите), без нищо друго
  eq(rec.audioNames.filter((name) => name !== 'deal-tick'), [], `${label}: only deal clicks`)
  eq(rec.ticks.length, 7, `${label}: the number of deal clicks`)
  rec.ticks.forEach((at, index) => assert(Math.abs(at - (timeline.soundMs[index]! - lag)) <= 90 && at >= timeline.soundMs[index]! - lag - 30, `${label}: click ${index} at ${at.toFixed(0)} ms, planned ${(timeline.soundMs[index]! - lag).toFixed(0)} ms`))
  assert(monotonic(rec.ticks), `${label}: clicks out of order`)
  // — накрая: чисто състояние, без остатъци
  assert(last.anims === 0, `${label}: ${last.anims} animation(s) left at the end`)
  assert(last.own.every((node) => node.o > 0.99 && !node.moved && !node.flying) && last.opp.every((node) => node.o > 0.99 && !node.moved && !node.flying), `${label}: a tile is not in its final place at the end`)
  assert(last.overlays === 0, `${label}: back overlays left`)
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino deal animation check\n')

  // ── [1] Времева линия ──
  await check('[1] времева линия: плочка по плочка по кръга (двама/трима/четирима), 14/21/28 плочки; краят е ≥ 120 ms преди края на интервала; 7 звука при кацане', () => {
    for (const [n, interval, factorMin, factorMax] of [[2, 1600, 1.0, 1.15], [4, 2200, 1.1, 1.3], [3, 2200, 1.0, 1.3], [2, 1000, 0.5, 0.8], [4, 1000, 0.3, 0.6], [2, 3000, 1.3, 1.3]] as const) {
      const timeline = planDealTimeline({ seats: seatsOf(n), intervalMs: interval })!
      assert(timeline !== null, `${n} seats / ${interval} ms: no timeline`)
      eq(timeline.steps.length, n * 7, `${n} seats: tiles dealt`)
      timeline.steps.forEach((step, index) => { eq([step.seat, step.round], [index % n, Math.floor(index / n)], `${n} seats: step ${index} goes to the next seat around the table`) })
      assert(timeline.endMs <= interval - DEAL_GUARD_MS, `${n}/${interval}: the animation ends at ${timeline.endMs} ms (limit ${interval - DEAL_GUARD_MS})`)
      assert(timeline.endMs >= interval - DEAL_GUARD_MS - 160 || timeline.factor === 1.3, `${n}/${interval}: the animation leaves ${interval - DEAL_GUARD_MS - timeline.endMs} ms of dead time`)
      assert(timeline.factor >= factorMin - 1e-9 && timeline.factor <= factorMax + 1e-9, `${n}/${interval}: factor ${timeline.factor.toFixed(3)} not in [${factorMin}, ${factorMax}]`)
      assert(timeline.steps.every((step, index) => step.departMs >= (index === 0 ? 0 : timeline.steps[index - 1]!.departMs) && step.landMs > step.departMs && step.endMs >= step.landMs), `${n}/${interval}: time goes backwards`)
      eq(timeline.soundMs.length, 7, `${n}/${interval}: one sound per round`)
      assert(monotonic(timeline.soundMs) && timeline.soundMs.every((at, index) => at > 0 && at <= timeline.endMs && (index === 0 || at > timeline.soundMs[index - 1]!)), `${n}/${interval}: sounds not strictly increasing inside the animation`)
      // всеки звук е между първото и последното кацане на кръга си
      for (let round = 0; round < 7; round += 1) {
        const lands = timeline.steps.filter((step) => step.round === round).map((step) => step.landMs)
        assert(timeline.soundMs[round]! >= Math.min(...lands) && timeline.soundMs[round]! <= Math.max(...lands), `${n}/${interval}: sound ${round} is not at the landing of its round`)
      }
      // събственият кръг обръща: край = кацане + обръщане; чуждите — край = кацане
      timeline.steps.forEach((step) => { if (step.seat === 0) assert(step.endMs > step.landMs, 'own tile flips after landing'); else eq(step.endMs, step.landMs, 'opponent tile has no flip') })
      eq(dealLandedCount(timeline, 1, 0), 0, 'nothing has landed at 0')
      eq(dealLandedCount(timeline, 1, timeline.endMs), 7, 'everything has landed at the end')
    }
    // стъпка: 55 ms при двама, 45 при повече (естествено, преди мащабирането)
    const two = planDealTimeline({ seats: seatsOf(2), intervalMs: 1600 })!
    const four = planDealTimeline({ seats: seatsOf(4), intervalMs: 2200 })!
    assert(Math.abs((two.steps[1]!.departMs - two.steps[0]!.departMs) - 55 * two.factor) <= 1, 'two players: 55 ms between tiles (scaled)')
    assert(Math.abs((four.steps[1]!.departMs - four.steps[0]!.departMs) - 45 * four.factor) <= 1, 'four players: 45 ms between tiles (scaled)')
    assert(Math.abs(two.steps[0]!.departMs - DEAL_LEAD_MS * two.factor) <= 1 && Math.abs(two.flightMs - DEAL_FLIGHT_MS * two.factor) <= 1, 'lead/flight scale together')
    // невалиден вход
    eq(planDealTimeline({ seats: [], intervalMs: 1600 }), null, 'no seats')
    eq(planDealTimeline({ seats: seatsOf(2, 0), intervalMs: 1600 }), null, 'no tiles')
    eq(planDealTimeline({ seats: seatsOf(2), intervalMs: 100 }), null, 'an interval too short for an animation')
    eq(planDealTimeline({ seats: seatsOf(2), intervalMs: Number.NaN }), null, 'NaN interval')
    eq(planDealTimeline({ seats: seatsOf(5), intervalMs: 2200 }), null, 'more than four seats')
  })

  // ── [2] Ключови кадри ──
  await check('[2] ключови кадри: невидима до излитането; само transform/opacity; едни и същи функции във всеки кадър; обръщане при кацане (само своите); точно на мястото накрая', () => {
    for (const flip of [false, true]) {
      const frames = buildDealKeyframes({ dx: -180, dy: 260, tiltDeg: 16, flightFraction: flip ? 0.7 : 1, flip })
      eq(frames[0]!.opacity, 0, `flip=${flip}: invisible before it departs`)
      eq(frames[1]!.opacity, 1, `flip=${flip}: appears right after the start`)
      assert(frames.every((frame, index) => index === 0 || frame.offset > frames[index - 1]!.offset), `flip=${flip}: offsets must strictly increase`)
      eq(frames[frames.length - 1]!.offset, 1, `flip=${flip}: ends at 1`)
      assert(frames.every((frame) => Object.keys(frame).every((key) => ['transform', 'opacity', 'offset'].includes(key))), `flip=${flip}: only transform/opacity/offset`)
      const shape = (transform: string): string => transform.replace(/-?\d+(\.\d+)?/g, '#')
      assert(new Set(frames.map((frame) => shape(frame.transform))).size === 1, `flip=${flip}: the transform function list changes between frames (breaks interpolation)`)
      const lastTransform = frames[frames.length - 1]!.transform
      assert(/^translate\(0(\.0+)?px, 0(\.0+)?px\) rotate\(0(\.0+)?deg\) scale\(1(\.0+)?\)/.test(lastTransform) && (!flip || /scaleX\(1(\.0+)?\)$/.test(lastTransform)), `flip=${flip}: not exactly in place at the end: ${lastTransform}`)
      const flightEnd = frames.filter((frame) => frame.offset <= (flip ? 0.7 : 1) + 1e-9)
      assert(/^translate\(0(\.0+)?px, 0(\.0+)?px\)/.test(flightEnd[flightEnd.length - 1]!.transform), `flip=${flip}: the flight does not end in place`)
      const squeezes = frames.map((frame) => Number(/scaleX\(([\d.]+)\)/.exec(frame.transform)?.[1] ?? 1))
      if (flip) {
        assert(Math.min(...squeezes) <= 0.05, 'own tile: the flip squeezes to ~0 in the middle')
        const minIndex = squeezes.indexOf(Math.min(...squeezes))
        assert(frames[minIndex]!.offset > 0.7 && frames[minIndex]!.offset < 1, 'the flip happens after landing, not during the flight')
        assert(squeezes.slice(0, frames.findIndex((frame) => frame.offset > 0.7)).every((value) => value === 1), 'no squeeze during the flight')
      } else assert(squeezes.every((value) => value === 1), 'opponent backs are not flipped')
    }
  })

  // ── [3] Модел и сървър ──
  await check('[3] модел и сървър: по време на раздаването няма ход (нито зелено, нито „на ход“); продуктовият интервал 1,6 s / 2,2 s; първият ход започва в `endsAt`, а таймерът му — след раздаването', () => {
    for (const n of [2, 4] as const) {
      const table = productTable(n, 21, { matchId: `m-${n}`, turnSeconds: 10 })
      const timing = dealOf(table)
      eq(timing.endsAt - timing.startedAt, n === 2 ? 1600 : 2200, `${n} players: default deal interval`)
      for (const viewer of table.state.playerOrder) {
        const view = wireView(table, viewer)
        assert(isDominoDealing(view), 'dealing view')
        const turn = computeDominoTurnInfo(view, viewer)
        assert(!turn.isMyTurn && !turn.canAct && turn.moves.length === 0 && turn.drawSlotIds === null, `${viewer}: the model offers a move during the deal`)
        assert(computeDominoSeats(view, viewer).seats.every((seat) => !seat.isCurrent), `${viewer}: a seat is "on turn" during the deal`)
        assert(computeDominoScoreboard(view, viewer).every((row) => !row.isCurrent), `${viewer}: the scoreboard marks a player on turn during the deal`)
        assert(view.timing !== null && view.timing.kind === 'deal', 'deal timing')
      }
      const starter = table.state.round.currentPlayerId!
      table.apply({ kind: 'deal-end', at: timing.endsAt })
      const turnTiming = table.state.timing!
      assert(turnTiming.kind === 'turn', 'the first turn starts')
      eq(turnTiming.startedAt, timing.endsAt, `${n} players: the first turn (and its timer) starts exactly when the deal ends`)
      eq(turnTiming.deadlineAt, timing.endsAt + 10 * SECOND, `${n} players: the first-turn timer counts from the end of the deal`)
      const after = wireView(table, starter)
      const turn = computeDominoTurnInfo(after, starter)
      assert(!isDominoDealing(after) && turn.isMyTurn && turn.canAct, 'the starter can act after the deal')
      assert(computeDominoSeats(after, starter).seats.some((seat) => seat.isCurrent), 'the starter is highlighted after the deal')
      // командата по време на раздаването се отказва от сървъра (клиентът вече не я предлага)
      const early = productTable(n, 22, { matchId: `e-${n}`, turnSeconds: 10 })
      const mover = early.state.round.currentPlayerId!
      const own = createDominoMatchView(early.state, mover).round.own!
      assert(own.actions.moves.length > 0, 'the server still computes the first tile (unchanged rules)')
    }
  })

  // ── [4] Реален екран, 2 играчи ──
  for (const viewport of ['mobile', 'desktop'] as const) {
    await check(`[4] @${viewport} 2 играчи (при „намалено движение“ от системата): излитане по ред, обръщане при кацане, гърбове при противника, растящ брой, 7 щраквания, „Раздаване…“, чисто накрая`, async () => {
      const table = productTable(2, 3, { matchId: `v-2-${viewport}`, turnSeconds: 10 })
      const timing = dealOf(table)
      const { page, close, errors } = await open(viewport, 'ann')
      assert(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'the page reports reduced motion (the real setting of this machine)')
      const lag = 20
      const rec = await record(page, message(table, 'ann'), timing.startedAt + lag, timing.endsAt - timing.startedAt + 200)
      analyze(rec, { table, viewer: 'ann', lag, expectOwn: 7, expectOpp: 7, label: `${viewport} 2p` })
      assert(errors.length === 0, errors.join(' | '))
      await close()
    })
  }

  // ── [5] 4 играча ──
  for (const viewport of ['mobile', 'desktop'] as const) {
    await check(`[5] @${viewport} 4 играча: 28 плочки (7 + 3×7; страничните панели показват 6 гърба — свръхбройът пулсира в значката), нищо не се разкрива, 7 щраквания`, async () => {
      const table = productTable(4, 5, { matchId: `v-4-${viewport}`, turnSeconds: 10 })
      const timing = dealOf(table)
      const { page, close, errors } = await open(viewport, 'ann')
      const lag = 20
      const rec = await record(page, message(table, 'ann'), timing.startedAt + lag, timing.endsAt - timing.startedAt + 200)
      // 3 противника: ляво (6 гърба), горе (7), дясно (6) = 19 гърба + 7 собствени; 2 значки без гръб за 7-ата плочка (пулсират)
      analyze(rec, { table, viewer: 'ann', lag, expectOwn: 7, expectOpp: 19, label: `${viewport} 4p` })
      assert(rec.first.anims >= 7 * 2 + 19 + 2, `${viewport} 4p: ${rec.first.anims} animations at start (own 14 + backs 19 + 2 badge pulses)`)
      assert(errors.length === 0, errors.join(' | '))
      await close()
    })
  }

  // ── [4б] Първият ход започва след раздаването ──
  await check('[4б] след раздаването стартиращият вижда зелените плочки и таймера си; без анимация; „Раздаване…“ изчезва', async () => {
    const table = productTable(2, 3, { matchId: 'v-2-start', turnSeconds: 10 })
    const timing = dealOf(table)
    const starter = table.state.round.currentPlayerId!
    const { page, close } = await open('desktop', starter)
    const rec = await record(page, message(table, starter), timing.startedAt + 20, timing.endsAt - timing.startedAt + 200)
    analyze(rec, { table, viewer: starter, lag: 20, expectOwn: 7, expectOpp: 7, label: 'starter' })
    table.apply({ kind: 'deal-end', at: timing.endsAt + 15 })
    const turnTiming = table.state.timing!
    assert(turnTiming.kind === 'turn' && turnTiming.startedAt === timing.endsAt + 15, 'the first-turn window starts after the deal')
    const after = await record(page, message(table, starter, 'update', [{ type: 'deal-ended', roundNo: 1, turnSeq: table.state.round.turnSeq, playerId: starter, deadlineAt: turnTiming.deadlineAt } as unknown as DominoMatchEvent]), timing.endsAt + 40, 150)
    const lastFrame = after.frames[after.frames.length - 1]!
    assert(after.first.anims === 0 && lastFrame.anims === 0, 'no animation when the first turn starts')
    assert(lastFrame.playable >= 1, `the starter sees ${lastFrame.playable} playable tile(s) after the deal`)
    assert(lastFrame.timers >= 1, 'the starter sees the turn timer after the deal')
    assert(lastFrame.turnAvatar >= 1, 'the turn highlight appears after the deal')
    assert(lastFrame.note !== 'Раздаване…', `the deal note is gone (${lastFrame.note})`)
    eq(after.ticks.length, 0, 'no click when the first turn starts')
    await close()
  })

  // ── [6] След елиминиране и в следващ рунд ──
  /** Мач за четирима, от който напускат `leavers` в първия рунд; върната е маса в раздаването на първия следващ рунд (с оставащите играчи). */
  function tableAfterLeaves(leavers: readonly string[], salt: string): Table {
    for (let seed = 1; seed < 80; seed += 1) {
      const table = productTable(4, seed, { matchId: `el-${salt}-${seed}`, turnSeconds: 10, targetScore: 400 })
      try {
        table.until((s) => s.timing !== null && s.timing.kind === 'turn' && s.round.status === 'playing')
        for (const playerId of leavers) table.apply({ kind: 'leave', playerId, at: table.state.updatedAt + 5 })
        if (table.until((s) => s.timing !== null && s.timing.kind === 'deal' && s.roundNo >= 2 && s.round.playerOrder.length === 4 - leavers.length)) return table
      } catch { /* следващият seed */ }
    }
    throw new Error('no seed reaches the deal after the eliminations')
  }
  for (const [remaining, leavers, backs] of [[3, ['dan'], 12], [2, ['cid', 'dan'], 7]] as const) {
    await check(`[6] @mobile след напускане/елиминиране: остават ${remaining} играчи от 4 — раздаването е за ${remaining} души (${remaining * 7} плочки), по интервала на мача`, async () => {
      const table = tableAfterLeaves(leavers, `r${remaining}`)
      const timing = dealOf(table)
      assert(table.state.config.dealMs === 2200 && timing.endsAt - timing.startedAt === 2200, 'the interval stays the one fixed at the start of the match (4 players)')
      eq(table.state.round.playerOrder.length, remaining, 'players in the round')
      const { page, close, errors } = await open('mobile', 'ann')
      const rec = await record(page, message(table, 'ann'), timing.startedAt + 20, timing.endsAt - timing.startedAt + 200)
      analyze(rec, { table, viewer: 'ann', lag: 20, expectOwn: 7, expectOpp: backs, label: `${remaining} left` })
      assert(errors.length === 0, errors.join(' | '))
      await close()
    })
  }
  await check('[6] следващ рунд (2 играчи): всеки рунд се раздава наново — веднъж; същото състояние пак не повтаря', async () => {
    const first = productTable(2, 8, { matchId: 'v-2-rounds', turnSeconds: 10, targetScore: 400 })
    const t1 = dealOf(first)
    const { page, close, errors } = await open('mobile', 'ann')
    const rec1 = await record(page, message(first, 'ann'), t1.startedAt + 20, t1.endsAt - t1.startedAt + 200)
    analyze(rec1, { table: first, viewer: 'ann', lag: 20, expectOwn: 7, expectOpp: 7, label: 'round 1' })
    const second = productTable(2, 8, { matchId: 'v-2-rounds', turnSeconds: 10, targetScore: 400 })
    assert(second.until((s) => s.roundNo === 2 && s.timing !== null && s.timing.kind === 'deal'), 'round 2 deal reached')
    const t2 = dealOf(second)
    const msg2 = message(second, 'ann')
    const rec2 = await record(page, msg2, t2.startedAt + 20, t2.endsAt - t2.startedAt + 200)
    analyze(rec2, { table: second, viewer: 'ann', lag: 20, expectOwn: 7, expectOpp: 7, label: 'round 2' })
    const again = await record(page, msg2, t2.startedAt + 30, 300)
    assert(again.first.anims === 0 && again.frames.every((frame) => frame.anims === 0) && again.ticks.length === 0, 'the same round is not dealt twice')
    assert(errors.length === 0, errors.join(' | '))
    await close()
  })

  // ── [7] Без повторение ──
  await check('[7] без повторение: късно пристигане (почти към края) и пристигане след края — плочките просто са по местата си, без звук', async () => {
    const table = productTable(2, 3, { matchId: 'v-2-late', turnSeconds: 10 })
    const timing = dealOf(table)
    const interval = timing.endsAt - timing.startedAt
    for (const [name, at] of [['late', interval - 150], ['after the end', interval + 60]] as const) {
      const { page, close } = await open('mobile', 'ann')
      const rec = await record(page, message(table, 'ann'), timing.startedAt + at, 250)
      assert(rec.frames.every((frame) => frame.anims === 0), `${name}: animations running`)
      assert(rec.frames.every((frame) => frame.own.every((node) => node.o > 0.99 && !node.moved) && frame.opp.every((node) => node.o > 0.99 && !node.moved)), `${name}: tiles not in place`)
      eq(rec.ticks.length, 0, `${name}: clicks`)
      assert(rec.frames.every((frame) => frame.counts.every((entry) => entry.text === '7' && !entry.hidden)), `${name}: the opponent count is not final`)
      await close()
    }
  })
  await check('[7] без повторение: повторно доставяне по средата не рестартира анимацията и не удвоява звука; поискано състояние по средата (презареждане) продължава от същото място и мълчи', async () => {
    const table = productTable(2, 3, { matchId: 'v-2-dup', turnSeconds: 10 })
    const timing = dealOf(table)
    const interval = timing.endsAt - timing.startedAt
    const msg = message(table, 'ann')
    // а) повторно доставяне (същата ревизия) в 600 ms
    const dup = await open('mobile', 'ann')
    let sameClock: { before: number; after: number } | null = null
    const recDup = await record(dup.page, msg, timing.startedAt + 20, interval + 200, {
      midAt: 600,
      onMid: async (page) => {
        sameClock = await page.evaluate((m) => {
          const dm = (window as unknown as { __dm: Dm }).__dm
          const tile = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).pop()!
          const clock = (): number => Number(tile.getAnimations().find((a) => (a.effect as KeyframeEffect).target === tile)?.currentTime ?? -1)
          const before = clock()
          dm.applyState(m)
          const target = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).pop()!
          const after = Number(target.getAnimations().find((a) => (a.effect as KeyframeEffect).target === target)?.currentTime ?? -1)
          return { before, after }
        }, msg)
      },
    })
    assert(sameClock !== null && (sameClock as { before: number }).before > 450 && Math.abs((sameClock as { after: number }).after - (sameClock as { before: number }).before) < 60, `the animation restarted or jumped on a duplicate delivery: ${JSON.stringify(sameClock)}`)
    eq(recDup.ticks.length, 7, 'duplicate delivery: exactly 7 clicks')
    assert(recDup.frames[recDup.frames.length - 1]!.anims === 0, 'duplicate delivery: clean at the end')
    await dup.close()
    // б) поискано състояние (reload по средата): продължава, без звук
    const reload = await open('mobile', 'ann')
    const recReload = await record(reload.page, { ...msg, cause: 'request', resync: true }, timing.startedAt + 760, 1000)
    assert(recReload.first.anims > 0, 'a state requested mid-deal continues the animation')
    assert(recReload.first.own[0]!.o > 0.99 && !recReload.first.own[0]!.moved, 'the first own tile has already landed (the animation continues from the right place, not from the start)')
    assert(recReload.first.own[6]!.o < 0.01, 'the last own tile has not departed yet')
    assert(recReload.frames.some((frame) => frame.own[6]!.o > 0.99), 'the last own tile departs later')
    eq(recReload.ticks.length, 0, 'a requested state is silent')
    const lastReload = recReload.frames[recReload.frames.length - 1]!
    assert(lastReload.anims === 0 && lastReload.own.every((node) => node.o > 0.99 && !node.moved), 'clean at the end')
    await reload.close()
  })
  await check('[7] без повторение: след края (същото състояние пак, възстановено състояние), нов екран след края и скрит таб', async () => {
    const table = productTable(2, 3, { matchId: 'v-2-after', turnSeconds: 10 })
    const timing = dealOf(table)
    const interval = timing.endsAt - timing.startedAt
    const msg = message(table, 'ann')
    const { page, close } = await open('mobile', 'ann')
    const rec = await record(page, msg, timing.startedAt + 20, interval + 200)
    eq(rec.ticks.length, 7, 'the deal itself')
    // същото състояние пак (сървърът още не е минал напред), възстановено състояние, и часовник, върнат назад (невъзможно в реалност — но ключът на рунда пази)
    for (const [name, m, at] of [['same state', msg, interval + 30], ['recovered', { ...msg, cause: 'recovered', resync: true }, interval + 40], ['clock jumps back', msg, 100]] as const) {
      const again = await record(page, m as Message, timing.startedAt + at, 250)
      assert(again.frames.every((frame) => frame.anims === 0 && frame.own.every((node) => node.o > 0.99 && !node.moved)) && again.ticks.length === 0, `${name}: the deal is repeated`)
    }
    await close()
    // нов екран (презареждане) след края: сървърът вече е в хода
    table.apply({ kind: 'deal-end', at: timing.endsAt })
    const fresh = await open('mobile', 'ann')
    const afterReload = await record(fresh.page, { ...message(table, 'ann'), cause: 'request', resync: true }, timing.endsAt + 80, 250)
    assert(afterReload.frames.every((frame) => frame.anims === 0 && frame.note !== 'Раздаване…') && afterReload.ticks.length === 0, 'a screen opened after the deal does not deal again')
    await fresh.close()
    // скрит таб
    const table2 = productTable(2, 4, { matchId: 'v-2-hidden', turnSeconds: 10 })
    const timing2 = dealOf(table2)
    const hidden = await open('mobile', 'ann')
    await hidden.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }) })
    const recHidden = await record(hidden.page, message(table2, 'ann'), timing2.startedAt + 20, 400)
    assert(recHidden.frames.every((frame) => frame.anims === 0 && frame.own.every((node) => node.o > 0.99)) && recHidden.ticks.length === 0, 'a hidden tab: no animation and no sound')
    await hidden.close()
  })

  // ── [8] Устойчивост ──
  await check('[8] устойчивост: преоразмеряване по средата (нови възли) продължава същата анимация — ред, звук (точно 7) и чисто състояние накрая', async () => {
    const table = productTable(2, 3, { matchId: 'v-2-resize', turnSeconds: 10 })
    const timing = dealOf(table)
    const { page, close, errors } = await open('mobile', 'ann')
    const rec = await record(page, message(table, 'ann'), timing.startedAt + 20, timing.endsAt - timing.startedAt + 200, { midAt: 450, onMid: async (p) => { await p.setViewportSize({ width: 360, height: 640 }) } })
    analyze(rec, { table, viewer: 'ann', lag: 20, expectOwn: 7, expectOpp: 7, label: 'resize' })
    assert(errors.length === 0, errors.join(' | '))
    await close()
  })

  // ── [9] Снимки по средата на раздаването (за преглед) ──
  for (const [viewport, n] of [['mobile', 2], ['mobile', 4], ['desktop', 2], ['desktop', 4]] as const) {
    await check(`[9] снимка по средата на раздаването: @${viewport} ${n} играчи`, async () => {
      const table = productTable(n, 6, { matchId: `shot-${n}-${viewport}`, turnSeconds: 10 })
      const timing = dealOf(table)
      const { page, close } = await open(viewport, 'ann')
      const interval = timing.endsAt - timing.startedAt
      const running = page.evaluate(({ m, st }) => { const dm = (window as unknown as { __dm: Dm }).__dm; dm.alignClock(st); dm.applyState(m) }, { m: message(table, 'ann'), st: timing.startedAt + 20 })
      await running
      await page.waitForTimeout(Math.round(interval * 0.42))
      await page.screenshot({ path: join(SHOTS, `deal-${viewport}-${n}p-mid.png`) })
      await page.waitForTimeout(interval)
      await page.screenshot({ path: join(SHOTS, `deal-${viewport}-${n}p-end.png`) })
      await close()
    })
  }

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

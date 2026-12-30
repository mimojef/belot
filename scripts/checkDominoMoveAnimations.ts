/**
 * checkDominoMoveAnimations — визуални корекции на Домино след личното тестване: анимации на ходовете, светеща поставка, прозорец за теглене (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху
 * изгледи и събития от РЕАЛНИЯ двигател; без сървър и без мрежа). Само целеви проверки.
 *
 *  [1] Математика на полета (Node): завъртане до крайната ориентация, мащаб, обръщане, продължителност 250–350 ms, само transform
 *  [2] Цял мач през екрана (мобилен и десктоп): всяко поставяне (своя плочка, противник) и всяко собствено теглене излита от правилното място, с правилно завъртане/мащаб/обръщане; без дубликати,
 *      без чужди анимации; състоянието се прилага веднага (анимацията не го забавя); накрая възелът е на мястото си без остатъци
 *  [3] Прозорец за теглене: натискането праща командата веднага; избраната позиция е вдигната до отговора; изтеглените позиции остават празни, останалите не се местят; следващ ход — плътно, без празни
 *  [4] Без повторение: пълно/възстановено състояние, повторено състояние, пропуснат преход, отваряне на мача, скрит таб и „намалено движение“ — без никаква анимация
 *  [5] Светеща поставка: зад плочките и малко по-ниско; не закрива долния ръб на плочките и зеленото осветяване (мобилен/десктоп, портрет/пейзаж)
 *
 * Пускане (от корена): npx tsx scripts/checkDominoMoveAnimations.ts   (снимки: DOMINO_ANIM_SHOTS, по подразбиране временна папка)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDominoMatchView, createDominoRoundView, projectDominoMatchEvents, type DominoBotDecision, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { buildScenarios, NAMES, type ScenarioMessage } from './dominoBoardScenarios'
import { DOMINO_DRAW_MS, DOMINO_PLACE_OPPONENT_MS, DOMINO_PLACE_OWN_MS, buildFlightKeyframes, planFlight } from '../src/app/games/domino/board/dominoMoveAnimations'

const SHOTS = process.env.DOMINO_ANIM_SHOTS ?? join(tmpdir(), 'domino-anim-shots')
mkdirSync(SHOTS, { recursive: true })

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const VIEWPORTS = {
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
} as const
type ViewportName = keyof typeof VIEWPORTS

type Dm = {
  commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }>
  setProfiles: (entries: unknown) => void
  setNow: (value: number) => void
  applyState: (message: unknown) => void
  screen: { getView: () => { round: { chain: { tiles: unknown[] }; own: { hand: number[] } | null } } | null }
}
type Probe = { problems: string[]; flights: Array<{ kind: string; tile: number; durationMs: number; angle: number; scale: number; sourceDist: number }>; applyMs: number; animatedNodes: number }

// ── Цял мач от реалния двигател: съобщенията, които сървърът би пратил на `ann` ──
type Step = { message: ScenarioMessage; label: string }
type Replay = { first: ScenarioMessage; steps: Step[]; stats: { ownPlaced: number; oppPlaced: number; ownDraws: number; oppDraws: number; maxConsecutiveOwnDraws: number; doubles: number } }
const VIEWER = 'ann'

function message(table: Table, events: readonly DominoMatchEvent[] | null, prevRevision: number, cause: 'update' | 'request' | 'recovered', resync: boolean): ScenarioMessage {
  return { type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync, view: createDominoMatchView(table.state, VIEWER), events: events === null ? [] : projectDominoMatchEvents(events, VIEWER, table.state) }
}

function playMatch(seed: number, limit = 400): Replay {
  const table = new Table(2, seed, { matchId: `anim-${seed}`, turnSeconds: 30 })
  const first = message(table, null, table.revision - 1, 'request', true)
  const steps: Step[] = []
  const stats = { ownPlaced: 0, oppPlaced: 0, ownDraws: 0, oppDraws: 0, maxConsecutiveOwnDraws: 0, doubles: 0 }
  let consecutive = 0
  let lastTurn = -1
  for (let guard = 0; guard < limit; guard += 1) {
    if (table.state.phase !== 'round-active') break
    const before = table.revision
    const action = calm(table.state, table.rng())
    const events = table.apply(action)
    for (const event of events) {
      const e = event as { type: string; playerId?: string; tile?: number }
      if (e.type === 'tile-placed') { if (e.playerId === VIEWER) stats.ownPlaced += 1; else stats.oppPlaced += 1; if (typeof e.tile === 'number' && [0, 7, 13, 18, 22, 25, 27].includes(e.tile)) stats.doubles += 1; consecutive = 0 }
      if (e.type === 'tile-drawn') {
        if (e.playerId === VIEWER) {
          stats.ownDraws += 1
          const turnSeq = table.state.round.turnSeq
          consecutive = turnSeq === lastTurn ? consecutive + 1 : 1
          lastTurn = turnSeq
          stats.maxConsecutiveOwnDraws = Math.max(stats.maxConsecutiveOwnDraws, consecutive)
        } else stats.oppDraws += 1
      }
    }
    steps.push({ message: message(table, events, before, 'update', false), label: `${action.kind}#${table.transitions}` })
  }
  return { first, steps, stats }
}

/** Същото състояние като пълно (след reconnect/заявка): без събития, `resync` — може да се прилага върху всяко предишно състояние. */
const full = (m: ScenarioMessage): ScenarioMessage => ({ ...m, cause: 'request', resync: true, events: [] })

/** Първият seed с достатъчно разнообразие: поставяния на двама, тегления и две поредни тегления в един ход. */
function pickReplay(): Replay {
  for (let seed = 1; seed < 600; seed += 1) {
    const replay = playMatch(seed)
    const s = replay.stats
    if (s.ownPlaced >= 5 && s.oppPlaced >= 5 && s.ownDraws >= 3 && s.maxConsecutiveOwnDraws >= 2 && s.oppDraws >= 1) return replay
  }
  throw new Error('no seed gives a varied match')
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

/** `motion` — какво докладва браузърът за prefers-reduced-motion. Подразбиране 'reduce': такава е реалната настройка на много компютри (Windows „Show animations in Windows“ изключено); Playwright иначе подава 'no-preference' и скрива проблема. */
async function open(viewport: ViewportName, first: ScenarioMessage, options: { motion?: 'reduce' | 'no-preference' } = {}): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[viewport], reducedMotion: options.motion ?? 'reduce' })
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
  return { page, close: () => context.close(), errors }
}

/**
 * Прилага съобщението и в същия синхронен миг разглежда анимациите (няма как да се изгубят преди измерването): откъде тръгва всеки полет, с какво завъртане и мащаб, какво е в DOM. Накрая приключва
 * всички анимации и връща какво е видял. Нищо не се проверява вътре в страницата — проблемите се връщат като текст.
 */
async function applyAndProbe(page: Page, m: ScenarioMessage): Promise<Probe> {
  // Прозорецът за теглене след ход на противник се отваря след кацането на плочката му и червените знаци (≈ 1,1 s; dominoDrawGate.ts). Реалният играч тегли само от отворения прозорец — затова преди съобщение, в
  // което аз тегля, се изчаква прозорецът (иначе няма откъде да излети изтеглената плочка).
  if ((m.events as Array<{ type?: string; playerId?: string }>).some((event) => event.type === 'tile-drawn' && event.playerId === VIEWER)) await page.waitForSelector('[data-dm-draw]', { timeout: 4000 }).catch(() => undefined)
  return page.evaluate(({ msg, me }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    const problems: string[] = []
    const flights: Probe['flights'] = []
    const centerOf = (el: Element): { cx: number; cy: number; w: number; h: number } => { const r = el.getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height } }
    // Откъде би трябвало да излетят плочките (измерено в още непроменения екран).
    const hand = new Map<number, ReturnType<typeof centerOf>>()
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]'))) hand.set(Number(el.dataset.dmTile), centerOf(el))
    const slots = new Map<string, ReturnType<typeof centerOf>>()
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-dm-draw]'))) slots.set(el.dataset.dmDraw ?? '', centerOf(el))
    const backs = new Map<string, ReturnType<typeof centerOf>>()
    for (const seat of Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]'))) {
      const list = Array.from(seat.querySelectorAll<HTMLElement>('[data-dm-backs] .dtb'))
      if (list.length > 0) backs.set(seat.dataset.dmPlayer ?? '', centerOf(list[list.length - 1]!))
    }
    const t0 = performance.now()
    dm.applyState(msg)
    const applyMs = performance.now() - t0
    const view = dm.screen.getView()
    const wantChain = (msg.view as { round: { chain: { tiles: unknown[] } } }).round.chain.tiles.length
    if (view === null || view.round.chain.tiles.length !== wantChain) problems.push('the state was not applied synchronously')
    const events = (msg.events as Array<{ type: string; playerId: string; tile?: number; slotId?: string }>)
    const expectedNodes = new Set<Element>()
    let expectedAnimations = 0
    for (const event of events) {
      const placed = event.type === 'tile-placed'
      const drawnOwn = event.type === 'tile-drawn' && event.playerId === me && typeof event.tile === 'number'
      if (!placed && !drawnOwn) continue
      const tile = event.tile as number
      const own = event.playerId === me
      const node = placed
        ? document.querySelector<HTMLElement>(`[data-dm-chain-tile="${tile}"]`)
        : Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).find((el) => Number(el.dataset.dmTile) === tile) ?? null
      if (node === null) { problems.push(`${event.type} ${tile}: no node`); continue }
      const source = placed ? (own ? hand.get(tile) : backs.get(event.playerId)) : slots.get(event.slotId ?? '')
      if (source === undefined) { problems.push(`${event.type} ${tile}: no source measured`); continue }
      const animations = node.getAnimations().filter((a) => (a.effect as KeyframeEffect | null)?.target === node)
      if (animations.length !== 1) { problems.push(`${event.type} ${tile}: ${animations.length} animations on the node (expected 1)`); continue }
      const animation = animations[0]!
      const timing = (animation.effect as KeyframeEffect).getTiming()
      const durationMs = Number(timing.duration)
      for (const frame of (animation.effect as KeyframeEffect).getKeyframes()) {
        for (const key of Object.keys(frame)) if (!['transform', 'offset', 'easing', 'composite', 'computedOffset'].includes(key)) problems.push(`${event.type} ${tile}: animates ${key} (only transform/opacity are allowed)`)
      }
      animation.pause()
      animation.currentTime = durationMs
      const natural = centerOf(node)
      animation.currentTime = 0
      const start = centerOf(node)
      const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform)
      const angle = Math.atan2(matrix.b, matrix.a) * 180 / Math.PI
      const scale = Math.hypot(matrix.a, matrix.b)
      const sourceDist = Math.hypot(start.cx - source.cx, start.cy - source.cy)
      if (sourceDist > 1.5) problems.push(`${event.type} ${tile}: starts ${sourceDist.toFixed(1)}px away from its source`)
      const expectedScale = Math.max(0.25, Math.min(4, Math.max(source.w, source.h) / Math.max(natural.w, natural.h)))
      if (Math.abs(scale - expectedScale) > 0.03 * expectedScale + 0.01) problems.push(`${event.type} ${tile}: start scale ${scale.toFixed(3)} ≠ ${expectedScale.toFixed(3)}`)
      // Крайната ориентация и завъртането до нея.
      const finalHorizontal = natural.w > natural.h
      const sourceHorizontal = source.w > source.h
      const norm = (value: number): number => ((value + 540) % 360) - 180
      const a = norm(angle)
      if (own && placed) {
        const halves = Array.from(node.querySelectorAll<HTMLElement>(':scope > .dt-half')).map((h) => Number(h.dataset.pips))
        const upright = halves[0] === Math.min(halves[0]!, halves[1]!)
        if (finalHorizontal) { const want = upright ? 90 : -90; if (Math.abs(a - want) > 1) problems.push(`own ${tile}: horizontal tile starts rotated ${a.toFixed(1)}° (expected ${want}°)`) }
        else if (upright) { if (Math.abs(a) > 1) problems.push(`own ${tile}: vertical tile starts rotated ${a.toFixed(1)}° (expected 0°)`) }
        else if (Math.abs(Math.abs(a) - 180) > 1) problems.push(`own ${tile}: swapped vertical tile starts rotated ${a.toFixed(1)}° (expected ±180°)`)
      } else {
        const want = finalHorizontal === sourceHorizontal ? 0 : 90
        if (Math.abs(Math.abs(a) - want) > 1) problems.push(`${event.type} ${tile}: axis rotation ${a.toFixed(1)}° (expected |${want}|°)`)
      }
      // Движението: по средата е между началото и края.
      animation.currentTime = durationMs * 0.5
      const mid = centerOf(node)
      const total = Math.hypot(natural.cx - source.cx, natural.cy - source.cy)
      const done = Math.hypot(mid.cx - source.cx, mid.cy - source.cy)
      if (total > 24 && !(done > total * 0.2 && done < total * 0.999)) problems.push(`${event.type} ${tile}: not in motion at 50% (${done.toFixed(1)} of ${total.toFixed(1)}px)`)
      // Видимост: плочката е в движение през почти цялото време — тръгва от източника, приближава се равномерно и кацва меко (дълго пътуване: ≥ 60 px).
      if (total > 60) {
        const profile = [0.1, 0.25, 0.5, 0.75, 0.9].map((fraction) => { animation.currentTime = durationMs * fraction; const c = centerOf(node); return Math.hypot(c.cx - natural.cx, c.cy - natural.cy) })
        if (profile[0]! < total * 0.8) problems.push(`${event.type} ${tile}: at 10% it is already ${(profile[0]! / total * 100).toFixed(0)}% of the way (expected near the source)`)
        if (profile[2]! < total * 0.3) problems.push(`${event.type} ${tile}: at 50% it is almost at the end (${profile[2]!.toFixed(0)} of ${total.toFixed(0)} px)`)
        if (profile[4]! < 1) problems.push(`${event.type} ${tile}: at 90% it is already at rest (${profile[4]!.toFixed(2)} px)`)
        for (let i = 1; i < profile.length; i += 1) if (profile[i]! > profile[i - 1]! + 14) problems.push(`${event.type} ${tile}: not a steady approach (${profile.map((v) => v.toFixed(0)).join(' → ')})`)
      }
      // Обръщането (противник и теглене): гърбът покрива лицето в първата половина и се скрива във втората.
      const back = node.querySelector<HTMLElement>(':scope > .dmx-flip-back')
      const shouldFlip = !(own && placed)
      if (shouldFlip !== (back !== null)) problems.push(`${event.type} ${tile}: flip overlay ${back !== null ? 'present' : 'missing'}`)
      if (back !== null) {
        const opacityAt = (fraction: number): number => { animation.currentTime = durationMs * fraction; back.getAnimations().forEach((b) => { b.pause(); b.currentTime = durationMs * fraction }); return Number(getComputedStyle(back).opacity) }
        if (opacityAt(0.1) < 0.99) problems.push(`${event.type} ${tile}: the back is not covering the face at the start`)
        if (opacityAt(0.8) > 0.01) problems.push(`${event.type} ${tile}: the back is still visible at the end`)
        expectedAnimations += 1
      }
      expectedNodes.add(node)
      expectedAnimations += 1
      flights.push({ kind: placed ? (own ? 'place-own' : 'place-opponent') : 'draw-own', tile, durationMs, angle: a, scale, sourceDist })
    }
    // Няма чужди анимации и няма дубликати. Безкрайната пулсация на знаците в краищата на веригата (.dmx-end: зелен „+“ и червен „−“ при задължително теглене) е украса, не анимация на ход.
    const all = document.getAnimations().filter((animation) => !((animation.effect as KeyframeEffect | null)?.target as Element | null | undefined)?.classList?.contains('dmx-end'))
    for (const animation of all) {
      const target = (animation.effect as KeyframeEffect | null)?.target as Element | null | undefined
      if (target !== null && target !== undefined && !expectedNodes.has(target) && !(target.classList.contains('dmx-flip-back') && expectedNodes.has(target.parentElement as Element))) {
        problems.push(`unexpected animation on <${target.tagName.toLowerCase()} class="${target.className}">`)
      }
    }
    if (all.length !== expectedAnimations) problems.push(`animations in the page ${all.length} ≠ expected ${expectedAnimations}`)
    const chainIds = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((el) => el.dataset.dmChainTile)
    if (new Set(chainIds).size !== chainIds.length || chainIds.length !== wantChain) problems.push(`chain nodes ${chainIds.length} (unique ${new Set(chainIds).size}) ≠ ${wantChain}`)
    const handIds = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).map((el) => el.dataset.dmTile)
    const wantHand = (msg.view as { round: { own: { hand: number[] } | null } }).round.own?.hand.length ?? 0
    if (new Set(handIds).size !== handIds.length || handIds.length !== wantHand) problems.push(`hand nodes ${handIds.length} (unique ${new Set(handIds).size}) ≠ ${wantHand}`)
    if (document.querySelector('.dt--new') !== null) problems.push('the old pop-in class is still used')
    // Приключване: възелът остава на мястото си без остатъци.
    for (const animation of all) { try { animation.finish() } catch { /* без значение */ } }
    return { problems, flights, applyMs, animatedNodes: expectedNodes.size }
  }, { msg: m, me: VIEWER })
}

/** Остатъци след приключване на анимациите: без клас за полет, без гръб, без анимации, без инлайн трансформации. */
async function leftovers(page: Page): Promise<string[]> {
  await page.waitForTimeout(60)
  return page.evaluate(() => {
    const out: string[] = []
    const moveAnimations = document.getAnimations().filter((animation) => !((animation.effect as KeyframeEffect | null)?.target as Element | null | undefined)?.classList?.contains('dmx-end')) // пулсацията на знаците .dmx-end е украса
    if (moveAnimations.length > 0) out.push(`${moveAnimations.length} animations remain`)
    if (document.querySelector('.dmx-flying') !== null) out.push('dmx-flying remains')
    if (document.querySelector('.dmx-flip-back') !== null) out.push('flip back remains')
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile], [data-dm-hand] [data-dm-tile]'))) if (el.style.transform !== '' || el.style.translate !== '') out.push(`inline transform on ${el.dataset.dmChainTile ?? el.dataset.dmTile}`)
    return out
  })
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log(`\nDomino move animations check (screenshots: ${SHOTS})\n`)

  // ── [1] Математика на полета ──
  await check('[1] продължителностите са около 480 ms (в рамките 450–500) за всички играчи, ботове и теглене', () => {
    for (const ms of [DOMINO_PLACE_OWN_MS, DOMINO_PLACE_OPPONENT_MS, DOMINO_DRAW_MS]) assert(ms >= 450 && ms <= 500, `duration ${ms}`)
  })
  await check('[1] завъртането е според крайната ориентация (ръка → верига, гръб → верига)', () => {
    const hand = { cx: 200, cy: 700, w: 40, h: 80 }
    const flat = { cx: 100, cy: 300, w: 60, h: 30 }
    const tall = { cx: 300, cy: 300, w: 30, h: 60 }
    const angle = (target: typeof flat, first: number, low: number, source = hand) => planFlight({ source, target, face: { first, low }, flip: false })!.rotateDeg
    assert(angle(flat, 2, 2) === 90 && angle(flat, 5, 2) === -90, 'horizontal: low half goes left with +90°, high half with −90°')
    assert(angle(tall, 2, 2) === 0 && Math.abs(angle(tall, 5, 2)) === 180, 'vertical: 0° or ±180°')
    const back = planFlight({ source: { cx: 200, cy: 100, w: 30, h: 48 }, target: flat, face: null, flip: true })!
    assert(Math.abs(back.rotateDeg) === 90 && back.flip && back.squeeze === 'y', 'a vertical back lands horizontally with a 90° turn and flips')
    assert(planFlight({ source: { cx: 200, cy: 100, w: 30, h: 48 }, target: tall, face: null, flip: true })!.rotateDeg === 0, 'axis-aligned back needs no rotation')
    assert(planFlight({ source: { cx: NaN, cy: 0, w: 10, h: 10 }, target: flat, face: null, flip: false }) === null, 'invalid source → no animation')
    assert(planFlight({ source: hand, target: { cx: 1, cy: 1, w: 0, h: 0 }, face: null, flip: false }) === null, 'zero target → no animation')
  })
  await check('[1] ключовите кадри: започват от източника, свършват в нулата, само transform', () => {
    const plan = planFlight({ source: { cx: 200, cy: 700, w: 40, h: 80 }, target: { cx: 100, cy: 300, w: 60, h: 30 }, face: { first: 2, low: 2 }, flip: true })!
    const frames = buildFlightKeyframes(plan)
    assert(frames.length >= 8 && frames[0]!.offset === 0 && frames.at(-1)!.offset === 1, 'offsets from 0 to 1')
    assert(frames[0]!.transform.startsWith('translate(100.00px, 400.00px) rotate(90.00deg) scale(1.3333)'), `start ${frames[0]!.transform}`)
    assert(frames.at(-1)!.transform.startsWith('translate(0.00px, 0.00px) rotate(0.00deg) scale(1.0000)'), `end ${frames.at(-1)!.transform}`)
    assert(frames.every((frame) => Object.keys(frame).sort().join() === 'offset,transform'), 'only transform keyframes')
    const squeeze = frames.map((frame) => Number(/scaleY\(([\d.]+)\)/.exec(frame.transform)?.[1] ?? 'NaN'))
    assert(squeeze[0] === 1 && squeeze.at(-1) === 1 && Math.min(...squeeze) <= 0.1, 'the flip squeezes to a line in the middle and returns to 1')
  })

  // ── [2] Цял мач през екрана ──
  const replay = pickReplay()
  console.log(`  (мач: ${replay.steps.length} прехода; свои поставяния ${replay.stats.ownPlaced}, на противника ${replay.stats.oppPlaced}, свои тегления ${replay.stats.ownDraws}, на противника ${replay.stats.oppDraws}, най-много поредни тегления ${replay.stats.maxConsecutiveOwnDraws}, двойни ${replay.stats.doubles})`)
  for (const viewport of ['mobile', 'small', 'desktop'] as const) {
    await check(`[2] @${viewport}: цял мач — всяко поставяне и теглене излита правилно; без дубликати, без чужди анимации, без остатъци`, async () => {
      const { page, close, errors } = await open(viewport, replay.first)
      const kinds = new Map<string, number>()
      const durations = new Set<number>()
      let maxApply = 0
      for (const step of replay.steps) {
        const probe = await applyAndProbe(page, step.message)
        assert(probe.problems.length === 0, `${step.label}: ${probe.problems.join(' | ')}`)
        for (const flight of probe.flights) { kinds.set(flight.kind, (kinds.get(flight.kind) ?? 0) + 1); durations.add(Math.round(flight.durationMs)) }
        maxApply = Math.max(maxApply, probe.applyMs)
        const rest = await leftovers(page)
        assert(rest.length === 0, `${step.label}: ${rest.join('; ')}`)
      }
      for (const kind of ['place-own', 'place-opponent', 'draw-own']) assert((kinds.get(kind) ?? 0) > 0, `no ${kind} flight was exercised (${JSON.stringify([...kinds])})`)
      assert([...durations].every((ms) => ms >= 450 && ms <= 500), `durations ${[...durations].join(',')}`)
      assert(maxApply < 120, `applyState took ${maxApply.toFixed(1)} ms`)
      assert(errors.length === 0, errors.join('; '))
      console.log(`        полети: ${JSON.stringify([...kinds])}; най-бавно прилагане на състояние ${maxApply.toFixed(1)} ms`)
      await close()
    })
  }

  await check('[2] същото и при „no-preference“ (мобилен): цял мач без грешки в полетите', async () => {
    const { page, close } = await open('mobile', replay.first, { motion: 'no-preference' })
    for (const step of replay.steps) { const probe = await applyAndProbe(page, step.message); assert(probe.problems.length === 0, `${step.label}: ${probe.problems.join(' | ')}`) }
    await close()
  })

  await check('[2] ботът е същото като противник: поставяне от място под бот излита от скритите му плочки', async () => {
    let table: Table | null = null
    for (let seed = 1; seed < 300 && table === null; seed += 1) {
      const t = new Table(2, seed, { matchId: `anim-bot-${seed}`, turnSeconds: 30 })
      try {
        t.until((s) => s.phase === 'round-active' && s.timing?.kind === 'turn' && s.round.currentPlayerId === 'bob' && s.control.bob === 'human' && s.round.chain.tiles.length >= 3)
        t.timeout()
        if (t.state.control.bob === 'bot') table = t
      } catch { /* следващият seed */ }
    }
    assert(table !== null, 'no seed with a bot takeover')
    const t = table!
    const first = message(t, null, t.revision - 1, 'request', true)
    const steps: ScenarioMessage[] = []
    let placedByBot = false
    for (let guard = 0; guard < 8 && !placedByBot; guard += 1) {
      const before = t.revision
      const events = t.apply(calm(t.state, t.rng()))
      const m = message(t, events, before, 'update', false)
      steps.push(m)
      placedByBot = (m.events as Array<{ type: string; playerId: string }>).some((e) => e.type === 'tile-placed' && e.playerId === 'bob')
    }
    assert(placedByBot && t.state.control.bob === 'bot', 'the bot did not place a tile for the replaced seat')
    const { page, close } = await open('mobile', first)
    let opponentFlights = 0
    for (const m of steps) {
      const probe = await applyAndProbe(page, m)
      assert(probe.problems.length === 0, probe.problems.join(' | '))
      opponentFlights += probe.flights.filter((f) => f.kind === 'place-opponent').length
    }
    assert(opponentFlights >= 1, 'no flight from the bot seat')
    await close()
  })

  await check('[2] в реално време: анимациите завършват сами за ~нужното време, без да се пипат, и не оставят нищо', async () => {
    const own = replay.steps.findIndex((step) => (step.message.events as Array<{ type: string; playerId: string }>).some((e) => e.type === 'tile-placed' && e.playerId === VIEWER))
    const opponent = replay.steps.findIndex((step) => (step.message.events as Array<{ type: string; playerId: string }>).some((e) => e.type === 'tile-placed' && e.playerId !== VIEWER))
    for (const index of [own, opponent]) {
      const { page, close } = await open('mobile', full(index === 0 ? replay.first : replay.steps[index - 1]!.message))
      const timing = await page.evaluate(async (m) => {
        const dm = (window as unknown as { __dm: Dm }).__dm
        const t0 = performance.now()
        dm.applyState(m)
        const running = document.getAnimations()
        await Promise.all(running.map((a) => a.finished))
        return { ms: performance.now() - t0, count: running.length }
      }, replay.steps[index]!.message)
      assert(timing.count >= 1, 'a flight started')
      assert(timing.ms >= 440 && timing.ms <= 800, `the flight took ${timing.ms.toFixed(0)} ms`)
      const rest = await leftovers(page)
      assert(rest.length === 0, rest.join('; '))
      await close()
    }
  })
  await check('[2] припокриващи се ходове (нов ход, докато предишният още лети): без дубликати, без пропадане, накрая без остатъци', async () => {
    const { page, close, errors } = await open('desktop', replay.first)
    // Всички преходи един след друг, без да се чака приключване на анимациите.
    const summary = await page.evaluate(async (messages) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      const problems: string[] = []
      for (const [index, m] of (messages as Array<{ view: { round: { chain: { tiles: unknown[] }; own: { hand: number[] } | null } } }>).entries()) {
        dm.applyState(m)
        const chain = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((el) => el.dataset.dmChainTile)
        const hand = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]')).map((el) => el.dataset.dmTile)
        if (chain.length !== m.view.round.chain.tiles.length || new Set(chain).size !== chain.length) problems.push(`step ${index}: chain nodes ${chain.length}/${new Set(chain).size} ≠ ${m.view.round.chain.tiles.length}`)
        if (hand.length !== (m.view.round.own?.hand.length ?? 0) || new Set(hand).size !== hand.length) problems.push(`step ${index}: hand nodes ${hand.length}/${new Set(hand).size} ≠ ${m.view.round.own?.hand.length ?? 0}`)
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
      return problems
    }, replay.steps.slice(0, 24).map((step) => step.message))
    assert(summary.length === 0, summary.join(' | '))
    await page.waitForTimeout(700)
    const rest = await leftovers(page)
    assert(rest.length === 0, rest.join('; '))
    assert(errors.length === 0, errors.join('; '))
    await close()
  })
  await check('[2] цена: прилагането на състояние с анимации не е по-бавно от без (медиана, p95)', async () => {
    const run = async (animate: boolean): Promise<number[]> => {
      const { page, close } = await open('desktop', replay.first)
      if (!animate) await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }) }) // скрит таб: без полети (база за сравнение)
      const times: number[] = []
      for (const step of replay.steps) {
        times.push(await page.evaluate((m) => { const t0 = performance.now(); (window as unknown as { __dm: Dm }).__dm.applyState(m); return performance.now() - t0 }, step.message))
        await page.waitForTimeout(25)
      }
      await close()
      return times.sort((p, q) => p - q)
    }
    const quantile = (list: number[], q: number): number => list[Math.min(list.length - 1, Math.floor(list.length * q))]!
    await run(true) // загрявка
    const withAnimation = await run(true)
    const without = await run(false)
    const medianDiff = quantile(withAnimation, 0.5) - quantile(without, 0.5)
    const p95Diff = quantile(withAnimation, 0.95) - quantile(without, 0.95)
    console.log(`        applyState: с анимации медиана ${quantile(withAnimation, 0.5).toFixed(1)} ms / p95 ${quantile(withAnimation, 0.95).toFixed(1)} ms; без: ${quantile(without, 0.5).toFixed(1)} / ${quantile(without, 0.95).toFixed(1)} ms`)
    assert(medianDiff < 6 && p95Diff < 20, `animations add ${medianDiff.toFixed(1)} ms (median) / ${p95Diff.toFixed(1)} ms (p95)`)
  })

  // ── [3] Прозорец за теглене ──
  await check('[3] прозорецът за теглене: командата тръгва веднага, избраната е вдигната, изтеглените остават празни, останалите не се местят; следващият ход — плътно', async () => {
    // Мач, в който `ann` тегли поне два пъти подред, а по-късно има друго теглене в нов ход.
    type DrawCase = { table: Table; first: ScenarioMessage }
    // Кои позиции се натискат: втората, после последната, пак втората… (и от средата, и от края на редицата).
    const pickIndex = (drawn: number, ids: readonly string[]): number => (drawn % 2 === 0 ? Math.min(1, ids.length - 1) : ids.length - 1)
    const drawReady = (s: Table['state']): boolean => s.phase === 'round-active' && s.timing?.kind === 'turn' && s.round.currentPlayerId === VIEWER && s.control[VIEWER] === 'human' && (createDominoRoundView(s.round, VIEWER).own?.actions.draw?.slotIds.length ?? 0) >= 5
    let found: DrawCase | null = null
    for (let seed = 1; seed < 600 && found === null; seed += 1) {
      try {
        // Пробна маса със същия seed: колко поредни тегления ще са нужни при това правило за избор (трябва поне 3).
        const probe = new Table(2, seed, { matchId: `anim-draw-${seed}`, turnSeconds: 30 })
        if (!probe.until(drawReady)) continue
        let draws = 0
        while (draws < 5) {
          const own = createDominoRoundView(probe.state.round, VIEWER).own!
          if (own.actions.moves.length > 0 || (own.actions.draw?.slotIds.length ?? 0) === 0) break
          probe.apply({ kind: 'human', at: probe.state.updatedAt + 700, decision: { action: 'draw', slotId: own.actions.draw!.slotIds[pickIndex(draws, own.actions.draw!.slotIds)]! } as DominoBotDecision })
          draws += 1
        }
        if (draws < 3) continue
        const table = new Table(2, seed, { matchId: `anim-draw-${seed}`, turnSeconds: 30 })
        table.until(drawReady)
        found = { table, first: message(table, null, table.revision - 1, 'request', true) }
      } catch { /* следващият seed */ }
    }
    assert(found !== null, 'no seed makes ann draw at least three times in a row')
    const { table, first } = found!
    const { page, close } = await open('mobile', first)
    const gridOf = async (): Promise<Array<{ id: string | null; empty: boolean; left: number; top: number; w: number; h: number; picked: boolean }>> => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('.dmx-draw-grid > *')).map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.dmDraw ?? null, empty: el.hasAttribute('data-dm-draw-empty'), left: r.left, top: r.top, w: r.width, h: r.height, picked: el.classList.contains('dtb--picked') } }))
    const slotIdsNow = (): string[] => createDominoRoundView(table.state.round, VIEWER).own?.actions.draw?.slotIds ?? []
    const g0 = await gridOf()
    assert(g0.length === slotIdsNow().length && g0.every((cell) => !cell.empty && cell.id !== null), 'the first opening is compact: only the available slots, no gaps')
    let prev = g0
    let drawnCount = 0
    let sawTwo = false
    while (slotIdsNow().length > 0 && createDominoRoundView(table.state.round, VIEWER).own!.actions.moves.length === 0 && drawnCount < 4) {
      const ids = slotIdsNow()
      const pick = ids[pickIndex(drawnCount, ids)]!
      const commandsBefore = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.length)
      await page.click(`[data-dm-draw="${pick}"]`)
      const sent = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.map((c) => c.command))
      assert(sent.length === commandsBefore + 1 && sent.at(-1)!.type === 'draw' && sent.at(-1)!.slotId === pick, 'the draw command is sent immediately on the tap')
      await page.waitForTimeout(80)
      const waiting = await gridOf()
      assert(waiting.length === prev.length, 'the window stays while waiting for the server')
      const lifted = waiting.find((cell) => cell.id === pick)
      assert(lifted?.picked === true, 'the chosen slot is marked while waiting')
      for (const [index, cell] of waiting.entries()) assert(Math.abs(cell.left - prev[index]!.left) < 0.6 && Math.abs(cell.w - prev[index]!.w) < 0.6, `slot ${index} shifted while waiting`)
      // Сървърът отговаря: двигателят прилага точно това теглене.
      const before = table.revision
      const events = table.apply({ kind: 'human', at: table.state.updatedAt + 700, decision: { action: 'draw', slotId: pick } as DominoBotDecision })
      const probe = await applyAndProbe(page, message(table, events, before, 'update', false))
      assert(probe.problems.length === 0, probe.problems.join(' | '))
      assert(probe.flights.length === 1 && probe.flights[0]!.kind === 'draw-own', `draw flight ${JSON.stringify(probe.flights)}`)
      drawnCount += 1
      const after = await gridOf()
      if (slotIdsNow().length > 0 && createDominoRoundView(table.state.round, VIEWER).own!.actions.moves.length === 0) {
        assert(after.length === prev.length, `the grid kept its ${prev.length} places (${after.length})`)
        const emptyIds = after.map((cell, index) => (cell.empty ? index : -1)).filter((index) => index >= 0)
        assert(emptyIds.length === drawnCount, `${drawnCount} empty places expected, got ${emptyIds.length}`)
        for (const [index, cell] of after.entries()) assert(Math.abs(cell.left - g0[index]!.left) < 0.6 && Math.abs(cell.top - g0[index]!.top) < 0.6, `place ${index} moved (${cell.left},${cell.top}) vs (${g0[index]!.left},${g0[index]!.top})`)
        assert(after.every((cell) => !cell.picked), 'no slot stays marked after the answer')
        if (drawnCount >= 2) sawTwo = true
        if (drawnCount === 2) await page.screenshot({ path: join(SHOTS, 'draw-window-two-gaps.png') })
      }
      prev = after
    }
    assert(sawTwo && drawnCount >= 3, `at least three consecutive draws were exercised (${drawnCount})`)
    await close()
  })

  await check('[3] следващ ход: прозорецът отново е плътно подреден, без празни места', async () => {
    // Фабрикуван преход на изгледа (само клиентската логика го чете): същият ход с 2 теглени позиции, после НОВ ход с по-малко позиции.
    let first: ScenarioMessage | null = null
    let table: Table | null = null
    for (let seed = 1; seed < 400 && first === null; seed += 1) {
      const t = new Table(2, seed, { matchId: `anim-next-${seed}`, turnSeconds: 30 })
      try { if (t.until((s) => s.phase === 'round-active' && s.timing?.kind === 'turn' && s.round.currentPlayerId === VIEWER && s.control[VIEWER] === 'human' && (createDominoRoundView(s.round, VIEWER).own?.actions.draw?.slotIds.length ?? 0) >= 6)) { table = t; first = message(t, null, t.revision - 1, 'request', true) } } catch { /* следващият seed */ }
    }
    assert(first !== null && table !== null, 'no seed')
    const { page, close } = await open('desktop', first!)
    const view = JSON.parse(JSON.stringify(first!.view)) as { round: { turn: { turnSeq: number; step: number }; own: { actions: { draw: { slotIds: string[] } } } } }
    const all = [...view.round.own.actions.draw.slotIds]
    const apply = (turnSeq: number, step: number, ids: string[]): Promise<void> => page.evaluate(({ m, turnSeq, step, ids }) => {
      const copy = JSON.parse(JSON.stringify(m)) as { revision: number; prevRevision: number; cause: string; resync: boolean; view: typeof view }
      copy.cause = 'request'; copy.resync = true; copy.view.round.turn.turnSeq = turnSeq; copy.view.round.turn.step = step; copy.view.round.own.actions.draw.slotIds = ids
      ;(window as unknown as { __dm: Dm }).__dm.applyState(copy)
    }, { m: first!, turnSeq, step, ids })
    const cells = (): Promise<{ n: number; empty: number }> => page.evaluate(() => ({ n: document.querySelectorAll('.dmx-draw-grid > *').length, empty: document.querySelectorAll('.dmx-draw-grid [data-dm-draw-empty]').length }))
    const seq = view.round.turn.turnSeq
    await apply(seq, view.round.turn.step + 1, all.slice(2)) // два изтеглени в същия ход
    const same = await cells()
    assert(same.n === all.length && same.empty === 2, `same turn: ${JSON.stringify(same)} (expected ${all.length} places, 2 empty)`)
    await apply(seq + 2, 0, all.slice(2)) // нов ход (по-малко позиции)
    const next = await cells()
    assert(next.n === all.length - 2 && next.empty === 0, `next turn: ${JSON.stringify(next)} (expected compact ${all.length - 2})`)
    await close()
  })

  // ── [4] Без повторение ──
  await check('[4] без повторение: пълно/възстановено състояние, повторение, пропуснат преход, отваряне — без анимация', async () => {
    const own = replay.steps.findIndex((step) => (step.message.events as Array<{ type: string; playerId: string }>).some((e) => e.type === 'tile-placed' && e.playerId === VIEWER))
    assert(own >= 1, 'a step with an own placement')
    const stepMsg = replay.steps[own]!.message
    const prior = own === 0 ? replay.first : replay.steps[own - 1]!.message
    const { page, close } = await open('mobile', prior)
    const quiet = async (label: string, m: unknown): Promise<void> => {
      await page.evaluate((x) => (window as unknown as { __dm: Dm }).__dm.applyState(x), m)
      // Безкрайната пулсация на знаците в краищата на веригата (.dmx-end) е украса, не анимация на ход, и се появява със закъснение след кацането на плочка (прозорецът за теглене) — не се брои (както в applyAndProbe).
      // Всяка друга анимация и всеки летящ/обръщащ се елемент остават забранени при повторение/пълно състояние.
      const running = await page.evaluate(() => document.getAnimations().filter((animation) => !((animation.effect as KeyframeEffect | null)?.target as Element | null | undefined)?.classList?.contains('dmx-end')).length + document.querySelectorAll('.dmx-flying, .dmx-flip-back').length)
      assert(running === 0, `${label}: ${running} animation(s) started`)
    }
    const reset = (): Promise<void> => page.evaluate((x) => (window as unknown as { __dm: Dm }).__dm.applyState(x), full(prior))
    // 1) пълно състояние след reconnect (с вече поставената плочка)
    await quiet('request/resync', full(stepMsg))
    // 2) възстановено състояние със събития по грешка
    await reset()
    await quiet('recovered', { ...stepMsg, cause: 'recovered', resync: false })
    // 3) пропуснат преход: prevRevision не е ревизията на екрана
    await reset()
    await quiet('gap', { ...stepMsg, prevRevision: stepMsg.prevRevision - 1 })
    // 4) същото състояние два пъти: първото анимира, повторението — не
    await reset()
    const first = await applyAndProbe(page, stepMsg)
    assert(first.problems.length === 0 && first.flights.length >= 1, `first delivery animates: ${first.problems.join(' | ')}`)
    await quiet('duplicate delivery', stepMsg)
    // 5) отваряне на мача със същото състояние: нищо не излита
    await close()
    const opened = await open('mobile', stepMsg)
    const startup = await opened.page.evaluate(() => document.getAnimations().length)
    assert(startup === 0, `${startup} animation(s) on opening`)
    await opened.close()
  })
  await check('[4] скрит таб — без анимации; „намалено движение“ от системата (Windows „Show animations“ изключено) — полетите СЕ изпълняват', async () => {
    const own = replay.steps.findIndex((step) => (step.message.events as Array<{ type: string; playerId: string }>).some((e) => e.type === 'tile-placed' && e.playerId === VIEWER))
    const stepMsg = replay.steps[own]!.message
    const prior = own === 0 ? replay.first : replay.steps[own - 1]!.message
    const reduced = await open('mobile', prior, { motion: 'reduce' })
    const reportedReduce = await reduced.page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
    assert(reportedReduce, 'the page reports prefers-reduced-motion: reduce (the real setting of this machine)')
    await reduced.page.evaluate((x) => (window as unknown as { __dm: Dm }).__dm.applyState(x), stepMsg)
    const running = await reduced.page.evaluate(() => document.querySelectorAll('.dmx-flying').length)
    assert(running >= 1, `with the system asking for reduced motion the flight must still run (${running} flying tile(s))`)
    await reduced.close()
    const hidden = await open('mobile', prior)
    await hidden.page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }) })
    await hidden.page.evaluate((x) => (window as unknown as { __dm: Dm }).__dm.applyState(x), stepMsg)
    const runningHidden = await hidden.page.evaluate(() => document.getAnimations().length)
    assert(runningHidden === 0, `hidden tab: ${runningHidden} animation(s)`)
    await hidden.close()
  })

  // ── [5] Светеща поставка ──
  const scenarios = buildScenarios()
  const handScenarios = ['four-players', 'opening', 'two-players-choice']
  for (const viewport of ['mobile', 'small', 'desktop'] as const) {
    for (const name of handScenarios) {
      await check(`[5] @${viewport} ${name}: поставката е зад плочките и малко по-ниско; не закрива долния им ръб`, async () => {
        const scenario = scenarios.find((entry) => entry.name === name)!
        const { page, close } = await open(viewport, scenario.message)
        const geometry = await page.evaluate(() => {
          const rail = document.querySelector<HTMLElement>('.dmx-hand-rail')!
          const handEl = document.querySelector<HTMLElement>('[data-dm-hand]')!
          const tiles = Array.from(handEl.querySelectorAll<HTMLElement>('[data-dm-tile]'))
          const rr = rail.getBoundingClientRect()
          const bottoms = tiles.map((t) => t.getBoundingClientRect().bottom)
          const tileBottom = Math.max(...bottoms)
          const lowest = tiles.find((t) => t.getBoundingClientRect().bottom === tileBottom)!
          const lr = lowest.getBoundingClientRect()
          const unit = lr.width
          // Кой елемент е най-отгоре в долния ръб на плочката (2px над него) и в средата на поставката: плочката, не поставката.
          const x = lr.left + lr.width / 2
          const topAtEdge = document.elementFromPoint(x, lr.bottom - 2)
          const rootRect = document.querySelector('.dmx')!.getBoundingClientRect()
          return {
            railBeforeHand: Boolean(rail.compareDocumentPosition(handEl) & Node.DOCUMENT_POSITION_FOLLOWING),
            railTop: rr.top, railBottom: rr.bottom, railLeft: rr.left, railRight: rr.right, railH: rr.height,
            tileBottom, unit,
            edgeIsTile: topAtEdge !== null && lowest.contains(topAtEdge),
            railInside: rr.bottom <= rootRect.bottom + 0.5 && rr.left >= rootRect.left - 0.5,
            railZ: getComputedStyle(rail).zIndex,
            sameRow: tiles.filter((t) => Math.abs(t.getBoundingClientRect().bottom - tileBottom) < 1).length,
          }
        })
        assert(geometry.railBeforeHand, 'the rail is before the hand in the tree (behind the tiles)')
        assert(geometry.edgeIsTile, 'the bottom edge of the lowest tile is the tile, not the rail')
        const lip = geometry.unit * 0.09
        // „Леко надолу“: центърът на поставката е под долния ръб на плочките; горният ѝ ръб не е по-високо от долния ръб на плочката.
        const center = (geometry.railTop + geometry.railBottom) / 2
        assert(center > geometry.tileBottom, `the rail centre (${center.toFixed(1)}) is below the tile bottom (${geometry.tileBottom.toFixed(1)})`)
        assert(geometry.railTop >= geometry.tileBottom - lip - 1.5 * Math.max(1, geometry.railH), `the rail starts too high (${geometry.railTop.toFixed(1)} vs tile bottom ${geometry.tileBottom.toFixed(1)})`)
        assert(geometry.railBottom - geometry.tileBottom <= Math.max(lip + geometry.railH + 6, 16), `the rail is too far below (${(geometry.railBottom - geometry.tileBottom).toFixed(1)}px)`)
        assert(geometry.railInside, 'the rail stays inside the screen')
        if (name === 'four-players' && viewport !== 'small') await page.screenshot({ path: join(SHOTS, `rail-${name}-${viewport}.png`), clip: await page.evaluate(() => { const b = document.querySelector('[data-dm-bottom]')!.getBoundingClientRect(); return { x: 0, y: Math.max(0, b.top - 10), width: window.innerWidth, height: Math.min(window.innerHeight - Math.max(0, b.top - 10), b.height + 20) } }) })
        await close()
      })
    }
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

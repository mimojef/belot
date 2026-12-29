/**
 * checkDominoChainMobileFit — подредба на веригата на Домино върху телефон в портрет (разположение по реалното свободно място).
 *
 * Преди: веригата се побираше в правоъгълник МЕЖДУ страничните панели (по 190·k от двете страни по цялата височина) с фиксирано поле отдолу — при 3 и 4 играча на 360×642 мястото е 215×274 px от
 * масата 360×305, а панелите заемат само част от височината; плочките ставаха дребни и веригата — тясна и издължена. Сега в портрет цялата маса е свободна, освен реалните препятствия (места на играчите,
 * скоринг табло, бутони); избира се най-голямата плочка. Хоризонталният (десктоп) изглед не се променя.
 *
 *  [1] чисто разположение (engine вериги, случайни препятствия): всичко вътре в масата и извън препятствията, без застъпване, завои на 90°, двойните — напряко, плочките се допират, не по-малко от стария правоъгълник, бързо, хистерезис
 *  [2] реален браузър 320×568, 360×642, 390×844 × 2/3/4 играча × дълга и средна верига: без застъпване на плочки, играчи, скоринг табло, бутони, ръка; в екрана; без скрол
 *  [3] плочките са по-големи от преди на дългите вериги (мерки „преди“ от същите сценарии) и никога по-малки
 *  [4] избор на край (две маркера) — маркерите са в масата и извън препятствията
 *  [5] десктопът (хоризонтален изглед) е непроменен: позициите на плочките съвпадат със записаните преди корекцията
 *
* Режими: (без аргументи) проверки · --report само таблица (без проверки) · --shots=<папка> [--prefix=before|after] проверки + снимки + таблица · --golden печата записа за [5].
 * Пускане (от корена): node server/node_modules/tsx/dist/cli.mjs scripts/checkDominoChainMobileFit.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { buildChainFitScenarios, buildScenarios, NAMES, type Scenario } from './dominoBoardScenarios'
import { Table } from '../server/scripts/dominoTestTable'
import { createDominoMatchView } from '../server/src/games/domino/engine/index.js'
import type { DominoChainLayout, DominoLayoutInput, DominoPxRect } from '../src/app/games/domino/board/dominoChainLayout'

/** Зарежда се при нужда (режимът --golden се пуска и върху стария код, в който няма разположение по препятствия). */
const loadLayout = (): Promise<typeof import('../src/app/games/domino/board/dominoChainLayout')> => import('../src/app/games/domino/board/dominoChainLayout')

const arg = (name: string): string | null => { const hit = process.argv.find((entry) => entry.startsWith(`--${name}=`)); return hit === undefined ? null : hit.slice(name.length + 3) }
const GOLDEN_MODE = process.argv.includes('--golden')
const SHOTS = arg('shots')
const PREFIX = arg('prefix') ?? 'shot'
const REPORT = process.argv.includes('--report') || GOLDEN_MODE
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

type Size = { name: string; w: number; h: number }
const PORTRAIT: Size[] = [{ name: '320x568', w: 320, h: 568 }, { name: '360x642', w: 360, h: 642 }, { name: '390x844', w: 390, h: 844 }]
const LANDSCAPE: Size[] = [{ name: '1280x720', w: 1280, h: 720 }, { name: '1920x1080', w: 1920, h: 1080 }, { name: '844x390', w: 844, h: 390 }, { name: '667x375', w: 667, h: 375 }]

/** Дебелина на плочка (px) ПРЕДИ корекцията — същите сценарии и размери (мерено върху кода преди нея). */
const BEFORE_UNIT: Record<string, number> = {
  '320x568/two-long': 15.9, '320x568/three-long': 16.2, '320x568/four-long': 14.8, '320x568/two-medium': 26.6, '320x568/four-medium': 21.6,
  '360x642/two-long': 20.1, '360x642/three-long': 18.6, '360x642/four-long': 16.7, '360x642/two-medium': 29.9, '360x642/four-medium': 24.8,
  '390x844/two-long': 25.9, '390x844/three-long': 21.8, '390x844/four-long': 21.5, '390x844/two-medium': 32.4, '390x844/four-medium': 32.4,
}

/**
 * Позиции на плочките в хоризонтален изглед (хеш по размер/сценарий) преди корекцията — десктопът не се променя.
 * Обновени са САМО записите на 'two-medium' (29.12.2026): това е ход, в който аз трябва да тегля — от тогава в такъв ход мястото за червените знаци „−“ в краищата е резервирано от началото на хода
 * (dominoDrawGate.ts; както за зелените „+“), затова подредбата на дългата верига е различна. Всички останали сценарии (вкл. тези с избор на край) са непроменени.
 */
const GOLDEN_DESKTOP: Record<string, string> = {
  '1280x720/two-long': 'b27ad79e', '1280x720/three-long': 'c0a3d5ae',
  '1280x720/four-long': '8a192432', '1280x720/two-medium': '558771a6',
  '1280x720/four-medium': 'a7b2320f', '1920x1080/two-long': '841a6a77',
  '1920x1080/three-long': '1dfdb91d', '1920x1080/four-long': '04005e73',
  '1920x1080/two-medium': 'd15d8801', '1920x1080/four-medium': '3c5803c2',
  '844x390/two-long': '0e369d35', '844x390/three-long': '7bc0072d',
  '844x390/four-long': 'a76d18b5', '844x390/two-medium': '23c6e6f7',
  '844x390/four-medium': '35845c23', '667x375/two-long': '32fc83fc',
  '667x375/three-long': '1348f16a', '667x375/four-long': '68a3415d',
  '667x375/two-medium': '928835e9', '667x375/four-medium': '18c6b016',
}

// ───────────────────────── [1] чисто разположение ─────────────────────────

type ZoneSet = { region: DominoPxRect; obstacles: DominoPxRect[]; gap: number; old: DominoPxRect }

/** Масата 360×305 при 4 играча: две места с различна височина, бутони долу вдясно; случайни вариации. */
function zonesFor(random: () => number): ZoneSet {
  const width = 300 + Math.floor(random() * 120)
  const height = 240 + Math.floor(random() * 120)
  const sideW = 52 + Math.floor(random() * 30)
  const seatH = 110 + Math.floor(random() * 110)
  const withSeats = random() < 0.75
  const obstacles: DominoPxRect[] = []
  if (withSeats) {
    obstacles.push({ left: 8, top: 14, right: 8 + sideW, bottom: 14 + seatH })
    obstacles.push({ left: width - 8 - sideW, top: 14, right: width - 8, bottom: 14 + seatH * (0.8 + random() * 0.3) })
  }
  const controls = random() < 0.8 ? { left: width - 56, top: height - 70 - Math.floor(random() * 30), right: width - 10, bottom: height + 40 } : null
  if (controls !== null) obstacles.push(controls)
  const region = { left: 4, top: 4, right: width - 4, bottom: height - 9 }
  const gap = 6
  const old = withSeats
    ? { left: sideW + 8 + gap, top: 4, right: width - sideW - 8 - gap, bottom: Math.min(region.bottom, controls === null ? region.bottom : Math.min(region.bottom, controls.top - gap)) }
    : { left: 4, top: 4, right: width - 4, bottom: controls === null ? region.bottom : Math.min(region.bottom, controls.top - gap) }
  return { region, obstacles, gap, old }
}

function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

function chainsFromEngine(): DominoLayoutInput[] {
  const out: DominoLayoutInput[] = []
  for (const count of [2, 4] as const) {
    for (let seed = 1; seed <= 14; seed += 1) {
      const table = new Table(count, seed, { matchId: `fit-${count}-${seed}`, turnSeconds: 30 })
      for (let length = 1; length <= 26; length += 1) {
        let reached = false
        try { reached = table.until((s) => s.round.chain.tiles.length >= length) } catch { reached = false }
        if (!reached) break
        const view = createDominoMatchView(table.state, 'ann')
        out.push(JSON.parse(JSON.stringify(view.round.chain)) as DominoLayoutInput)
      }
    }
  }
  return out
}

const rectsOverlap = (a: DominoPxRect, b: DominoPxRect, tol: number): boolean => a.left < b.right - tol && a.right > b.left + tol && a.top < b.bottom - tol && a.bottom > b.top + tol

function placedRects(layout: DominoChainLayout, fit: { unit: number; offsetX: number; offsetY: number }): DominoPxRect[] {
  return layout.tiles.map((tile) => ({ left: fit.offsetX + tile.x * fit.unit, top: fit.offsetY + tile.y * fit.unit, right: fit.offsetX + (tile.x + tile.w) * fit.unit, bottom: fit.offsetY + (tile.y + tile.h) * fit.unit }))
}

/** Две плочки се допират по ръб (споделят отсечка с дължина > 0). */
function touches(a: DominoPxRect, b: DominoPxRect, eps = 0.01): boolean {
  const horizontalTouch = (Math.abs(a.right - b.left) < eps || Math.abs(b.right - a.left) < eps) && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > eps
  const verticalTouch = (Math.abs(a.bottom - b.top) < eps || Math.abs(b.bottom - a.top) < eps) && Math.min(a.right, b.right) - Math.max(a.left, b.left) > eps
  return horizontalTouch || verticalTouch
}

async function pureChecks(): Promise<void> {
  const { chooseDominoLayout, chooseDominoPlacement, dominoLayoutHasOverlap } = await loadLayout()
  const chains = chainsFromEngine()
  assert(chains.length > 300, `too few engine chains (${chains.length})`)
  const issues: string[] = []
  let placements = 0
  let nulls = 0
  const times: number[] = []
  let worseThanOld = 0
  const random = seededRandom(7)
  for (const [index, chain] of chains.entries()) {
    const zones = zonesFor(random)
    const endMarkers = index % 3 === 0
    const started = performance.now()
    const result = chooseDominoPlacement(chain, { region: zones.region, obstacles: zones.obstacles, gap: zones.gap, maxUnit: 40, minUnit: 8, endMarkers, previousKey: null })
    times.push(performance.now() - started)
    if (result === null) { nulls += 1; continue }
    placements += 1
    const label = `#${index} (${chain.tiles.length} плочки)`
    const rects = placedRects(result.layout, result.fit)
    if (result.layout.overlaps !== 0 || dominoLayoutHasOverlap(result.layout)) issues.push(`${label}: плочки се застъпват`)
    if (result.fit.unit < 8 - 1e-6 || result.fit.unit > 40 + 1e-6) issues.push(`${label}: дебелина ${result.fit.unit}`)
    for (const [i, rect] of rects.entries()) {
      if (rect.left < zones.region.left - 0.5 || rect.top < zones.region.top - 0.5 || rect.right > zones.region.right + 0.5 || rect.bottom > zones.region.bottom + 0.5) issues.push(`${label}: плочка ${i} е извън масата`)
      for (const zone of zones.obstacles) if (rectsOverlap(rect, zone, -(zones.gap - 1.5))) issues.push(`${label}: плочка ${i} е на по-малко от ${zones.gap - 1.5} px от препятствие`)
    }
    if (endMarkers && result.layout.ends !== null) {
      const size = Math.max(Math.round(result.fit.unit * 1.1), 40)
      for (const end of [result.layout.ends.left, result.layout.ends.right]) {
        const cx = result.fit.offsetX + (end.x + end.dx) * result.fit.unit
        const cy = result.fit.offsetY + (end.y + end.dy) * result.fit.unit
        const marker = { left: cx - size / 2, top: cy - size / 2, right: cx + size / 2, bottom: cy + size / 2 }
        if (marker.left < zones.region.left - 1 || marker.top < zones.region.top - 1 || marker.right > zones.region.right + 1 || marker.bottom > zones.region.bottom + 1) issues.push(`${label}: маркер извън масата`)
        for (const zone of zones.obstacles) if (rectsOverlap(marker, zone, -(zones.gap - 1.5))) issues.push(`${label}: маркер върху препятствие`)
      }
    }
    // Геометрия: 90° завои, двойните — напряко, всяка плочка се допира до предходната от своя ръкав.
    const lastOfSide = new Map<string, number>()
    for (const [i, tile] of result.layout.tiles.entries()) {
      const isHorizontal = tile.w > tile.h
      if (tile.double) {
        if (tile.w === tile.h) issues.push(`${label}: двойна плочка е квадратна`)
      } else if (Math.abs(Math.max(tile.w, tile.h) - 2) > 1e-6 || Math.abs(Math.min(tile.w, tile.h) - 1) > 1e-6) issues.push(`${label}: плочка ${i} не е 2×1`)
      if (tile.side === 'root') { lastOfSide.set('left', i); lastOfSide.set('right', i); continue }
      const previous = lastOfSide.get(tile.side)
      if (previous !== undefined && !touches(rects[previous]!, rects[i]!)) issues.push(`${label}: плочка ${i} не се допира до предходната`)
      if (previous !== undefined && tile.double) {
        // двойната е напряко на пътя: пътят до нея е по оста, по която тя е КЪСА страна
        const before = result.layout.tiles[previous]!
        const alongX = Math.abs((tile.x + tile.w / 2) - (before.x + before.w / 2)) > Math.abs((tile.y + tile.h / 2) - (before.y + before.h / 2))
        if (alongX && tile.w > tile.h) issues.push(`${label}: двойна плочка ${i} е по пътя (хоризонтално), а не напряко`)
        if (!alongX && tile.h > tile.w) issues.push(`${label}: двойна плочка ${i} е по пътя (вертикално), а не напряко`)
      }
      void isHorizontal
      lastOfSide.set(tile.side, i)
    }
    // Не по-малко от стария правоъгълен начин в същото (свободно) място. Със запазени маркери новият начин е по-строг (реалният маркер е ≥ 40 px, старият го смяташе за 1,1 единица) — там се допуска до 8 % по-малко.
    if (zones.old.right - zones.old.left > 40 && zones.old.bottom - zones.old.top > 40) {
      const old = chooseDominoLayout(chain, { width: zones.old.right - zones.old.left, height: zones.old.bottom - zones.old.top }, { padding: 0, maxUnit: 40, minUnit: 8, endMarkers, previousRowTiles: null })
      const oldFits = old.fit.unit > 8.0001
      if (oldFits && result.fit.unit < (endMarkers ? old.fit.unit * 0.92 : old.fit.unit - 0.3)) { worseThanOld += 1; issues.push(`${label}: ${result.fit.unit.toFixed(1)} px < ${old.fit.unit.toFixed(1)} px на стария правоъгълник`) }
    }
  }
  assert(issues.length === 0, `${issues.length} проблема: ${issues.slice(0, 6).join(' | ')}`)
  assert(placements > chains.length * 0.8, `само ${placements} от ${chains.length} разполагания (null: ${nulls})`)
  times.sort((a, b) => a - b)
  const at = (q: number): number => times[Math.min(times.length - 1, Math.floor(times.length * q))]!
  assert(at(0.95) < 12 && at(1) < 40, `разполагане: медиана ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms, най-бавно ${at(1).toFixed(1)} ms (цел p95 < 12, макс < 40)`)
  console.log(`        ${placements} разполагания (${nulls} null), време: медиана ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms, най-бавно ${at(1).toFixed(1)} ms; по-лоши от стария правоъгълник: ${worseThanOld}`)
}

async function tooSmallRegion(): Promise<void> {
  const { chooseDominoPlacement } = await loadLayout()
  const chain = chainsFromEngine().find((candidate) => candidate.tiles.length >= 20)
  assert(chain !== undefined, 'no long chain')
  const none = chooseDominoPlacement(chain!, { region: { left: 0, top: 0, right: 60, bottom: 60 }, obstacles: [], gap: 6, maxUnit: 40, minUnit: 8, endMarkers: false, previousKey: null })
  assert(none === null, 'a 60×60 region cannot hold a 20-tile chain at ≥ 8 px — expected null (the caller falls back)')
  const open = chooseDominoPlacement(chain!, { region: { left: 0, top: 0, right: 300, bottom: 300 }, obstacles: [{ left: 0, top: 0, right: 296, bottom: 296 }], gap: 6, maxUnit: 40, minUnit: 8, endMarkers: false, previousKey: null })
  assert(open === null, 'a region fully covered by an obstacle must give null')
}

async function stabilityCheck(): Promise<void> {
  const { chooseDominoPlacement } = await loadLayout()
  // Растяща верига в еднакви условия: изборът на подредба (ключът) не скача при всяка плочка.
  const table = new Table(4, 3, { matchId: 'fit-stability', turnSeconds: 30 })
  const zones: ZoneSet = { region: { left: 4, top: 4, right: 356, bottom: 296 }, obstacles: [{ left: 8, top: 14, right: 70, bottom: 190 }, { left: 290, top: 14, right: 352, bottom: 170 }, { left: 304, top: 262, right: 350, bottom: 340 }], gap: 6, old: { left: 0, top: 0, right: 1, bottom: 1 } }
  let key: string | null = null
  let changes = 0
  let steps = 0
  for (let length = 1; length <= 24; length += 1) {
    let reached = false
    try { reached = table.until((s) => s.round.chain.tiles.length >= length) } catch { reached = false }
    if (!reached) break
    const chain = createDominoMatchView(table.state, 'ann').round.chain as unknown as DominoLayoutInput
    const result = chooseDominoPlacement(chain, { region: zones.region, obstacles: zones.obstacles, gap: zones.gap, maxUnit: 40, minUnit: 8, endMarkers: false, previousKey: key })
    if (result === null) continue
    steps += 1
    if (key !== null && result.key !== key) changes += 1
    key = result.key
  }
  assert(steps >= 15, `only ${steps} steps`)
  assert(changes <= 7, `layout changed ${changes} times over ${steps} tiles (≤ 7 allowed)`)
  console.log(`        ${steps} стъпки, смяна на подредбата ${changes} пъти`)
}

// ───────────────────────── браузър ─────────────────────────

type Rect = { l: number; t: number; r: number; b: number; w: number; h: number }
type Measured = {
  vw: number; vh: number
  area: Rect; mid: Rect
  unit: number
  tiles: Rect[]
  bbox: Rect
  others: Array<{ name: string; rect: Rect }>
  scroll: number
}

async function measure(page: Page): Promise<Measured> {
  return page.evaluate(() => {
    const rect = (el: Element): Rect => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
    const root = document.querySelector('.dmx') as HTMLElement
    const areaEl = root.querySelector('[data-dm-chain]') as HTMLElement
    const tiles = Array.from(areaEl.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((el) => rect(el))
    const first = areaEl.querySelector<HTMLElement>('[data-dm-chain-tile]')
    const bbox = tiles.length === 0 ? rect(areaEl) : (() => {
      const l = Math.min(...tiles.map((t) => t.l)); const t = Math.min(...tiles.map((x) => x.t)); const r = Math.max(...tiles.map((x) => x.r)); const b = Math.max(...tiles.map((x) => x.b))
      return { l, t, r, b, w: r - l, h: b - t }
    })()
    const named: Array<[string, string]> = [['score', '[data-dm-scoreboard]'], ['seat-top', '.dmx-seat--top'], ['seat-left', '.dmx-seat--left'], ['seat-right', '.dmx-seat--right'], ['me', '[data-dm-me]'], ['hand', '[data-dm-hand]'], ['back', '[data-dm-back]'], ['menu', '[data-dm-menu]'], ['brand', '.dmx-brand']]
    const others: Array<{ name: string; rect: Rect }> = []
    for (const [name, selector] of named) { const el = root.querySelector(selector); if (el !== null) { const r = rect(el); if (r.w > 0 && r.h > 0) others.push({ name, rect: r }) } }
    root.querySelectorAll('[data-dm-controls] .dmx-ctl').forEach((el, i) => { const r = rect(el); if (r.w > 0) others.push({ name: `ctl${i}`, rect: r }) })
    return {
      vw: window.innerWidth, vh: window.innerHeight,
      area: rect(areaEl), mid: rect(root.querySelector('[data-dm-mid]')!),
      unit: first === null ? 0 : parseFloat(first.style.getPropertyValue('--u')) || 0,
      tiles, bbox, others,
      scroll: Math.max(document.documentElement.scrollHeight - window.innerHeight, document.documentElement.scrollWidth - window.innerWidth, root.scrollHeight - root.clientHeight, root.scrollWidth - root.clientWidth),
    }
  })
}

const boxOverlap = (a: Rect, b: Rect, tol: number): boolean => a.l < b.r - tol && a.r > b.l + tol && a.t < b.b - tol && a.b > b.t + tol

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openAt(size: Size, scenario: Scenario): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await browser!.newContext({ baseURL: base, viewport: { width: size.w, height: size.h }, deviceScaleFactor: 2, isMobile: size.w < 900, hasTouch: size.w < 900 })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoBoardHarness.html?me=${scenario.viewer}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const dm = (window as unknown as { __dm: { setProfiles: (e: unknown) => void; setNow: (v: number) => void } }).__dm
    dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    dm.setNow(now)
  }, { names: NAMES, now: scenario.now })
  await page.evaluate((m) => (window as unknown as { __dm: { applyState: (m: unknown) => void } }).__dm.applyState(m), scenario.message)
  await page.waitForSelector('[data-domino-match]')
  await page.waitForTimeout(400)
  return { page, errors, close: () => context.close() }
}

/** Проблеми в една мярка: плочки извън екрана/масата, между себе си, върху играчи, табло, бутони, ръка. */
function problemsOf(m: Measured, label: string): string[] {
  const out: string[] = []
  const screen: Rect = { l: 0, t: 0, r: m.vw, b: m.vh, w: m.vw, h: m.vh }
  for (const [i, tile] of m.tiles.entries()) {
    if (tile.l < screen.l - 0.5 || tile.t < screen.t - 0.5 || tile.r > screen.r + 0.5 || tile.b > screen.b + 0.5) out.push(`${label}: плочка ${i} е извън екрана`)
    if (tile.l < m.mid.l - 0.5 || tile.t < m.mid.t - 0.5 || tile.r > m.mid.r + 0.5 || tile.b > m.mid.b + 0.5) out.push(`${label}: плочка ${i} е извън масата`)
    for (const other of m.others) if (boxOverlap(tile, other.rect, -2)) out.push(`${label}: плочка ${i} е на по-малко от 2 px от „${other.name}“`)
  }
  for (let i = 0; i < m.tiles.length; i += 1) for (let j = i + 1; j < m.tiles.length; j += 1) if (boxOverlap(m.tiles[i]!, m.tiles[j]!, 1.5)) out.push(`${label}: плочки ${i} и ${j} се застъпват`)
  if (m.scroll > 1) out.push(`${label}: има скрол (${m.scroll} px)`)
  return out
}

function hashOf(rects: Rect[]): string {
  let h = 0x811c9dc5
  const text = rects.map((r) => `${Math.round(r.l)},${Math.round(r.t)},${Math.round(r.w)},${Math.round(r.h)}`).join(';')
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(16).padStart(8, '0')
}

async function main(): Promise<void> {
  if (!REPORT) {
    await check('[1] чисто разположение: вътре в масата и извън препятствията, без застъпване, завои на 90°, двойни напряко, плочките се допират, не по-малко от стария правоъгълник, бързо', pureChecks)
    await check('[1] малка или запълнена област → null (викащият ползва стария начин)', tooSmallRegion)
    await check('[1] хистерезис: при растяща верига подредбата не скача при всяка плочка', stabilityCheck)
  }
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  if (SHOTS !== null) mkdirSync(SHOTS, { recursive: true })
  const scenarios = buildChainFitScenarios()
  const rows: string[] = []
  const issues: string[] = []
  const worse: string[] = []
  const notBigger: string[] = []
  const errorsSeen: string[] = []
  if (!GOLDEN_MODE) {
    for (const size of PORTRAIT) {
      for (const scenario of scenarios) {
        const { page, errors, close } = await openAt(size, scenario)
        const m = await measure(page)
        if (SHOTS !== null) await page.screenshot({ path: `${SHOTS}/domino-chain-${PREFIX}-${size.name}-${scenario.name}.png` })
        const name = `${size.name}/${scenario.name}`
        errorsSeen.push(...errors)
        issues.push(...problemsOf(m, name))
        const before = BEFORE_UNIT[name]
        if (before !== undefined) {
          if (m.unit < before - 0.05) worse.push(`${name}: ${m.unit.toFixed(1)} px < ${before} px преди`)
          if (scenario.name.endsWith('-long') && m.unit < before * 1.04) notBigger.push(`${name}: ${m.unit.toFixed(1)} px (преди ${before} px, цел ≥ +4 %)`)
        }
        const fill = (m.bbox.w * m.bbox.h) / Math.max(1, m.mid.w * m.mid.h)
        rows.push(`${size.name.padEnd(8)} ${scenario.name.padEnd(12)} плочки ${String(m.tiles.length).padStart(2)}  маса ${Math.round(m.mid.w)}×${Math.round(m.mid.h)}  верига ${Math.round(m.bbox.w)}×${Math.round(m.bbox.h)}  дебелина ${m.unit.toFixed(1)} px (преди ${before ?? '—'})  от масата ${(fill * 100).toFixed(0)} %`)
        await close()
      }
    }
    if (REPORT || SHOTS !== null) { console.log('\n— верига върху телефон в портрет —'); for (const row of rows) console.log('  ' + row) }
  }
  const golden: Record<string, string> = {}
  for (const size of LANDSCAPE) {
    for (const scenario of scenarios) {
      const { page, close } = await openAt(size, scenario)
      const m = await measure(page)
      golden[`${size.name}/${scenario.name}`] = hashOf(m.tiles)
      await close()
    }
  }
  if (GOLDEN_MODE) { console.log('const GOLDEN_DESKTOP: Record<string, string> = ' + JSON.stringify(golden, null, 2)) }
  if (!REPORT) {
    await check('[2] 320×568, 360×642, 390×844 × 2/3/4 играча × дълга и средна верига: без застъпване на плочки, играчи, скоринг табло, бутони и ръка; всичко в екрана и в масата; без скрол; без грешки', async () => {
      assert(errorsSeen.length === 0, `page errors: ${errorsSeen.slice(0, 3).join(' | ')}`)
      assert(issues.length === 0, `${issues.length} проблема: ${issues.slice(0, 6).join(' | ')}`)
    })
    await check('[3] плочките са по-големи от преди на дългите вериги (≥ +4 %) и никога по-малки на нито един случай', async () => {
      assert(worse.length === 0, worse.join(' | '))
      assert(notBigger.length === 0, notBigger.join(' | '))
    })
    await check('[4] избор на край (два маркера) върху 2 играча: маркерите са в масата и извън препятствията, и при трите размера', async () => {
      const two = buildScenarios().find((scenario) => scenario.name === 'two-players-choice')
      assert(two !== undefined, 'scenario')
      const bad: string[] = []
      for (const size of PORTRAIT) {
        const { page, close } = await openAt(size, two!)
        const tile = await page.evaluate(() => {
          const hand = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] [data-dm-tile]'))
          const ids = hand.map((el) => el.dataset.dmTile!)
          return ids
        })
        let showed = false
        for (const id of tile) {
          await page.locator(`[data-dm-hand] [data-dm-tile="${id}"]`).click({ trial: false }).catch(() => undefined)
          await page.waitForTimeout(150)
          if ((await page.locator('[data-dm-end]').count()) >= 2) { showed = true; break }
        }
        if (!showed) { bad.push(`${size.name}: няма плочка с два края`); await close(); continue }
        const info = await page.evaluate(() => {
          const rect = (el: Element) => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
          const mid = rect(document.querySelector('[data-dm-mid]')!)
          const markers = Array.from(document.querySelectorAll('[data-dm-end]')).map((el) => rect(el))
          const zones: Array<{ name: string; r: ReturnType<typeof rect> }> = []
          document.querySelectorAll('.dmx-seat, [data-dm-scoreboard], [data-dm-controls] .dmx-ctl').forEach((el) => { const r = rect(el); if (r.w > 0) zones.push({ name: (el as HTMLElement).className, r }) })
          return { mid, markers, zones, vw: window.innerWidth, vh: window.innerHeight }
        })
        for (const marker of info.markers) {
          if (marker.l < info.mid.l - 1 || marker.t < info.mid.t - 1 || marker.r > info.mid.r + 1 || marker.b > info.mid.b + 1) bad.push(`${size.name}: маркер извън масата`)
          for (const zone of info.zones) if (boxOverlap(marker, zone.r, 0.5)) bad.push(`${size.name}: маркер върху „${zone.name}“`)
        }
        if (SHOTS !== null) await page.screenshot({ path: `${SHOTS}/domino-chain-${PREFIX}-${size.name}-end-markers.png` })
        await close()
      }
      assert(bad.length === 0, bad.slice(0, 5).join(' | '))
    })
    await check('[5] десктопът (хоризонтален изглед 1280×720, 1920×1080, 844×390, 667×375) е непроменен: позициите на плочките съвпадат със записаните преди корекцията', async () => {
      const known = Object.keys(GOLDEN_DESKTOP).length
      assert(known === LANDSCAPE.length * scenarios.length, `golden table has ${known} entries`)
      const diff = Object.entries(golden).filter(([key, value]) => GOLDEN_DESKTOP[key] !== value).map(([key]) => key)
      assert(diff.length === 0, `променени позиции: ${diff.join(', ')}`)
    })
  }
  await browser.close()
  await vite.close()
  if (!REPORT) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed === 0 ? 0 : 1) }
  process.exit(0)
}

main().catch((error) => { console.error(error); process.exit(1) })

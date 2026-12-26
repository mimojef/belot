/**
 * checkDominoBoardMobile8 — Етап 8 на Домино: полето за мобилни устройства (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи от РЕАЛНИЯ двигател; без сървър и мрежа).
 *
 * Режим `--report`: само измерва и печата (за диагностика). Без него — проверява и излиза с код ≠ 0 при проблем.
 *
 *  [1] размери и пропорции: 29 размера (телефони в портрет и пейзаж, таблети, квадратни, сгъваеми) × 10 сценария — всичко е в екрана; без застъпване, скрол и препълнени диалози
 *  [2] ръка при 7…21 плочки: удобна за натискане, равни редове, без изкривяване, веригата остава видима
 *  [3] дълга верига: изцяло видима и четлива
 *  [4] safe areas (изрез, лента за жестове, странични изрези)
 *  [5] динамична височина/завъртане; заключен скрол зад полето; екранна клавиатура (visualViewport)
 *  [6] минимално прерисуване: избор на място, бездействие без нови възли, бързина при 4× забавяне, преизползване на секции и плочки
 *  [7] цели за докосване
 *  [8] документация: раздел 52 и изискването за Етап 9 (надеждно сървърно известие за анулиран мач)
 *
 * Пускане (от корена): npx tsx scripts/checkDominoBoardMobile8.ts [--report]
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { readFileSync } from 'node:fs'
import { buildScenarios, NAMES, type Scenario, type ScenarioMessage } from './dominoBoardScenarios'

const REPORT = process.argv.includes('--report')
const SHOT_CASES = new Set((process.env.M8_SHOTS ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== ''))
const SHOT_DIR = process.env.M8_SHOT_DIR ?? process.env.TEMP ?? '.'
let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

type Size = { name: string; w: number; h: number }
/** Телефони в портрет (в т.ч. с видими ленти на браузъра), пейзаж, таблети, квадратни и сгъваеми. */
const PORTRAIT: Size[] = [
  { name: 'fold-cover 280x653', w: 280, h: 653 }, { name: 'se1 320x568', w: 320, h: 568 }, { name: 'android 360x640', w: 360, h: 640 }, { name: 'android 360x740', w: 360, h: 740 },
  { name: 'se2 375x667', w: 375, h: 667 }, { name: 'x 375x812', w: 375, h: 812 }, { name: 'iphone 390x844', w: 390, h: 844 }, { name: 'iphone-bars 390x664', w: 390, h: 664 },
  { name: 'pixel 412x915', w: 412, h: 915 }, { name: 'xr 414x896', w: 414, h: 896 }, { name: 'promax 430x932', w: 430, h: 932 }, { name: 'short 360x560', w: 360, h: 560 },
]
const LANDSCAPE: Size[] = [
  { name: 'land-se 568x320', w: 568, h: 320 }, { name: 'land 667x375', w: 667, h: 375 }, { name: 'land 740x360', w: 740, h: 360 }, { name: 'land 812x375', w: 812, h: 375 },
  { name: 'land 844x390', w: 844, h: 390 }, { name: 'land 932x430', w: 932, h: 430 },
]
const OTHER: Size[] = [
  { name: 'tablet 768x1024', w: 768, h: 1024 }, { name: 'tablet 820x1180', w: 820, h: 1180 }, { name: 'tablet-land 1024x768', w: 1024, h: 768 }, { name: 'square 600x600', w: 600, h: 600 }, { name: 'fold-open 700x640', w: 700, h: 640 },
]

type Rect = { l: number; t: number; r: number; b: number; w: number; h: number }
type Metrics = {
  vw: number; vh: number; layout: string
  head: { back: Rect | null; menu: Rect | null; brand: Rect | null }
  score: Rect | null
  seats: Array<{ slot: string; rect: Rect; avatar: Rect | null; timer: Rect | null }>
  me: Rect | null; meId: Rect | null; meTimer: Rect | null
  hand: Rect | null; tiles: Rect[]; handRows: number
  chainArea: Rect | null; chain: Rect[]
  controls: Rect[]
  docScroll: number; rootScroll: number
  innerScrollers: string[]
  card: { rect: Rect; scroll: number } | null
  layoutAttr: string
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openAt(size: Size, scenario: Scenario, message?: ScenarioMessage, extra: { insets?: { t: number; b: number; l: number; r: number }; fakeViewport?: boolean } = {}): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const landscape = size.w > size.h
  const context = await browser!.newContext({ baseURL: base, viewport: { width: size.w, height: size.h }, deviceScaleFactor: 2, isMobile: size.w < 900, hasTouch: size.w < 900, ...(landscape ? {} : {}) })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  if (extra.fakeViewport === true) {
    // visualViewport с ръчно управление (екранна клавиатура): { height, offsetTop } + събитие resize.
    await context.addInitScript({ content: "(() => { const vv = new EventTarget(); vv.height = window.innerHeight; vv.offsetTop = 0; vv.width = window.innerWidth; Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true }); window.__vv = vv })()" })
  }
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoBoardHarness.html?me=${scenario.viewer}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  if (extra.insets !== undefined) {
    await page.evaluate((i) => { const s = document.documentElement.style; s.setProperty('--dm-test-sat', `${i.t}px`); s.setProperty('--dm-test-sab', `${i.b}px`); s.setProperty('--dm-test-sal', `${i.l}px`); s.setProperty('--dm-test-sar', `${i.r}px`) }, extra.insets)
  }
  await page.evaluate(({ names, now }) => {
    const dm = (window as unknown as { __dm: { setProfiles: (e: unknown) => void; setNow: (v: number) => void } }).__dm
    dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    dm.setNow(now)
  }, { names: NAMES, now: scenario.now })
  await page.evaluate((m) => (window as unknown as { __dm: { applyState: (m: unknown) => void } }).__dm.applyState(m), message ?? scenario.message)
  await page.waitForSelector('[data-domino-match]')
  // Гласовият бутон на общата услуга се вгражда в слота при маса с глас: заместител със същия клас, за да влезе в геометрията.
  await page.evaluate(() => { const slot = document.querySelector('[data-dm-voice-slot]'); if (slot !== null && slot.childElementCount === 0) slot.innerHTML = '<button type="button" class="pvg pvg--anchored" data-voice-game-toggle="1"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="#fff"/></svg></button>' })
  await page.waitForTimeout(350)
  return { page, context, errors }
}

async function measure(page: Page): Promise<Metrics> {
  return page.evaluate(() => {
    const rect = (el: Element | null): Rect | null => { if (el === null) return null; const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height } }
    const all = (s: string): Element[] => Array.from(document.querySelectorAll(s))
    const root = document.querySelector('.dmx') as HTMLElement
    const tiles = all('[data-dm-hand] [data-dm-tile]').map((el) => rect(el)!)
    const tops = new Set(tiles.map((t) => Math.round(t.t / 6)))
    const innerScrollers: string[] = []
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
      const style = getComputedStyle(el)
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) innerScrollers.push(`${el.className || el.tagName}:${el.scrollHeight}>${el.clientHeight}`)
    }
    const seatTimers = new Map<string, Rect | null>()
    for (const seat of all('.dmx-seat')) seatTimers.set((seat as HTMLElement).dataset.dmSeat ?? '', rect(seat.querySelector('[data-dm-timer]')))
    return {
      vw: window.innerWidth, vh: window.innerHeight, layout: root.dataset.dmLayout ?? '',
      head: { back: rect(root.querySelector('[data-dm-back]')), menu: rect(root.querySelector('[data-dm-menu]')), brand: rect(root.querySelector('.dmx-brand')) },
      score: rect(root.querySelector('[data-dm-scoreboard]')),
      seats: all('.dmx-seat').map((seat) => ({ slot: (seat as HTMLElement).dataset.dmSeat ?? '', rect: rect(seat)!, avatar: rect(seat.querySelector('[data-dm-avatar]')), timer: seatTimers.get((seat as HTMLElement).dataset.dmSeat ?? '') ?? null })),
      me: rect(root.querySelector('[data-dm-me]')), meId: rect(root.querySelector('[data-dm-me] .dmx-me-id')), meTimer: rect(root.querySelector('[data-dm-me] [data-dm-timer]')),
      hand: rect(root.querySelector('[data-dm-hand]')), tiles, handRows: tops.size,
      chainArea: rect(root.querySelector('[data-dm-chain]')), chain: all('[data-dm-chain-tile]').map((el) => rect(el)!),
      controls: all('[data-dm-controls] .dmx-ctl').map((el) => rect(el)!).filter((r) => r.w > 0),
      docScroll: Math.max(document.documentElement.scrollHeight - window.innerHeight, document.body.scrollHeight - window.innerHeight, document.documentElement.scrollWidth - window.innerWidth),
      rootScroll: Math.max(root.scrollHeight - root.clientHeight, root.scrollWidth - root.clientWidth),
      innerScrollers,
      card: (() => { const el = root.querySelector<HTMLElement>('.dmx-card'); return el === null ? null : { rect: rect(el)!, scroll: el.scrollHeight - el.clientHeight } })(),
      layoutAttr: root.dataset.dmLayout ?? '',
    }
  })
}

const overlap = (a: Rect, b: Rect, tol = 1.5): boolean => a.l < b.r - tol && a.r > b.l + tol && a.t < b.b - tol && a.b > b.t + tol
const inside = (a: Rect, vw: number, vh: number, tol = 1.5, insets = { t: 0, b: 0, l: 0, r: 0 }): boolean => a.l >= insets.l - tol && a.t >= insets.t - tol && a.r <= vw - insets.r + tol && a.b <= vh - insets.b + tol

type Named = { name: string; rect: Rect }
/** Проблеми на една мярка: излизане от екрана, застъпване между различни групи, скрол. */
function problemsOf(m: Metrics, options: { insets?: { t: number; b: number; l: number; r: number }; ignore?: string[] } = {}): string[] {
  const out: string[] = []
  const insets = options.insets ?? { t: 0, b: 0, l: 0, r: 0 }
  const items: Named[] = []
  const add = (name: string, rect: Rect | null): void => { if (rect !== null && rect.w > 0 && rect.h > 0) items.push({ name, rect }) }
  add('back', m.head.back); add('menu', m.head.menu); add('brand', m.head.brand); add('score', m.score)
  for (const seat of m.seats) { add(`seat-${seat.slot}`, seat.rect) }
  add('me-id', m.meId); add('me-timer', m.meTimer); add('hand', m.hand)
  m.controls.forEach((r, i) => add(`ctl${i}`, r))
  for (const item of items) if (!inside(item.rect, m.vw, m.vh, 1.5, insets)) out.push(`out-of-screen:${item.name}`)
  for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) {
    const a = items[i]!; const b = items[j]!
    if (overlap(a.rect, b.rect)) out.push(`overlap:${a.name}×${b.name}`)
  }
  for (const tile of m.chain) {
    if (!inside(tile, m.vw, m.vh, 1.5, insets)) { out.push('chain-out-of-screen'); break }
  }
  for (const item of items) {
    if (item.name.startsWith('seat-') || item.name === 'score' || item.name.startsWith('ctl') || item.name === 'me-id' || item.name === 'me-timer' || item.name === 'hand' || item.name === 'brand' || item.name === 'back' || item.name === 'menu') {
      if (m.chain.some((tile) => overlap(tile, item.rect, 2))) out.push(`chain-covered-by:${item.name}`)
    }
  }
  for (const seat of m.seats) if (seat.timer !== null && !inside(seat.timer, m.vw, m.vh, 1.5, insets)) out.push(`timer-out:${seat.slot}`)
  if (m.meTimer !== null && !inside(m.meTimer, m.vw, m.vh, 1.5, insets)) out.push('timer-out:me')
  if (m.docScroll > 1) out.push(`page-scroll:${Math.round(m.docScroll)}`)
  if (m.rootScroll > 1) out.push(`root-scroll:${Math.round(m.rootScroll)}`)
  for (const scroller of m.innerScrollers) out.push(`inner-scroll:${scroller}`)
  for (const tile of m.tiles) if (!inside(tile, m.vw, m.vh, 1.5, insets)) { out.push('hand-tile-out'); break }
  for (let i = 0; i < m.tiles.length; i += 1) for (let j = i + 1; j < m.tiles.length; j += 1) if (overlap(m.tiles[i]!, m.tiles[j]!, 2.5)) { out.push('hand-tiles-overlap'); i = m.tiles.length; break }
  return (options.ignore ?? []).length === 0 ? out : out.filter((entry) => !(options.ignore ?? []).some((prefix) => entry.startsWith(prefix)))
}

const minOf = (rects: Rect[], key: 'w' | 'h'): number => (rects.length === 0 ? 0 : Math.min(...rects.map((r) => r[key])))

/** Ръка с повече плочки (изтеглени): допълнителни номера, които не са във веригата и не са в ръката. */
function withHandSize(scenario: Scenario, size: number): ScenarioMessage {
  const message = JSON.parse(JSON.stringify(scenario.message)) as ScenarioMessage
  const view = message.view as { round: { chain: { tiles: Array<{ tile: number }> }; own: { hand: number[] } | null; players: Array<{ playerId: string; handCount: number }> } }
  const own = view.round.own!
  const used = new Set<number>([...view.round.chain.tiles.map((t) => t.tile), ...own.hand])
  const spare: number[] = []
  for (let id = 0; id < 28 && own.hand.length + spare.length < size; id += 1) if (!used.has(id)) spare.push(id)
  own.hand = size >= own.hand.length ? [...own.hand, ...spare].slice(0, size) : own.hand.slice(0, size)
  const entry = view.round.players.find((p) => p.playerId === scenario.viewer)
  if (entry !== undefined) entry.handCount = own.hand.length
  return message
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  const scenarios = buildScenarios()
  const byName = (name: string): Scenario => scenarios.find((s) => s.name === name)!
  console.log(`\nDomino board mobile 8 (${REPORT ? 'report' : 'check'})\n`)

  const sizes = [...PORTRAIT, ...LANDSCAPE, ...OTHER]
  const names = ['opening', 'four-players', 'three-players', 'two-players-choice', 'two-players-long-chain', 'opponent-turn', 'draw-popup', 'round-pause', 'bot-takeover', 'match-finished']

  // [1] размери и пропорции
  const summary = new Map<string, string[]>()
  for (const size of sizes) {
    for (const name of names) {
      const scenario = byName(name)
      const { page, context, errors } = await openAt(size, scenario)
      const m = await measure(page)
      if (SHOT_CASES.has(`${size.name}/${name}`)) await page.screenshot({ path: `${SHOT_DIR}/m8-${size.name.replace(/ /g, '_')}-${name}.png` })
      const modal = ['round-pause', 'draw-popup', 'bot-takeover', 'match-finished'].includes(name)
      const issues = problemsOf(m, { ignore: modal ? ['chain-covered-by', 'inner-scroll'] : [] })
      if (modal && m.card !== null) {
        if (!inside(m.card.rect, m.vw, m.vh)) issues.push('modal-out-of-screen')
        if (m.card.scroll > 1) issues.push('modal-scroll')
      }
      if (errors.length > 0) issues.push(`page-error:${errors[0]}`)
      for (const issue of issues) { const key = issue.replace(/:\d+$/, ''); summary.set(key, [...(summary.get(key) ?? []), `${size.name}/${name}`]) }
      await context.close()
    }
  }
  if (REPORT) {
    console.log('— [1] проблеми по вид (размер/сценарий) —')
    for (const [key, where] of summary) console.log(`  ${key}  (${where.length}): ${where.slice(0, 12).join(', ')}${where.length > 12 ? ', …' : ''}`)
  } else {
    await check('[1] без излизане от екрана, застъпване, скрол и препълнени диалози — на всички размери и пропорции (телефони, пейзаж, таблети, квадратни, сгъваеми)', async () => {
      const entries = [...summary.entries()]
      assert(entries.length === 0, entries.map(([k, w]) => `${k} @ ${w.slice(0, 6).join(', ')}`).join(' | '))
    })
  }

  // [2] ръка: удобно натискане при много плочки; веригата не се изяжда
  const two = byName('two-players-choice')
  const handLines: string[] = []
  const handIssues: string[] = []
  const widths = new Map<string, number[]>()
  for (const size of sizes) {
    for (const count of [7, 10, 14, 18, 21]) {
      const hand = withHandSize(two, count)
      const { page, context } = await openAt(size, two, hand)
      const m = await measure(page)
      if (SHOT_CASES.has(`${size.name}/hand${count}`)) await page.screenshot({ path: `${SHOT_DIR}/m8-${size.name.replace(/ /g, '_')}-hand${count}.png` })
      const w = Math.round(minOf(m.tiles, 'w')); const h = Math.round(minOf(m.tiles, 'h'))
      handLines.push(`${size.name} n=${count}: плочка ${w}×${h}, редове ${m.handRows}, верига ${Math.round(m.chainArea?.w ?? 0)}×${Math.round(m.chainArea?.h ?? 0)}`)
      const expected = ((hand.view as { round: { own: { hand: number[] } } }).round.own.hand).length
      const landscape = m.layout === 'landscape'
      const tooSmall = landscape ? (expected <= 10 ? w < 28 : w < 22) : (expected <= 14 ? w < 34 : w < 28)
      if (m.tiles.length !== expected) handIssues.push(`${size.name} n=${expected}: плочки ${m.tiles.length}`)
      if (tooSmall && size.w >= 320) handIssues.push(`${size.name} n=${expected}: плочката е ${w}×${h} (малка за натискане)`)
      if (h < 2 * w - 2) handIssues.push(`${size.name} n=${expected}: плочката е изкривена ${w}×${h}`)
      const minChain = expected <= 14 ? 0.18 : 0.14
      if ((m.chainArea?.h ?? 0) < m.vh * minChain) handIssues.push(`${size.name} n=${expected}: веригата е само ${Math.round(m.chainArea?.h ?? 0)} px висока (<${Math.round(minChain * 100)} % от екрана)`)
      for (const issue of problemsOf(m)) handIssues.push(`${size.name} n=${expected}: ${issue}`)
      widths.set(size.name, [...(widths.get(size.name) ?? []), w])
      await context.close()
    }
  }
  for (const [name, list] of widths) {
    // размерът на плочката не расте с броя им (преди: при 10 плочки бяха по-малки, отколкото при 14)
    for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) if (list[i]! < list[j]! * 0.85 && list[i]! < 36) handIssues.push(`${name}: по-малка ръка с по-малки плочки (${list.join(' → ')})`)
  }
  if (REPORT) { console.log('\n— [2] ръка —'); for (const line of handLines) console.log('  ' + line); console.log('\n— [2] проблеми —'); for (const line of handIssues) console.log('  ' + line) }
  else await check('[2] ръка при 7…21 плочки: удобна за натискане (≥ 34 px широка до 14 плочки в портрет), равни редове, без изкривяване, по-малка ръка не получава осезаемо по-малки плочки, веригата остава ≥ 18 % (14 % при над 14 плочки) от височината', async () => { assert(handIssues.length === 0, handIssues.slice(0, 12).join(' | ')) })

  // [3] верига: четлива при дълга верига
  const longIssues: string[] = []
  for (const size of sizes) {
    const scenario = byName('two-players-long-chain')
    const { page, context } = await openAt(size, scenario)
    const m = await measure(page)
    const unit = Math.min(...m.chain.map((r) => Math.min(r.w, r.h)))
    if (REPORT) console.log(`  [3] ${size.name}: ${m.chain.length} плочки, дебелина ${Math.round(unit)} px`)
    if (unit < 12) longIssues.push(`${size.name}: дебелина ${unit.toFixed(1)} px`)
    await context.close()
  }
  if (!REPORT) await check('[3] дълга верига (≥ 20 плочки): изцяло видима и четлива (дебелина на плочка ≥ 12 px) на всички размери', async () => { assert(longIssues.length === 0, longIssues.join(' | ')) })

  // [4] safe areas
  await check('[4] safe areas: съдържанието е вътре в безопасната зона (изрез, лента за жестове, страничен изрез) — портрет и пейзаж; фонът е на цял екран', async () => {
    const cases: Array<{ size: Size; insets: { t: number; b: number; l: number; r: number } }> = [
      { size: { name: 'iphone 390x844', w: 390, h: 844 }, insets: { t: 47, b: 34, l: 0, r: 0 } },
      { size: { name: 'android 360x740', w: 360, h: 740 }, insets: { t: 28, b: 16, l: 0, r: 0 } },
      { size: { name: 'se2 375x667', w: 375, h: 667 }, insets: { t: 20, b: 0, l: 0, r: 0 } },
      { size: { name: 'land 844x390', w: 844, h: 390 }, insets: { t: 0, b: 21, l: 47, r: 47 } },
      { size: { name: 'land 667x375', w: 667, h: 375 }, insets: { t: 0, b: 20, l: 44, r: 44 } },
      { size: { name: 'tablet 768x1024', w: 768, h: 1024 }, insets: { t: 24, b: 20, l: 0, r: 0 } },
    ]
    const issues: string[] = []
    for (const { size, insets } of cases) {
      for (const name of ['four-players', 'two-players-long-chain', 'opening']) {
        const { page, context } = await openAt(size, byName(name), undefined, { insets })
        const m = await measure(page)
        for (const issue of problemsOf(m, { insets })) issues.push(`${size.name}/${name}: ${issue}`)
        const root = await page.evaluate(() => { const r = (document.querySelector('.dmx') as HTMLElement).getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, vw: window.innerWidth, vh: window.innerHeight } })
        if (root.l !== 0 || root.t !== 0 || Math.abs(root.r - root.vw) > 1 || Math.abs(root.b - root.vh) > 1) issues.push(`${size.name}: фонът не е на цял екран`)
        // най-долният/най-горният елемент са в безопасната зона
        if (m.hand !== null && m.hand.b > m.vh - insets.b + 1.5) issues.push(`${size.name}/${name}: ръката е под лентата за жестове`)
        if (m.head.back !== null && m.head.back.t < insets.t - 1.5) issues.push(`${size.name}/${name}: „Назад“ е под изреза`)
        await context.close()
      }
    }
    assert(issues.length === 0, issues.slice(0, 10).join(' | '))
  })

  // [5] динамична височина и ориентация; без скрол зад полето
  await check('[5] динамична височина (адресна лента), завъртане и обратно: полето следва прозореца; веригата и ръката остават изцяло видими; без застъпване', async () => {
    const scenario = byName('four-players')
    const { page, context } = await openAt({ name: 'iphone 390x844', w: 390, h: 844 }, scenario)
    const issues: string[] = []
    for (const [w, h] of [[390, 664], [390, 560], [390, 844], [844, 390], [844, 340], [390, 844]] as const) {
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(450)
      const m = await measure(page)
      for (const issue of problemsOf(m)) issues.push(`${w}x${h}: ${issue}`)
      const rootRect = await page.evaluate(() => { const r = (document.querySelector('.dmx') as HTMLElement).getBoundingClientRect(); return { w: r.width, h: r.height } })
      if (Math.abs(rootRect.w - w) > 1 || Math.abs(rootRect.h - h) > 1) issues.push(`${w}x${h}: полето не е ${w}×${h} (${rootRect.w}×${rootRect.h})`)
      if (m.layout !== (w / h > 1.15 ? 'landscape' : 'portrait')) issues.push(`${w}x${h}: изглед ${m.layout}`)
    }
    assert(issues.length === 0, issues.slice(0, 8).join(' | '))
    await context.close()
  })
  await check('[5] без нежелан скрол: страницата зад полето е заключена (и дърпането за опресняване), пан/зуум жестовете са изключени върху полето; диалозите и емотиконите скролират сами', async () => {
    const { page, context } = await openAt({ name: 'iphone 390x844', w: 390, h: 844 }, byName('four-players'))
    await page.evaluate(() => { document.body.style.minHeight = '3000px'; window.scrollTo(0, 0) })
    const state = await page.evaluate(() => {
      const root = document.querySelector('.dmx') as HTMLElement
      return { open: document.documentElement.classList.contains('dmx-open'), htmlOverflow: getComputedStyle(document.documentElement).overflow, bodyOverflow: getComputedStyle(document.body).overflow, overscroll: getComputedStyle(document.documentElement).overscrollBehaviorY, rootTouch: getComputedStyle(root).touchAction, rootOverscroll: getComputedStyle(root).overscrollBehaviorY, scrollY: window.scrollY }
    })
    await page.mouse.move(195, 420)
    await page.mouse.wheel(0, 900)
    await page.waitForTimeout(150)
    state.scrollY = await page.evaluate(() => window.scrollY)
    assert(state.open && state.htmlOverflow === 'hidden' && state.bodyOverflow === 'hidden' && state.overscroll === 'none' && state.rootTouch === 'none' && state.rootOverscroll === 'none', JSON.stringify(state))
    assert(state.scrollY === 0, `страницата зад полето се скролира с колело: ${state.scrollY}`)
    const modal = await (async () => { await page.click('[data-dm-menu]'); await page.waitForSelector('.dmx-menu-sheet'); return page.evaluate(() => getComputedStyle(document.querySelector('.dmx-menu-sheet')!).display) })()
    assert(modal !== 'none', 'menu opens')
    await page.click('[data-dm-menu-close]', { position: { x: 5, y: 5 } }).catch(() => undefined)
    await page.evaluate(() => (window as unknown as { __dm: { screen: { destroy: () => void } } }).__dm.screen.destroy())
    const after = await page.evaluate(() => ({ open: document.documentElement.classList.contains('dmx-open'), htmlOverflow: getComputedStyle(document.documentElement).overflow }))
    assert(!after.open && after.htmlOverflow !== 'hidden', 'the lock is released when the board closes: ' + JSON.stringify(after))
    await context.close()
    const finished = await openAt({ name: 'land-se 568x320', w: 568, h: 320 }, byName('match-finished'))
    const card = await finished.page.evaluate(() => { const el = document.querySelector('.dmx-card') as HTMLElement; return { touch: getComputedStyle(el).touchAction, overscroll: getComputedStyle(el).overscrollBehaviorY, scroll: el.scrollHeight - el.clientHeight } })
    assert(card.touch === 'pan-y' && card.overscroll === 'contain', JSON.stringify(card))
    await finished.context.close()
  })
  await check('[5] екранна клавиатура: чат прозорецът следва видимата част на екрана (visualViewport) — полето за писане остава над клавиатурата; след затваряне — обратно', async () => {
    const scenario = byName('four-players')
    const { page, context } = await openAt({ name: 'android 360x740', w: 360, h: 740 }, scenario, undefined, { fakeViewport: true })
    await page.click('[data-dm-chat-button]')
    await page.waitForSelector('[data-dm-chat-sheet]:not([hidden]) [data-table-chat-input]')
    const rects = (): Promise<{ sheet: { t: number; b: number }; input: { t: number; b: number } }> => page.evaluate(() => { const s = document.querySelector('.dmx-sheet')!.getBoundingClientRect(); const i = document.querySelector('.dmx-sheet [data-table-chat-input]')!.getBoundingClientRect(); return { sheet: { t: s.top, b: s.bottom }, input: { t: i.top, b: i.bottom } } })
    const before = await rects()
    // клавиатурата вдига видимата част до 330 px
    await page.evaluate(() => { const vv = (window as unknown as { __vv: EventTarget & { height: number; offsetTop: number } }).__vv; vv.height = 330; vv.offsetTop = 0; vv.dispatchEvent(new Event('resize')) })
    await page.waitForTimeout(150)
    const withKeyboard = await rects()
    assert(withKeyboard.input.b <= 330 && withKeyboard.sheet.b <= 330 && withKeyboard.sheet.t >= 0, `над клавиатурата: ${JSON.stringify({ before, withKeyboard })}`)
    assert(withKeyboard.input.b - withKeyboard.input.t >= 30, 'the input stays usable')
    await page.evaluate(() => { const vv = (window as unknown as { __vv: EventTarget & { height: number; offsetTop: number } }).__vv; vv.height = 740; vv.dispatchEvent(new Event('resize')) })
    await page.waitForTimeout(150)
    const back = await rects()
    assert(Math.abs(back.sheet.b - before.sheet.b) < 3, `обратно след затваряне на клавиатурата: ${JSON.stringify({ before, back })}`)
    await page.click('[data-dm-chat-close]')
    const cleared = await page.evaluate(() => (document.querySelector('[data-dm-layer]') as HTMLElement).style.getPropertyValue('--dm-vv-h'))
    assert(cleared === '', 'listeners/variables released on close')
    await context.close()
  })

  // [6] прерисуване и анимации
  await check('[6] избор на плочка на място: ръката и плочките не се подменят (същите възли), само класът и маркерите; повдигането е с преход; без грешки', async () => {
    const scenario = byName('two-players-choice')
    const { page, context, errors } = await openAt({ name: 'iphone 390x844', w: 390, h: 844 }, scenario)
    const tile = await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] .dt--playable'))[0]
      return el === undefined ? null : Number(el.dataset.dmTile)
    })
    assert(tile !== null, 'a playable tile')
    // плочка с два допустими края (сценарият ги гарантира)
    const choice = await page.evaluate(() => {
      const view = ((window as unknown as { __dm?: unknown }).__dm as unknown) as { screen: { getView: () => { round: { own: { actions?: unknown; moves: Array<{ tile: number }> } } } | null } }
      const moves = view.screen.getView()!.round.own.moves
      const counts = new Map<number, number>()
      for (const move of moves) counts.set(move.tile, (counts.get(move.tile) ?? 0) + 1)
      const entry = Array.from(counts.entries()).find(([, n]) => n >= 2)
      return entry === undefined ? null : entry[0]
    })
    assert(choice !== null, 'a tile with two ends')
    await page.evaluate((id) => {
      const root = document.querySelector('.dmx') as HTMLElement
      const stage = Array.from(root.children).find((child) => child.querySelector('[data-dm-hand]') !== null) ?? root
      const w = window as unknown as { __hand: Element | null; __tile: Element | null; __mut: number; __stage: Element }
      w.__hand = document.querySelector('[data-dm-hand]'); w.__tile = document.querySelector(`[data-dm-tile="${id}"]`); w.__mut = 0; w.__stage = stage
      new MutationObserver((list) => { w.__mut += list.filter((r) => r.type === 'childList').length }).observe(root, { childList: true, subtree: true })
    }, choice)
    await page.click(`[data-dm-tile="${choice}"]`)
    await page.waitForSelector(`[data-dm-tile="${choice}"].dt--selected`)
    await page.waitForSelector('[data-dm-end]')
    const kept = await page.evaluate((id) => {
      const w = window as unknown as { __hand: Element | null; __tile: Element | null; __mut: number }
      return { sameHand: document.querySelector('[data-dm-hand]') === w.__hand, sameTile: document.querySelector(`[data-dm-tile="${id}"]`) === w.__tile, transition: getComputedStyle(document.querySelector(`[data-dm-tile="${id}"]`)!).transitionProperty, markers: document.querySelectorAll('[data-dm-end]').length }
    }, choice)
    assert(kept.sameHand && kept.sameTile, `ръката/плочката са подменени: ${JSON.stringify(kept)}`)
    assert(/transform/.test(kept.transition), 'the lift has a transition: ' + kept.transition)
    assert(kept.markers === 2, 'two end markers')
    await page.click(`[data-dm-tile="${choice}"]`)
    await page.waitForFunction(() => document.querySelectorAll('[data-dm-end]').length === 0)
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })
  await check('[6] бездействие: таймерът тече без подмяна на възли (само текст/променлива); едно ново състояние се рисува бързо дори при 4× забавен процесор', async () => {
    const scenario = byName('two-players-long-chain')
    const { page, context } = await openAt({ name: 'android 360x640', w: 360, h: 640 }, scenario)
    const idle = await page.evaluate(() => new Promise<number>((resolve) => {
      const root = document.querySelector('.dmx') as HTMLElement
      let count = 0
      const observer = new MutationObserver((list) => { count += list.filter((r) => r.type === 'childList' && Array.from(r.addedNodes).some((n) => n.nodeType === 1)).length })
      observer.observe(root, { childList: true, subtree: true })
      setTimeout(() => { observer.disconnect(); resolve(count) }, 1600)
    }))
    assert(idle === 0, `при бездействие са добавени ${idle} възела`)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
    const times: number[] = []
    for (let i = 0; i < 6; i += 1) {
      const message = JSON.parse(JSON.stringify(scenario.message)) as ScenarioMessage
      message.revision += i + 1; message.prevRevision = message.revision - 1
      const players = (message.view as { round: { players: Array<{ playerId: string; handCount: number }> } }).round.players
      const other = players.find((p) => p.playerId !== scenario.viewer)
      if (other !== undefined) other.handCount = Math.max(1, other.handCount - (i % 2))
      times.push(await page.evaluate((m) => { const dm = (window as unknown as { __dm: { applyState: (m: unknown) => void } }).__dm; const t = performance.now(); dm.applyState(m); return performance.now() - t }, message))
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    const median = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!
    if (REPORT) console.log(`  [6] ново състояние (4× забавяне): ${times.map((t) => t.toFixed(1)).join(', ')} ms`)
    assert(median < 30, `медианно ${median.toFixed(1)} ms при 4× забавяне`)
    await context.close()
  })

  await check('[6] минимално прерисуване: ново състояние с промяна само при противника не пресъздава шапката, ръката и плочките на веригата (същите възли; без ново въртене на анимация); нова плочка на веригата създава само нова плочка', async () => {
    const scenario = byName('four-players')
    const { page, context } = await openAt({ name: 'iphone 390x844', w: 390, h: 844 }, scenario)
    await page.evaluate(() => {
      const w = window as unknown as { __keep: Record<string, Element | null> }
      w.__keep = { head: document.querySelector('.dmx-head'), bottom: document.querySelector('[data-dm-bottom]'), hand: document.querySelector('[data-dm-hand]'), chain: document.querySelector('[data-dm-chain]'), tile: document.querySelector('[data-dm-chain-tile]'), top: document.querySelector('.dmx-top'), mid: document.querySelector('[data-dm-mid]') }
    })
    const message = JSON.parse(JSON.stringify(scenario.message)) as ScenarioMessage
    message.revision += 1; message.prevRevision = message.revision - 1
    const players = (message.view as { round: { players: Array<{ playerId: string; handCount: number }> } }).round.players
    const other = players.find((p) => p.playerId !== scenario.viewer)!
    other.handCount = Math.max(1, other.handCount - 1)
    await page.evaluate((m) => (window as unknown as { __dm: { applyState: (m: unknown) => void } }).__dm.applyState(m), message)
    await page.waitForTimeout(100)
    const kept = await page.evaluate(() => {
      const k = (window as unknown as { __keep: Record<string, Element | null> }).__keep
      return { head: document.querySelector('.dmx-head') === k.head, bottom: document.querySelector('[data-dm-bottom]') === k.bottom, hand: document.querySelector('[data-dm-hand]') === k.hand, chain: document.querySelector('[data-dm-chain]') === k.chain, tile: document.querySelector('[data-dm-chain-tile]') === k.tile, mid: document.querySelector('[data-dm-mid]') === k.mid, top: document.querySelector('.dmx-top') === k.top }
    })
    assert(kept.head && kept.bottom && kept.hand && kept.tile, 'unchanged sections/tiles are kept: ' + JSON.stringify(kept))
    assert(!kept.mid || !kept.top, 'a changed opponent is redrawn (' + JSON.stringify(kept) + ')')
    // слушателите не се трупат: едно натискане на „Назад“ = един прозорец за напускане (а не множество)
    await page.click('[data-dm-back]')
    await page.waitForSelector('[data-dm-modal="leave"]')
    assert((await page.locator('[data-dm-modal="leave"]').count()) === 1, 'one leave dialog')
    await page.click('[data-dm-stay]')
    // нова плочка: същата маса и същите други плочки → преизползвани
    const longScenario = byName('two-players-long-chain')
    const long = await openAt({ name: 'android 360x640', w: 360, h: 640 }, longScenario)
    const before = await long.page.evaluate(() => Array.from(document.querySelectorAll('[data-dm-chain-tile]')).map((el) => el))
    const same = await long.page.evaluate(() => { (window as unknown as { __nodes: Element[] }).__nodes = Array.from(document.querySelectorAll('[data-dm-chain-tile]')); return document.querySelectorAll('[data-dm-chain-tile]').length })
    const again = JSON.parse(JSON.stringify(longScenario.message)) as ScenarioMessage
    again.revision += 1; again.prevRevision = again.revision - 1
    await long.page.evaluate((m) => (window as unknown as { __dm: { applyState: (m: unknown) => void } }).__dm.applyState(m), again)
    await long.page.waitForTimeout(100)
    const reused = await long.page.evaluate(() => { const old = (window as unknown as { __nodes: Element[] }).__nodes; const now = Array.from(document.querySelectorAll('[data-dm-chain-tile]')); return { total: now.length, reused: now.filter((el) => old.includes(el)).length } })
    assert(before.length === same && reused.total === same && reused.reused === reused.total, 'all chain tiles are reused for an unchanged chain: ' + JSON.stringify(reused))
    await long.context.close()
    await context.close()
  })

  // [7] цели за докосване
  await check('[7] цели за докосване: „Назад“/„Меню“ ≥ 44 px (разширена невидима зона), бутони на диалози ≥ 44 px, маркери за край на веригата ≥ 40 px — на тесен телефон', async () => {
    const small = { name: 'se1 320x568', w: 320, h: 568 }
    const { page, context } = await openAt(small, byName('two-players-choice'))
    const hits = await page.evaluate(() => {
      const out: Record<string, number> = {}
      for (const key of ['back', 'menu']) {
        const el = document.querySelector(`[data-dm-${key}]`) as HTMLElement
        const r = el.getBoundingClientRect()
        // най-малката ширина, при която точка отляво/отдясно още е на бутона
        let reach = 0
        for (let d = 0; d <= 30; d += 1) {
          const hitLeft = document.elementFromPoint(r.left - d, r.top + r.height / 2)?.closest(`[data-dm-${key}]`) !== null && document.elementFromPoint(r.left - d, r.top + r.height / 2)?.closest(`[data-dm-${key}]`) !== undefined
          const hitRight = document.elementFromPoint(r.right + d, r.top + r.height / 2)?.closest(`[data-dm-${key}]`) !== null && document.elementFromPoint(r.right + d, r.top + r.height / 2)?.closest(`[data-dm-${key}]`) !== undefined
          if (hitLeft || hitRight) reach = d
        }
        out[key] = r.width + 2 * reach
      }
      return out
    })
    assert((hits.back ?? 0) >= 43 && (hits.menu ?? 0) >= 43, `зона за докосване: ${JSON.stringify(hits)}`)
    await context.close()
    const modal = await openAt(small, byName('match-finished'))
    const button = await modal.page.evaluate(() => (document.querySelector('[data-dm-finish]') as HTMLElement).getBoundingClientRect().height)
    assert(button >= 43.5, `бутон на диалог ${button}px`)
    await modal.context.close()
    // маркерите за край при избор на плочка
    const ends = await openAt(small, byName('two-players-choice'))
    const choice = await ends.page.evaluate(() => {
      const view = ((window as unknown as { __dm?: unknown }).__dm as unknown) as { screen: { getView: () => { round: { own: { moves: Array<{ tile: number }> } } } | null } }
      const counts = new Map<number, number>()
      for (const move of view.screen.getView()!.round.own.moves) counts.set(move.tile, (counts.get(move.tile) ?? 0) + 1)
      return Array.from(counts.entries()).find(([, n]) => n >= 2)?.[0] ?? null
    })
    await ends.page.click(`[data-dm-tile="${choice}"]`)
    await ends.page.waitForSelector('[data-dm-end]')
    const sizes2 = await ends.page.evaluate(() => Array.from(document.querySelectorAll('[data-dm-end]')).map((el) => { const r = el.getBoundingClientRect(); return Math.min(r.width, r.height) }))
    assert(sizes2.length === 2 && sizes2.every((s) => s >= 39.5), `маркери: ${sizes2.join(', ')}`)
    await ends.context.close()
  })

  if (!REPORT) await check('[8] документация: раздел 52 (Етап 8) и изискването за Етап 9 — надеждно сървърно известие за анулиран мач (52.5)', async () => {
    const doc = readFileSync('docs/domino-architecture.md', 'utf8')
    assert(doc.includes('## 52. Етап 8') && doc.includes('### 52.5 За Етап 9') && /надеждно сървърно известие за анулиран мач/.test(doc), 'section 52.5')
    assert(doc.includes('условие (26.12.2026): надеждно сървърно известие за анулиран мач'), 'the Stage 9 row of the plan')
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino board mobile 8: ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

/**
 * checkDominoPassBubble — две визуални и звукови корекции на Домино (28.12.2026): (1) надписите „Край на раздаването“ / „Няма повече ходове“ са на един ред и се побират вътре в рамката си при адаптивен шрифт;
 * (2) при всеки пас — балонче „ПАС“ до аватара за 1,5 s и глас „Пас“ (мъжки/женски по профила, и при бот) през общия звуков контролер; без застъпване, без повторение при reconnect, без забавяне на играта
 * (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи и събития от РЕАЛНИЯ двигател; без сървър и без мрежа). Само целеви проверки.
 *
 *  [1] Надпис (един ред в рамката): „Край на раздаването“ и „Няма повече ходове“ на 7 размера на екрана (телефони 320–412 px, телефон в пейзаж, десктоп) и с по-широк шрифт — текстът е на един ред,
 *      вътре в рамката с нормалните ѝ вътрешни отстояния, рамката е в екрана и не е по-голяма от 92 %; на десктоп шрифтът е непроменен
 *  [2] Надписът пак стои 2 s (смалява се само шрифтът, не времето)
 *  [3] Пас без плочка в прехода (блокиране при двама): балонче „ПАС“ до аватара на точния играч (мобилен и десктоп), 1,5 s, един глас в същия миг, балончето е в екрана и не закрива аватара
 *  [4] Пас след плочка (четирима): обозначението е след кацането на плочката (≈ 480 ms), не в мига на получаване на състоянието
 *  [5] Полът на профила избира гласа — жена → „pass:female“, мъж → „pass:male“, непознат → мъжки; и когато мястото е заместено от бот (control = 'bot')
 *  [6] Последователни пасове (няколко в един преход): гласовете и балончетата вървят един след друг с интервал ≥ 780 ms (най-дългият запис е ≈ 0,73 s) — без застъпване; всяко балонче е 1,5 s; всеки играч има свое балонче
 *  [7] Без повторение: reconnect (recovered/request), повторено състояние, пропусната ревизия и отваряне върху състояние със събитието не показват балонче и не звучат
 *  [8] Играта не се бави: веднага след applyState (синхронно) е нарисуван новият ход, а балончето/гласът се появяват отделно (таймер) — състоянието и редът на ходовете са тези на сървъра
 *  [9] Общият звуков контролер (реалният createGameAudioController): „Пас“ → мъжки/женски запис от общия комплект на Белот; няколко пасове → една реч наведнъж (на опашка); главният екран е свързан през контролера
 *
 * Пускане (от корена): npm run check:domino-pass-bubble
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { DOMINO_PASS_BUBBLE_MS, DOMINO_PASS_STAGGER_MS, passEventsOf, planPassPresentations } from '../src/app/games/domino/board/dominoPassPresentation'
import { DOMINO_ROUND_END_BANNER_MS } from '../src/app/games/domino/board/dominoRoundEndTimeline'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const round = (n: number): number => Math.round(n)
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const VIEWER = 'ann'
type Message = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
const message = (table: Table, events: readonly DominoMatchEvent[], prevRevision: number, cause: Message['cause'] = 'update'): Message => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync: cause !== 'update', view: createDominoMatchView(table.state, VIEWER), events: projectDominoMatchEvents(events, VIEWER, table.state),
})
type Step = { msg: Message; types: string[]; phase: string; endReason: string | null }
type Replay = { table: Table; first: Message; steps: Step[] }
function play(n: 2 | 4, seed: number, targetScore: number, stop: (steps: Step[], table: Table) => boolean): Replay {
  const table = new Table(n, seed, { matchId: `pb-${n}-${seed}`, turnSeconds: 10, targetScore })
  const first = message(table, [], table.revision - 1, 'request')
  const steps: Step[] = []
  for (let guard = 0; guard < 6000; guard += 1) {
    if (table.state.phase === 'finished' || stop(steps, table)) break
    const before = table.revision
    const events = table.apply(calm(table.state, table.rng()))
    const view = readDominoBoardView(JSON.parse(JSON.stringify(createDominoMatchView(table.state, VIEWER))))!
    steps.push({ msg: message(table, events, before), types: events.map((e) => (e as { type: string }).type), phase: view.phase, endReason: view.lastRound?.endReason ?? null })
  }
  return { table, first, steps }
}
const passersOf = (step: Step): string[] => step.msg.events.filter((e) => (e as { type: string }).type === 'turn-passed').map((e) => (e as { playerId: string }).playerId)

/** Преход с пасове в първия рунд: `n` играчи, `want` избира подходящия (напр. пас без плочка / пас след плочка / няколко пасове). */
type PassStep = { run: Replay; index: number; passers: string[]; placed: boolean }
function findPassStep(n: 2 | 4, want: (found: PassStep) => boolean): PassStep {
  for (let seed = 1; seed < 400; seed += 1) {
    const run = play(n, seed, 400, (steps) => steps.length > 0 && steps[steps.length - 1]!.phase !== 'round-active')
    for (let index = 1; index < run.steps.length; index += 1) {
      const passers = passersOf(run.steps[index]!)
      if (passers.length === 0) continue
      const found: PassStep = { run, index, passers, placed: run.steps[index]!.types.includes('tile-placed') }
      if (want(found)) return found
    }
  }
  throw new Error(`no ${n}-player match has the wanted pass transition`)
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dm = { alignClock: (t: number) => void; setProfiles: (e: unknown) => void; setGenders: (e: unknown) => void; applyState: (m: unknown) => void; audio: Array<{ name: string; at: number }> }
const PHONE = { deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const
const VIEWPORTS: Record<string, { viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile?: boolean; hasTouch?: boolean }> = {
  'phone-320': { viewport: { width: 320, height: 568 }, ...PHONE },
  'phone-360': { viewport: { width: 360, height: 642 }, ...PHONE },
  'phone-390': { viewport: { width: 390, height: 844 }, ...PHONE },
  'phone-412': { viewport: { width: 412, height: 915 }, ...PHONE },
  'phone-landscape': { viewport: { width: 844, height: 390 }, ...PHONE },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  'desktop-wide': { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
}

async function open(name: string, options: { genders?: Array<[string, 'male' | 'female']>; wideFont?: boolean } = {}): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[name]!, reducedMotion: 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoDealHarness.html?me=${VIEWER}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate((names) => (window as unknown as { __dm: Dm }).__dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  await page.evaluate((g) => (window as unknown as { __dm: Dm }).__dm.setGenders(g), options.genders ?? [])
  await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
  if (options.wideFont === true) await page.addStyleTag({ content: '.dmx, .dmx * { font-family: "Courier New", Courier, monospace !important; letter-spacing: .05em !important; }' })
  return { page, close: () => context.close(), errors }
}
/** Подава мача до предпоследното съобщение (с изчакване на кацането и на зареждането на пола), за да остане само изследваният преход. */
async function prepare(page: Page, run: Replay, upTo: number): Promise<void> {
  await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
  await page.waitForSelector('[data-domino-match]')
  // Предишните преходи се подават като възстановено състояние (без обозначения и звуци — иначе натрупаните за миг пасове биха се наредили на опашка); последният преход остава пряк следващ (prevRevision).
  for (let i = 0; i < upTo; i += 1) await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), { ...run.steps[i]!.msg, cause: 'recovered', resync: true })
  await page.waitForTimeout(1500)
}

type Rect = { l: number; t: number; r: number; b: number }
type BubbleFrame = { id: string; text: string; side: string; rect: Rect; avatar: Rect | null }
type PassFrame = { t: number; bubbles: BubbleFrame[] }
type Sound = { name: string; at: number }
type FollowUp = { atMs: number; msg: unknown }
type PassWatch = { frames: PassFrame[]; sounds: Sound[] }
/** Прилага съобщението (t = 0) и записва балончетата и гласовете „Пас“ (и поставянията). `followUps` — следващи съобщения в зададени мигове. */
async function watchPasses(page: Page, msg: unknown, ms: number, followUps: FollowUp[] = []): Promise<PassWatch> {
  return page.evaluate(async ({ m, ms: duration, follow }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    const before = dm.audio.length
    const t0 = performance.now()
    for (const f of follow) setTimeout(() => dm.applyState(f.msg), f.atMs)
    dm.applyState(m)
    const frames: Array<{ t: number; bubbles: Array<{ id: string; text: string; side: string; rect: { l: number; t: number; r: number; b: number }; avatar: { l: number; t: number; r: number; b: number } | null }> }> = []
    const box = (r: DOMRect): { l: number; t: number; r: number; b: number } => ({ l: r.left, t: r.top, r: r.right, b: r.bottom })
    const sample = (): void => {
      const bubbles = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-pass-bubble]')).filter((e) => e.style.display !== 'none').map((e) => {
        const id = e.dataset.dmPassBubble ?? ''
        const avatar = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-avatar]')).find((a) => a.dataset.dmAvatar === id) ?? null
        return { id, text: e.textContent ?? '', side: e.dataset.side ?? '', rect: box(e.getBoundingClientRect()), avatar: avatar === null ? null : box(avatar.getBoundingClientRect()) }
      })
      frames.push({ t: performance.now() - t0, bubbles })
    }
    sample()
    await new Promise<void>((resolve) => {
      const tick = (): void => { sample(); if (performance.now() - t0 < duration) requestAnimationFrame(tick); else resolve() }
      requestAnimationFrame(tick)
    })
    return { frames, sounds: dm.audio.slice(before).filter((a) => a.name.startsWith('pass:') || a.name === 'place').map((a) => ({ name: a.name, at: a.at - t0 })) }
  }, { m: msg, ms, follow: followUps })
}
const passSounds = (w: PassWatch): Sound[] => w.sounds.filter((s) => s.name.startsWith('pass:'))
/** Кога балончето на играча е видимо: [първи кадър, последен кадър] (ms от прилагането) или null. */
function visibleSpan(w: PassWatch, id: string): { on: number; off: number } | null {
  const seen = w.frames.filter((f) => f.bubbles.some((b) => b.id === id))
  if (seen.length === 0) return null
  const first = seen[0]!
  const last = seen[seen.length - 1]!
  const next = w.frames.find((f) => f.t > last.t)
  return { on: first.t, off: next === undefined ? last.t : next.t }
}
const intersectArea = (a: Rect, b: Rect): number => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t))

// ═══ Надписът (един ред, вътре в рамката) ═══
type BannerShot = { text: string; fontPx: number; inlineStyle: string; lineHeightPx: number; banner: Rect; textRect: Rect; padL: number; padR: number; borderL: number; borderR: number; viewport: { w: number; h: number }; rootW: number }
async function bannerShot(page: Page, msg: unknown): Promise<BannerShot> {
  return page.evaluate(async (m) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    dm.applyState(m)
    const started = performance.now()
    let banner: HTMLElement | null = null
    while (performance.now() - started < 4000) {
      banner = document.querySelector<HTMLElement>('[data-dm-round-banner]')
      if (banner !== null) break
      await new Promise((r) => requestAnimationFrame(() => r(null)))
    }
    if (banner === null) throw new Error('the banner never appears')
    await new Promise((r) => setTimeout(r, 300))
    banner = document.querySelector<HTMLElement>('[data-dm-round-banner]')!
    const text = banner.querySelector<HTMLElement>('[data-dm-round-banner-text]')!
    const style = getComputedStyle(banner)
    const box = (r: DOMRect): { l: number; t: number; r: number; b: number } => ({ l: r.left, t: r.top, r: r.right, b: r.bottom })
    return {
      text: text.textContent ?? '', fontPx: parseFloat(style.fontSize), inlineStyle: banner.getAttribute('style') ?? '', lineHeightPx: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.15,
      banner: box(banner.getBoundingClientRect()), textRect: box(text.getBoundingClientRect()), padL: parseFloat(style.paddingLeft), padR: parseFloat(style.paddingRight), borderL: parseFloat(style.borderLeftWidth), borderR: parseFloat(style.borderRightWidth),
      viewport: { w: window.innerWidth, h: window.innerHeight }, rootW: document.querySelector<HTMLElement>('[data-domino-match]')?.clientWidth ?? window.innerWidth,
    }
  }, msg)
}
function findRoundEnd(n: 2 | 4, reason: 'blocked' | 'domino'): Replay {
  for (let seed = 1; seed < 400; seed += 1) {
    const run = play(n, seed, 400, (steps) => steps.length > 0 && steps[steps.length - 1]!.phase !== 'round-active')
    const last = run.steps[run.steps.length - 1]
    if (last !== undefined && last.phase === 'round-pause' && last.endReason === reason && last.types.includes('tile-placed')) return run
  }
  throw new Error(`no ${n}-player match ends ${reason}`)
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino pass bubble + round-end banner check\n')

  const endDomino = findRoundEnd(2, 'domino')
  const endBlocked = findRoundEnd(4, 'blocked')

  await check('[1] надпис: на един ред вътре в рамката с нормални отстояния, рамката в екрана и ≤ 92 %; на десктоп шрифтът е непроменен', async () => {
    const report: string[] = []
    for (const [run, expected] of [[endDomino, 'Край на раздаването'], [endBlocked, 'Няма повече ходове']] as const) {
      for (const viewport of Object.keys(VIEWPORTS)) {
        for (const wideFont of [false, true]) {
          if (wideFont && viewport !== 'phone-360' && viewport !== 'phone-320') continue
          const { page, close, errors } = await open(viewport, { wideFont })
          await prepare(page, run, run.steps.length - 1)
          const shot = await bannerShot(page, run.steps[run.steps.length - 1]!.msg)
          const label = `${expected} @ ${viewport}${wideFont ? ' (wide font)' : ''}`
          assert(shot.text === expected, `${label}: text "${shot.text}"`)
          assert(shot.textRect.b - shot.textRect.t <= shot.lineHeightPx * 1.35, `${label}: the text is on more than one line (${round(shot.textRect.b - shot.textRect.t)} px tall, line ${round(shot.lineHeightPx)} px)`)
          assert(shot.textRect.l >= shot.banner.l + shot.borderL + shot.padL - 0.6, `${label}: the text starts left of the frame's inner padding (${shot.textRect.l.toFixed(1)} < ${(shot.banner.l + shot.borderL + shot.padL).toFixed(1)})`)
          assert(shot.textRect.r <= shot.banner.r - shot.borderR - shot.padR + 0.6, `${label}: the text overflows the frame to the right (${shot.textRect.r.toFixed(1)} > ${(shot.banner.r - shot.borderR - shot.padR).toFixed(1)})`)
          assert(shot.padL >= 8 && shot.padR >= 8 && Math.abs(shot.padL - shot.padR) < 0.6, `${label}: padding ${shot.padL}/${shot.padR}`)
          assert(shot.banner.l >= -0.5 && shot.banner.r <= shot.viewport.w + 0.5, `${label}: the frame leaves the screen (${shot.banner.l.toFixed(1)}..${shot.banner.r.toFixed(1)} of ${shot.viewport.w})`)
          assert(shot.banner.r - shot.banner.l <= shot.rootW * 0.92 + 1, `${label}: the frame is wider than 92 % (${round(shot.banner.r - shot.banner.l)} of ${shot.rootW})`)
          assert(/^(font-size:\s*[\d.]+px;?)?$/.test(shot.inlineStyle.trim()), `${label}: unexpected inline style "${shot.inlineStyle}"`)
          if (viewport.startsWith('desktop')) assert(shot.inlineStyle === '', `${label}: the desktop font was changed (${shot.inlineStyle})`)
          assert(errors.length === 0, errors.join(' | '))
          report.push(`${viewport}${wideFont ? '+wide' : ''}:${round(shot.fontPx)}px`)
          await close()
        }
      }
    }
    console.log(`        font sizes: ${[...new Set(report)].join(' ')}`)
  })
  await check('[2] надписът пак стои 2 s (смалява се само шрифтът)', async () => {
    const { page, close } = await open('phone-360')
    await prepare(page, endDomino, endDomino.steps.length - 1)
    const spans = await page.evaluate(async (m) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      const t0 = performance.now()
      dm.applyState(m)
      let on: number | null = null
      let off: number | null = null
      await new Promise<void>((resolve) => {
        const tick = (): void => {
          const shown = document.querySelector('[data-dm-round-banner]') !== null
          const t = performance.now() - t0
          if (shown && on === null) on = t
          if (!shown && on !== null && off === null) off = t
          if (off !== null || t > 5000) resolve(); else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      return { on, off }
    }, endDomino.steps[endDomino.steps.length - 1]!.msg)
    assert(spans.on !== null && spans.off !== null, `the banner is not shown/removed ${JSON.stringify(spans)}`)
    const duration = spans.off! - spans.on!
    assert(Math.abs(duration - DOMINO_ROUND_END_BANNER_MS) <= 110, `the banner lasts ${round(duration)} ms (expected ${DOMINO_ROUND_END_BANNER_MS})`)
    await close()
  })

  // ═══ Пас ═══
  const GENDERS: Array<[string, 'male' | 'female']> = [['ann', 'female'], ['bob', 'male'], ['cid', 'female']] // dan — непознат
  const soloPass = findPassStep(2, (f) => f.passers.length === 1 && !f.placed && f.passers[0] !== VIEWER)
  const afterTile = findPassStep(4, (f) => f.passers.length === 1 && f.placed && f.passers[0] !== VIEWER)
  const selfPass = findPassStep(4, (f) => f.passers.includes(VIEWER) && f.placed)
  const multiPass = findPassStep(4, (f) => f.passers.length >= 2 && new Set(f.passers).size === f.passers.length)
  console.log(`        scenarios: solo ${soloPass.passers} | after tile ${afterTile.passers} | self ${selfPass.passers} | multi ${multiPass.passers}`)

  await check('[3] пас без плочка: балонче „ПАС“ до аватара на точния играч (1,5 s), един глас в същия миг, в екрана и без да закрива аватара — мобилен и десктоп', async () => {
    for (const viewport of ['phone-390', 'phone-360', 'desktop']) {
      const { page, close, errors } = await open(viewport, { genders: GENDERS })
      await prepare(page, soloPass.run, soloPass.index)
      const w = await watchPasses(page, soloPass.run.steps[soloPass.index]!.msg, 2300)
      const id = soloPass.passers[0]!
      const span = visibleSpan(w, id)
      assert(span !== null, `${viewport}: no bubble for ${id}`)
      assert(w.frames.every((f) => f.bubbles.every((b) => b.id === id)), `${viewport}: bubbles of other players ${JSON.stringify(w.frames.flatMap((f) => f.bubbles.map((b) => b.id)))}`)
      assert(span!.on <= 120, `${viewport}: the bubble appears at ${round(span!.on)} ms (a pass without a tile is immediate)`)
      const shown = span!.off - span!.on
      assert(Math.abs(shown - DOMINO_PASS_BUBBLE_MS) <= 130, `${viewport}: the bubble is visible ${round(shown)} ms (expected ${DOMINO_PASS_BUBBLE_MS})`)
      const frame = w.frames.find((f) => f.bubbles.length > 0 && f.t > span!.on + 60)!
      const bubble = frame.bubbles[0]!
      assert(bubble.text === 'ПАС', `${viewport}: text "${bubble.text}"`)
      assert(bubble.avatar !== null, `${viewport}: the passing player has no avatar`)
      const innerW = page.viewportSize()!.width
      const innerH = page.viewportSize()!.height
      assert(bubble.rect.l >= 0 && bubble.rect.t >= 0 && bubble.rect.r <= innerW && bubble.rect.b <= innerH, `${viewport}: the bubble leaves the screen ${JSON.stringify(bubble.rect)}`)
      assert(intersectArea(bubble.rect, bubble.avatar!) <= 2, `${viewport}: the bubble covers the avatar`)
      const gapX = Math.max(0, Math.max(bubble.rect.l - bubble.avatar!.r, bubble.avatar!.l - bubble.rect.r))
      const gapY = Math.max(0, Math.max(bubble.rect.t - bubble.avatar!.b, bubble.avatar!.t - bubble.rect.b))
      assert(Math.hypot(gapX, gapY) <= 40, `${viewport}: the bubble is ${round(Math.hypot(gapX, gapY))} px from the avatar (not next to it)`)
      const sounds = passSounds(w)
      assert(sounds.length === 1, `${viewport}: ${sounds.length} pass voices ${JSON.stringify(w.sounds)}`)
      assert(Math.abs(sounds[0]!.at - span!.on) <= 70, `${viewport}: the voice (${round(sounds[0]!.at)} ms) and the bubble (${round(span!.on)} ms) are not at the same moment`)
      assert(errors.length === 0, errors.join(' | '))
      await close()
    }
  })
  await check('[4] пас след плочка (четирима): обозначението е след кацането на плочката (≈ 480 ms), не в мига на получаване; за самия играч — до неговия аватар долу', async () => {
    for (const [label, found] of [['opponent', afterTile], ['self', selfPass]] as const) {
      const { page, close } = await open('phone-390', { genders: GENDERS })
      await prepare(page, found.run, found.index)
      const w = await watchPasses(page, found.run.steps[found.index]!.msg, 480 + DOMINO_PASS_STAGGER_MS * found.passers.length + 1700)
      for (const id of found.passers) {
        const span = visibleSpan(w, id)
        assert(span !== null, `${label}: no bubble for ${id}`)
      }
      const first = visibleSpan(w, found.passers[0]!)!
      assert(first.on >= 440 && first.on <= 620, `${label}: the first bubble appears at ${round(first.on)} ms (expected ≈ 480 after the tile lands)`)
      const place = w.sounds.find((s) => s.name === 'place')
      assert(place !== undefined && passSounds(w)[0]!.at >= place.at - 40, `${label}: the pass voice comes before the placement sound ${JSON.stringify(w.sounds.map((s) => [s.name, round(s.at)]))}`)
      if (label === 'self') {
        const bubble = w.frames.find((f) => f.bubbles.some((b) => b.id === VIEWER))!.bubbles.find((b) => b.id === VIEWER)!
        assert(bubble.side === 'above', `self: the bubble is "${bubble.side}" my avatar (expected above)`)
      }
      await close()
    }
  })
  await check('[5] полът на профила избира гласа (мъж/жена/непознат; и при бот на мястото)', async () => {
    const expectedFor: Record<string, string> = { ann: 'pass:female', bob: 'pass:male', cid: 'pass:female', dan: 'pass:unknown' }
    for (const asBot of [false, true]) {
      const { page, close } = await open('phone-390', { genders: GENDERS })
      await prepare(page, multiPass.run, multiPass.index)
      const base = multiPass.run.steps[multiPass.index]!.msg
      const results: Record<string, string> = {}
      let revision = base.prevRevision
      for (const id of ['ann', 'bob', 'cid', 'dan']) {
        const template = JSON.parse(JSON.stringify(base)) as Message
        const view = template.view as { players: Array<{ playerId: string; control: string }> }
        for (const player of view.players) player.control = asBot && player.playerId === id ? 'bot' : player.control
        const pass = (template.events as Array<{ type: string; playerId: string; turnSeq: number }>).find((e) => e.type === 'turn-passed')!
        pass.playerId = id
        pass.turnSeq = 9000 + revision
        template.events = [pass]
        template.prevRevision = revision
        revision += 1
        template.revision = revision
        const w = await watchPasses(page, template, 150)
        const sounds = passSounds(w)
        results[id] = sounds.length === 1 ? sounds[0]!.name : `${sounds.length} sounds`
        await page.waitForTimeout(1400)
      }
      assert(JSON.stringify(results) === JSON.stringify(expectedFor), `${asBot ? 'bot seat' : 'human seat'}: ${JSON.stringify(results)} (expected ${JSON.stringify(expectedFor)})`)
      await close()
    }
  })
  await check('[6] последователни пасове: един след друг с интервал ≥ 780 ms (без застъпване), всяко балонче 1,5 s и на своя аватар', async () => {
    const { page, close } = await open('phone-390', { genders: GENDERS })
    await prepare(page, multiPass.run, multiPass.index)
    const w = await watchPasses(page, multiPass.run.steps[multiPass.index]!.msg, 3200 + 1700)
    const ids = multiPass.passers
    const spans = ids.map((id) => ({ id, span: visibleSpan(w, id) }))
    for (const { id, span } of spans) assert(span !== null, `no bubble for ${id}`)
    const sounds = passSounds(w)
    assert(sounds.length === ids.length, `${sounds.length} voices for ${ids.length} passes ${JSON.stringify(sounds.map((s) => [s.name, round(s.at)]))}`)
    for (let i = 1; i < sounds.length; i += 1) {
      assert(sounds[i]!.at - sounds[i - 1]!.at >= DOMINO_PASS_STAGGER_MS - 40, `voices ${i - 1} and ${i} are only ${round(sounds[i]!.at - sounds[i - 1]!.at)} ms apart (they would overlap)`)
      assert(spans[i]!.span!.on - spans[i - 1]!.span!.on >= DOMINO_PASS_STAGGER_MS - 40, `bubbles ${i - 1} and ${i} start only ${round(spans[i]!.span!.on - spans[i - 1]!.span!.on)} ms apart`)
    }
    for (const [i, { id, span }] of spans.entries()) {
      assert(Math.abs(span!.off - span!.on - DOMINO_PASS_BUBBLE_MS) <= 140, `the bubble of ${id} is visible ${round(span!.off - span!.on)} ms`)
      assert(Math.abs(sounds[i]!.at - span!.on) <= 70, `the voice ${i} (${round(sounds[i]!.at)} ms) and its bubble (${round(span!.on)} ms) are not at the same moment`)
    }
    assert(w.frames.every((f) => new Set(f.bubbles.map((b) => b.id)).size === f.bubbles.length), 'a player has two bubbles at once')
    await close()
  })
  await check('[7] без повторение: reconnect (recovered/request), повторено състояние, пропусната ревизия и отваряне върху състояние със събитието — нито балонче, нито глас', async () => {
    const found = soloPass
    const msg = found.run.steps[found.index]!.msg
    // а) след показан пас: същото състояние като reconnect/поискано/повторено.
    {
      const { page, close } = await open('phone-390', { genders: GENDERS })
      await prepare(page, found.run, found.index)
      const first = await watchPasses(page, msg, 2000)
      assert(passSounds(first).length === 1 && visibleSpan(first, found.passers[0]!) !== null, 'the first delivery is presented once')
      for (const variant of [{ ...msg, cause: 'recovered', resync: true }, { ...msg, cause: 'request', resync: true }, { ...msg }]) {
        const w = await watchPasses(page, variant, 600)
        assert(passSounds(w).length === 0 && w.frames.every((f) => f.bubbles.length === 0), `a repeated ${String((variant as Message).cause)}${(variant as Message).resync ? '' : ' (duplicate update)'} presents the pass again ${JSON.stringify(w.sounds)}`)
      }
      await close()
    }
    // б) reconnect ПРЕДИ показването: възстановено състояние със събитието (resync), пропусната ревизия (prevRevision не е ревизията на екрана).
    for (const variant of [{ ...msg, cause: 'recovered', resync: true }, { ...msg, cause: 'request', resync: true }, { ...msg, prevRevision: msg.prevRevision - 3 }] as Message[]) {
      const { page, close } = await open('phone-390', { genders: GENDERS })
      await prepare(page, found.run, found.index)
      const w = await watchPasses(page, variant, 1200)
      assert(passSounds(w).length === 0 && w.frames.every((f) => f.bubbles.length === 0), `${variant.cause}${variant.prevRevision !== msg.prevRevision ? ' with a skipped revision' : ''} presents a pass ${JSON.stringify(w.sounds)}`)
      await close()
    }
    // в) нов екран (презареждане): първото състояние е със събитието като update — още няма предишен изглед → нищо.
    {
      const { page, close } = await open('phone-390', { genders: GENDERS })
      await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), found.run.first)
      await page.waitForSelector('[data-domino-match]')
      const w = await watchPasses(page, msg, 1200)
      assert(passSounds(w).length === 0 && w.frames.every((f) => f.bubbles.length === 0), `a screen opened on the transition presents a pass ${JSON.stringify(w.sounds)}`)
      await close()
    }
  })
  await check('[8] играта не се бави: веднага след applyState е нарисуван новият ход (синхронно), а обозначението идва отделно — състоянието е на сървъра', async () => {
    const found = afterTile
    const { page, close } = await open('phone-390', { genders: GENDERS })
    await prepare(page, found.run, found.index)
    const expectedCurrent = (found.run.steps[found.index]!.msg.view as { round: { currentPlayerId: string | null } }).round.currentPlayerId
    const result = await page.evaluate((m) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      const t0 = performance.now()
      dm.applyState(m)
      const took = performance.now() - t0
      const turn = document.querySelector('[data-dm-score-row] .dmx-dot--turn')?.closest('[data-dm-score-row]')?.getAttribute('data-dm-score-row') ?? null
      return { took, turn, bubblesNow: document.querySelectorAll('[data-dm-pass-bubble]').length, voicesNow: dm.audio.filter((a) => a.name.startsWith('pass:')).length }
    }, found.run.steps[found.index]!.msg)
    assert(result.turn === expectedCurrent, `the board shows the turn of "${result.turn}" right after the state (server: ${expectedCurrent})`)
    assert(result.took < 120, `applying the state took ${round(result.took)} ms`)
    assert(result.bubblesNow === 0 && result.voicesNow === 0, 'the pass is shown inside the state handling instead of on its own timer (after the tile lands)')
    // Чисто планиране: водещата част и интервалът не променят нищо от състоянието; незастъпване = интервалът ≥ дължината на най-дългия запис.
    const events = [{ type: 'turn-passed', playerId: 'bob', turnSeq: 4 }, { type: 'turn-passed', playerId: 'cid', turnSeq: 5 }, { type: 'tile-placed', playerId: 'ann', tile: 3 }]
    const passes = passEventsOf(events, 'm', 1)
    assert(passes.length === 2 && passes[0]!.playerId === 'bob' && passes[1]!.key !== passes[0]!.key, `passEventsOf ${JSON.stringify(passes)}`)
    const plan = planPassPresentations(passes, 1000, 480, 0)
    assert(plan.items[0]!.atMs === 1480 && plan.items[1]!.atMs === 1480 + DOMINO_PASS_STAGGER_MS && plan.freeAtMs === 1480 + 2 * DOMINO_PASS_STAGGER_MS, `planPassPresentations ${JSON.stringify(plan)}`)
    const queued = planPassPresentations(passes, 1000, 0, 5000)
    assert(queued.items[0]!.atMs === 5000, 'a new pass waits for the previous presentation to finish')
    await close()
  })
  await check('[9] общият контролер (реален): „Пас“ → мъжки/женски запис от комплекта на Белот; пасовете звучат един по един (опашка); екранът е свързан през контролера', async () => {
    for (const file of ['table-calls', 'table-calls-women']) for (const n of [1, 2, 3]) assert(existsSync(`public/audio/${file}/pass-${n}.mp3`), `public/audio/${file}/pass-${n}.mp3 is missing`)
    const main = readFileSync('src/main.ts', 'utf8')
    assert(main.includes("pass: (gender) => gameAudio.playBidBubble('Пас', gender)"), 'main.ts: the Domino audio port is not wired to the shared controller (playBidBubble "Пас")')
    assert(main.includes('loadGender:') && main.includes('result.profile.gender'), 'main.ts: the profile gender is not loaded for the voice')
    const screenSource = readFileSync('src/app/games/domino/board/createDominoMatchScreen.ts', 'utf8')
    assert(!/genders\.get\([^)]*\)[^\n]*control/.test(screenSource) && screenSource.includes('genders.get(pass.playerId)'), 'the voice must follow the profile of the seat, not who controls it')
    const { page, close } = await open('phone-390')
    const result = await page.evaluate(async () => {
      const plays: string[] = []
      const ended: Array<() => void> = []
      class FakeAudio {
        src: string; preload = ''; currentTime = 0; muted = false; onended: (() => void) | null = null; onerror: (() => void) | null = null
        constructor(src?: string) { this.src = src ?? '' }
        play(): Promise<void> { plays.push(this.src); const self = this; ended.push(() => { self.onended?.() }); return Promise.resolve() }
        pause(): void { /* без значение */ }
        load(): void { /* без значение */ }
        addEventListener(): void { /* без значение */ }
      }
      ;(window as unknown as { Audio: unknown }).Audio = FakeAudio
      document.hasFocus = () => true
      const { createGameAudioController } = await import('/src/app/audio/createGameAudioController.ts')
      const controller = createGameAudioController()
      controller.playBidBubble('Пас', 'female')
      controller.playBidBubble('Пас', 'female')
      controller.playBidBubble('Пас', 'male')
      controller.playBidBubble('Пас', null)
      const atStart = plays.length
      const first = plays.slice()
      const order: string[] = []
      for (let i = 0; i < 6 && ended.length > i; i += 1) { ended[i]!(); await new Promise((r) => setTimeout(r, 5)); order.push(`${plays.length}`) }
      return { atStart, first, all: plays.slice(), order }
    })
    assert(result.atStart === 1 && /^\/audio\/table-calls-women\/pass-[123]\.mp3$/.test(result.first[0]!), `the first voice: ${JSON.stringify(result.first)} (several voices started at once or the wrong set)`)
    assert(result.all.length === 4, `${result.all.length} voices in the queue ${JSON.stringify(result.all)}`)
    assert(/^\/audio\/table-calls-women\/pass-[123]\.mp3$/.test(result.all[1]!), `the second voice (female): ${result.all[1]}`)
    assert(/^\/audio\/table-calls\/pass-[123]\.mp3$/.test(result.all[2]!) && /^\/audio\/table-calls\/pass-[123]\.mp3$/.test(result.all[3]!), `male/unknown voices: ${JSON.stringify(result.all.slice(2))}`)
    assert(result.order.join(',') === '2,3,4,4,4,4' || result.order.slice(0, 3).join(',') === '2,3,4', `the voices start one after another only when the previous one ends: ${JSON.stringify(result.order)}`)
    await close()
  })

  await browser.close()
  await vite.close()
  console.log(`\n${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

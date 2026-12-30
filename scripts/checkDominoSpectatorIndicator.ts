/**
 * checkDominoSpectatorIndicator — индикаторът „Гледат“ при играчите в Домино (по модела на Белот, „Свара“ и „Човече“), върху съобщението `domino_spectators`.
 * Реален браузър: Vite + Playwright; РЕАЛНИЯТ екран на полето върху изгледи и събития от РЕАЛНИЯ двигател (без сървър и без мрежа; сървърната страна е в check:domino-spectator).
 *
 *  [1] Свързване: `domino_spectators` отива към полето на участника (не към зрителското), общият звук и иконата са същите като в Белот/„Свара“ (файловете съществуват)
 *  [2] Видимост и звук: няма икона при празен списък; появява се при ≥ 1 зрител; един звук при реален преход 0 → ≥ 1; началният списък след пълно състояние е безмълвен; 1 → 2 и 2 → 0 без звук; пак 0 → 1 звучи
 *  [3] Разположение на 5 размера × 2 и 4 играчи: иконата е в екрана, под „Меню“, не се застъпва с бутоните, таблото, местата, заглавието, веригата и ръката; списъкът е в екрана
 *  [4] Списък: „{име} гледа вашата игра.“ за всеки зрител (имената са екранирани), отваряне/затваряне с иконата и с натискане навън, обновяване при отворен списък, празен списък го затваря
 *  [5] Без пресъздаване на полето: промяна в списъка не заменя веригата/ръката и не пуска анимации
 *  [6] Чужд мач и приключил мач: списък за друг мач не показва нищо и не звучи; на приключил мач иконата изчезва (слоят с контролите е скрит), нов списък не звучи
 *  [7] Зрителят (режим „зрител“) никога не показва индикатора и не звучи
 *
 * Пускане (от корена): npm run check:domino-spectator-indicator
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'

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

const VIEWER = 'ann'
type Message = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
const message = (table: Table, events: readonly DominoMatchEvent[], prevRevision: number, cause: Message['cause'] = 'update'): Message => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync: cause !== 'update', view: createDominoMatchView(table.state, VIEWER), events: projectDominoMatchEvents(events, VIEWER, table.state) as unknown[],
})
type Replay = { matchId: string; first: Message; steps: Message[]; last: Message }
/** Мач с няколко хода (веригата има плочки); `until` — докато мачът приключи. */
function play(n: 2 | 4, seed: number, mode: { steps: number } | { untilFinished: true }): Replay {
  const table = new Table(n, seed, { matchId: `ind-${n}-${seed}`, turnSeconds: 30, targetScore: 'untilFinished' in mode ? 10 : 400 })
  const first = message(table, [], table.revision - 1, 'request')
  const steps: Message[] = []
  for (let guard = 0; guard < 6000; guard += 1) {
    if (table.state.phase === 'finished') break
    if ('steps' in mode && steps.length >= mode.steps) break
    const before = table.revision
    const events = table.apply(calm(table.state, table.rng()))
    steps.push(message(table, events, before))
  }
  return { matchId: table.state.matchId, first, steps, last: steps[steps.length - 1] ?? first }
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dm = { alignClock: (t: number) => void; setProfiles: (e: unknown) => void; applyState: (m: unknown) => void; audio: Array<{ name: string; at: number }>; screen: { applySpectators: (m: unknown) => void } }
const PHONE = { deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const
const VIEWPORTS: Record<string, { viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile?: boolean; hasTouch?: boolean }> = {
  'phone-320': { viewport: { width: 320, height: 568 }, ...PHONE },
  'phone-390': { viewport: { width: 390, height: 844 }, ...PHONE },
  'phone-landscape': { viewport: { width: 844, height: 390 }, ...PHONE },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  'desktop-wide': { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
}
const viewer = (profileId: string, displayName: string): { profileId: string; displayName: string } => ({ profileId, displayName })
const list = (matchId: string, ...spectators: Array<{ profileId: string; displayName: string }>): unknown => ({ type: 'domino_spectators', matchId, spectators })

async function open(name: string): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[name]!, reducedMotion: 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoDealHarness.html?me=${VIEWER}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate((names) => (window as unknown as { __dm: Dm }).__dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
  return { page, close: () => context.close(), errors }
}
/** Подава мача както го получава участник при отваряне: пълно състояние по заявка, после ходовете (възстановени — без анимации и звуци). */
async function load(page: Page, run: Replay): Promise<void> {
  await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
  await page.waitForSelector('[data-domino-match]')
  for (const step of run.steps) await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), { ...step, cause: 'recovered', resync: true })
  await page.waitForTimeout(200)
}
const send = (page: Page, m: unknown): Promise<void> => page.evaluate((x) => (window as unknown as { __dm: Dm }).__dm.screen.applySpectators(x), m)
const sounds = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.audio.filter((a) => a.name === 'viewer-appears').length)
type Rect = { l: number; t: number; r: number; b: number }
const iconRect = (page: Page): Promise<Rect | null> => page.evaluate(() => {
  const button = document.querySelector<HTMLElement>('[data-dm-viewers-toggle]')
  if (button === null) return null
  const r = button.getBoundingClientRect()
  return r.width > 0 && r.height > 0 ? { l: r.left, t: r.top, r: r.right, b: r.bottom } : null
})
const rows = (page: Page): Promise<string[]> => page.evaluate(() => Array.from(document.querySelectorAll('[data-dm-viewer-row]')).map((row) => (row.textContent ?? '').trim()))
const popoverOpen = (page: Page): Promise<boolean> => page.evaluate(() => document.querySelector('[data-dm-viewers-popover]') !== null)

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino spectator-viewers indicator check\n')

  const run2 = play(2, 3, { steps: 6 })
  const run4 = play(4, 5, { steps: 8 })
  const m2 = run2.matchId

  await check('[1] свързване: domino_spectators → полето на участника; общият звук и иконата съществуват; зрителското поле игнорира списъка', () => {
    const main = readFileSync('src/main.ts', 'utf8').replace(/\r\n/g, '\n')
    assert(/case 'domino_spectators':[\s\S]{0,400}withDominoMatchScreen\(\(screen\) => screen\.applySpectators\(message\)\)/.test(main), 'main.ts праща списъка към полето на участника (опашката пази реда след състоянието)')
    assert(!/withDominoSpectatorScreen\(\(screen\) => screen\.applySpectators/.test(main), 'не към зрителското поле')
    assert(main.includes("spectatorViewerAppears: () => { if (document.visibilityState === 'visible') playGameSound('/audio/game-sounds/spectator-viewer-appears.mp3') }"), 'звукът е общият „зрител гледа“ през общата настройка „Звуци по време на игра“, само при видим таб')
    assert(existsSync('public/audio/game-sounds/spectator-viewer-appears.mp3') && existsSync('public/images/belot/belot-spectator-viewer.webp'), 'файловете на звука и иконата съществуват (същите като в Белот/„Свара“)')
    const screen = readFileSync('src/app/games/domino/board/createDominoMatchScreen.ts', 'utf8').replace(/\r\n/g, '\n')
    assert(/applySpectators\(message: DominoSpectatorsMessage\): void \{\n\s*if \(spectator \|\|/.test(screen), 'режим „зрител“ го пренебрегва')
    assert(screen.includes("const SPECTATOR_VIEWER_ICON_URL = '/images/belot/belot-spectator-viewer.webp'"), 'същата икона като в Белот/„Свара“')
  })

  await check('[2] видимост и звук: празен списък — без икона; ≥ 1 — икона; един звук при 0 → ≥ 1; началният списък е безмълвен; 1 → 2, 2 → 0 без звук; пак 0 → 1 звучи', async () => {
    const { page, close, errors } = await open('desktop')
    await load(page, run2)
    assert((await iconRect(page)) === null, 'без списък — без икона')
    await send(page, list(m2))
    assert((await iconRect(page)) === null && (await sounds(page)) === 0, 'началният празен списък — без икона и без звук')
    await send(page, list(m2, viewer('z1', 'Зед')))
    assert((await iconRect(page)) !== null, 'един зрител — иконата се появява')
    assert((await sounds(page)) === 1, `0 → 1 звучи точно веднъж (${await sounds(page)})`)
    await send(page, list(m2, viewer('z1', 'Зед'), viewer('z2', 'Яна')))
    assert((await sounds(page)) === 1 && (await iconRect(page)) !== null, '1 → 2: без нов звук, иконата стои')
    await send(page, list(m2))
    assert((await iconRect(page)) === null && (await sounds(page)) === 1, '2 → 0: иконата изчезва, без звук')
    await send(page, list(m2, viewer('z3', 'Ива')))
    assert((await sounds(page)) === 2 && (await iconRect(page)) !== null, 'отново 0 → 1: звучи')
    // Повторно пълно състояние по заявка (reconnect/презареждане) + начален списък със зрители: иконата е веднага, но без звук.
    await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), { ...run2.last, cause: 'request', resync: true })
    await send(page, list(m2, viewer('z3', 'Ива')))
    assert((await sounds(page)) === 2 && (await iconRect(page)) !== null, 'начален списък със зрители след пълно състояние: икона без звук')
    assert(errors.length === 0, `няма JS грешки: ${errors.join(' | ')}`)
    await close()
  })

  await check('[2б] начален списък със зрители при ПЪРВО отваряне (презареждане на страницата) — икона без звук; първият жив зрител след празен начален списък — със звук', async () => {
    const { page, close } = await open('desktop')
    await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run2.first)
    await page.waitForSelector('[data-domino-match]')
    await send(page, list(m2, viewer('z1', 'Зед')))
    assert((await iconRect(page)) !== null && (await sounds(page)) === 0, 'отваряне при вече гледан мач: икона, без звук')
    await close()
  })

  const ids = (n: 2 | 4): Replay => (n === 2 ? run2 : run4)
  await check('[3] разположение: 5 размера × 2/4 играчи — иконата е в екрана, под „Меню“, без застъпване; списъкът е в екрана', async () => {
    const problems: string[] = []
    for (const name of Object.keys(VIEWPORTS)) {
      for (const n of [2, 4] as const) {
        const run = ids(n)
        const { page, close } = await open(name)
        await load(page, run)
        await send(page, list(run.matchId))
        await send(page, list(run.matchId, viewer('z1', 'Зед'), viewer('z2', 'Много дълго име на зрител за проверка на ширината')))
        await page.evaluate(() => document.querySelector<HTMLElement>('[data-dm-viewers-toggle]')?.click())
        await page.waitForTimeout(150)
        const result = await page.evaluate(() => {
          const rect = (el: Element): { l: number; t: number; r: number; b: number } => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom } }
          const icon = document.querySelector('[data-dm-viewers-toggle]')
          const pop = document.querySelector('[data-dm-viewers-popover]')
          if (icon === null || pop === null) return { missing: true, icon: null, pop: null, vw: innerWidth, vh: innerHeight, hits: [] as string[] }
          const iconRect = rect(icon)
          const hits: string[] = []
          const obstacles: Array<[string, string]> = [['menu', '[data-dm-menu]'], ['back', '[data-dm-back]'], ['controls', '[data-dm-controls] > *'], ['scoreboard', '[data-dm-scoreboard]'], ['seat', '.dmx-seat'], ['title', '[data-dm-title]'], ['me', '[data-dm-me]'], ['chain', '[data-dm-chain] .dtb'], ['hand', '[data-dm-hand] .dtb']]
          for (const [label, selector] of obstacles) {
            for (const el of Array.from(document.querySelectorAll(selector))) {
              const r = rect(el)
              if (r.r - r.l < 1 || r.b - r.t < 1) continue
              if (iconRect.l < r.r - 0.5 && iconRect.r > r.l + 0.5 && iconRect.t < r.b - 0.5 && iconRect.b > r.t + 0.5) hits.push(label)
            }
          }
          const menu = document.querySelector('[data-dm-menu]')
          return { missing: false, icon: iconRect, pop: rect(pop), vw: innerWidth, vh: innerHeight, hits, menuBottom: menu === null ? null : rect(menu).b }
        })
        const tag = `${name}/${n}`
        if (process.env.DOMINO_INDICATOR_SHOTS) await page.screenshot({ path: `${process.env.DOMINO_INDICATOR_SHOTS}/indicator-${name}-${n}p.png` })
        if (result.missing || result.icon === null || result.pop === null) { problems.push(`${tag}: няма икона/списък`); await close(); continue }
        const { icon, pop, vw, vh } = result
        if (icon.l < 0 || icon.t < 0 || icon.r > vw || icon.b > vh) problems.push(`${tag}: иконата е извън екрана ${JSON.stringify(icon)}`)
        if (pop.l < 0 || pop.t < 0 || pop.r > vw || pop.b > vh) problems.push(`${tag}: списъкът е извън екрана ${JSON.stringify(pop)} при ${vw}x${vh}`)
        if (result.menuBottom !== null && icon.t < result.menuBottom - 0.5) problems.push(`${tag}: иконата не е под „Меню“ (${icon.t} < ${result.menuBottom})`)
        if (result.hits.length > 0) problems.push(`${tag}: иконата се застъпва с ${Array.from(new Set(result.hits)).join(', ')}`)
        if (icon.r - icon.l < 36) problems.push(`${tag}: иконата е твърде малка (${Math.round(icon.r - icon.l)} px)`)
        await close()
      }
    }
    assert(problems.length === 0, problems.join(' ; '))
  })

  await check('[4] списък: „{име} гледа вашата игра.“, екраниране, отваряне/затваряне (икона и натискане навън), обновяване при отворен списък, празен списък го затваря', async () => {
    const { page, close } = await open('desktop')
    await load(page, run2)
    await send(page, list(m2))
    await send(page, list(m2, viewer('z1', 'Зед <b>x</b>')))
    assert(!(await popoverOpen(page)), 'списъкът е затворен, докато не се натисне иконата')
    assert((await page.getAttribute('[data-dm-viewers-toggle]', 'aria-expanded')) === 'false', 'aria-expanded=false')
    await page.click('[data-dm-viewers-toggle]')
    assert(await popoverOpen(page) && (await page.getAttribute('[data-dm-viewers-toggle]', 'aria-expanded')) === 'true', 'натискане на иконата отваря списъка')
    assert(JSON.stringify(await rows(page)) === JSON.stringify(['Зед <b>x</b> гледа вашата игра.']), `ред „{име} гледа вашата игра.“ с екранирано име: ${JSON.stringify(await rows(page))}`)
    assert(await page.evaluate(() => document.querySelector('[data-dm-viewers-popover] b') === null), 'името не е вмъкнато като HTML')
    await send(page, list(m2, viewer('z1', 'Зед <b>x</b>'), viewer('z2', 'Яна')))
    assert(await popoverOpen(page) && (await rows(page)).length === 2 && (await rows(page))[1] === 'Яна гледа вашата игра.', 'отвореният списък се обновява (втори зрител), без да се затвори')
    await page.mouse.click(5, 400)
    assert(!(await popoverOpen(page)), 'натискане навън затваря списъка')
    assert((await iconRect(page)) !== null, 'иконата остава след затварянето')
    await page.click('[data-dm-viewers-toggle]')
    assert(await popoverOpen(page), 'пак се отваря')
    await page.click('[data-dm-viewers-toggle]')
    assert(!(await popoverOpen(page)), 'натискане на иконата затваря')
    await page.click('[data-dm-viewers-toggle]')
    await send(page, list(m2))
    assert((await iconRect(page)) === null && !(await popoverOpen(page)), 'последният зрител си тръгва: иконата и списъкът изчезват')
    await send(page, list(m2, viewer('z4', 'Нов')))
    assert(!(await popoverOpen(page)), 'нов зрител не отваря списъка сам')
    await close()
  })

  await check('[5] без пресъздаване на полето: промяната на списъка не заменя веригата/ръката и не пуска анимации', async () => {
    const { page, close } = await open('desktop')
    await load(page, run2)
    await send(page, list(m2))
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll('[data-dm-chain], [data-dm-chain] .dtb, [data-dm-hand], [data-dm-hand] .dtb, [data-dm-scoreboard]'))) (el as unknown as { __keep: boolean }).__keep = true
    })
    const before = await page.evaluate(() => ({ kept: document.querySelectorAll('[data-dm-chain], [data-dm-chain] .dtb, [data-dm-hand], [data-dm-hand] .dtb, [data-dm-scoreboard]').length, animations: document.getAnimations().length }))
    await send(page, list(m2, viewer('z1', 'Зед')))
    await page.click('[data-dm-viewers-toggle]')
    await send(page, list(m2, viewer('z1', 'Зед'), viewer('z2', 'Яна')))
    await send(page, list(m2))
    const after = await page.evaluate(() => ({ kept: Array.from(document.querySelectorAll('[data-dm-chain], [data-dm-chain] .dtb, [data-dm-hand], [data-dm-hand] .dtb, [data-dm-scoreboard]')).filter((el) => (el as unknown as { __keep?: boolean }).__keep === true).length, total: document.querySelectorAll('[data-dm-chain], [data-dm-chain] .dtb, [data-dm-hand], [data-dm-hand] .dtb, [data-dm-scoreboard]').length, animations: document.getAnimations().length }))
    assert(after.kept === before.kept && after.total === before.kept, `възлите на полето са същите (${after.kept}/${before.kept}, общо ${after.total})`)
    assert(after.animations <= before.animations, `няма нови анимации (${before.animations} → ${after.animations})`)
    await close()
  })

  await check('[6] чужд и приключил мач: списък за друг мач не показва нищо и не звучи; на приключил мач иконата изчезва, нов списък не звучи', async () => {
    const { page, close } = await open('desktop')
    await load(page, run2)
    await send(page, list(m2))
    await send(page, list('other-match', viewer('z1', 'Зед')))
    assert((await iconRect(page)) === null && (await sounds(page)) === 0, 'списък за друг мач — без икона и без звук')
    await send(page, list(m2, viewer('z1', 'Зед')))
    assert((await iconRect(page)) !== null, 'за този мач — иконата е тук')
    await close()
    const done = play(2, 11, { untilFinished: true })
    assert(done.last.view !== undefined && (done.last.view as { phase?: string }).phase === 'finished', 'мачът е приключил в реалния двигател')
    const finished = await open('desktop')
    await finished.page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), done.first)
    await finished.page.waitForSelector('[data-domino-match]')
    await send(finished.page, list(done.matchId))
    await send(finished.page, list(done.matchId, viewer('z1', 'Зед')))
    assert((await iconRect(finished.page)) !== null, 'преди края иконата е налице')
    for (const step of done.steps) await finished.page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), { ...step, cause: 'recovered', resync: true })
    await finished.page.waitForTimeout(300)
    assert((await iconRect(finished.page)) === null, 'приключил мач — иконата е скрита')
    const soundsBefore = await sounds(finished.page)
    await send(finished.page, list(done.matchId))
    await send(finished.page, list(done.matchId, viewer('z2', 'Яна')))
    assert((await iconRect(finished.page)) === null && (await sounds(finished.page)) === soundsBefore, 'нов списък за приключил мач — без икона и без звук')
    await finished.close()
  })

  await check('[7] зрителят (режим „зрител“) никога не показва индикатора и не звучи', async () => {
    const context = await browser!.newContext({ baseURL: base, viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
    await context.addInitScript({ content: 'window.__name = (f) => f' })
    const page = await context.newPage()
    await page.goto('/scripts/fixtures/dominoSpectatorHarness.html')
    await page.waitForFunction(() => (window as unknown as { __ds?: unknown }).__ds !== undefined)
    // Реално публично състояние (round.own === null) отваря зрителското поле; после му се подава списък „кой гледа“ (сървърът не го праща на зрители — това е защитата в клиента).
    const table = new Table(2, 3, { matchId: 'ind-spectator', turnSeconds: 30, targetScore: 400 })
    const update = { type: 'domino_spectator_update', matchId: 'ind-spectator', revision: table.revision, prevRevision: table.revision - 1, resync: true, view: createDominoMatchView(table.state, null), events: [] }
    await page.evaluate((m) => (window as unknown as { __ds: { setNow: (t: number) => void } }).__ds.setNow(1_700_000_000_000 + 60_000 + (m as { revision: number }).revision), update)
    await page.evaluate((m) => (window as unknown as { __ds: { applyUpdate: (m: unknown) => void } }).__ds.applyUpdate(m), update)
    await page.waitForSelector('[data-domino-match]')
    const before = await page.evaluate(() => (window as unknown as { __ds: { sounds: unknown[] } }).__ds.sounds.length)
    const ok = await page.evaluate(() => {
      const ds = (window as unknown as { __ds: { screen: { applySpectators?: (m: unknown) => void } } }).__ds
      ds.screen.applySpectators?.({ type: 'domino_spectators', matchId: 'ind-spectator', spectators: [{ profileId: 'z', displayName: 'Зед' }] })
      ds.screen.applySpectators?.({ type: 'domino_spectators', matchId: 'ind-spectator', spectators: [] })
      ds.screen.applySpectators?.({ type: 'domino_spectators', matchId: 'ind-spectator', spectators: [{ profileId: 'z', displayName: 'Зед' }] })
      return { viewers: document.querySelector('[data-dm-viewers-toggle]') === null, boxHidden: document.querySelector('[data-dm-viewers]')?.hasAttribute('hidden') !== false, sounds: ds.screen !== undefined }
    })
    const after = await page.evaluate(() => (window as unknown as { __ds: { sounds: unknown[] } }).__ds.sounds.length)
    assert(ok.viewers && ok.boxHidden, 'зрителското поле не рисува иконата')
    assert(after === before, `и не звучи (${before} → ${after})`)
    await context.close()
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino spectator indicator (checkDominoSpectatorIndicator): ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

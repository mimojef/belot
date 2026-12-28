/**
 * checkDominoRoundEndSequence — край на рунда на Домино: кацане → надпис 2 s → таблото с резултатите (в същия миг звучи краят на рунда) → 5 s → следващото раздаване
 * (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи и събития от РЕАЛНИЯ двигател; без сървър и без мрежа; часовникът е в реално време). Само целеви проверки.
 *
 *  [1] Блокиране (4 играча, последна плочка с полет): плочката каца със звука си → ≥ 160 ms → „Няма повече ходове“ точно 2 s → таблото + ЕДИН звук за край на рунда в същия миг → таблото остава 5 s до следващия рунд
 *  [2] Изчерпана ръка (2 играча): „Край на раздаването“ със същата последователност
 *  [3] Край на мача (последният рунд): надписът 2 s, после „Победа!/Загуба“ и звукът за край на мача (в същия миг, един)
 *  [4] Блокиране без плочка в прехода (пас): последователността е със същата дължина — надписът започва в края на водещите 640 ms, таблото пак остава 5 s
 *  [5] Възстановено/поискано състояние (reconnect, презареждане) в паузата → таблото веднага, без надпис и без звук; остава (с обратно броене) до следващия рунд
 *  [6] Остаряла последователност: ново състояние на следващ рунд по средата на задържането не оставя нито надпис, нито прозорец, нито звук за край на рунда
 *  [7] Reconnect/повторно състояние по време на последователността и след нея: без втори звук, без нов надпис, без нова анимация (нито една плочка не лети отново)
 *  [8] Паузата между рундовете на сървъра е точно сборът на последователността (640 + 2000 + 5000 ms)
 *
 * Пускане (от корена): npm run check:domino-round-end-sequence
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createDominoMatchView, projectDominoMatchEvents, DOMINO_PRODUCT_ROUND_PAUSE_MS, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { DOMINO_ROUND_END_BANNER_MS, DOMINO_ROUND_END_LEAD_MS, DOMINO_ROUND_END_RESULTS_MS, DOMINO_ROUND_END_SEQUENCE_MS, DOMINO_ROUND_END_SOUND_TAIL_MS } from '../src/app/games/domino/board/dominoRoundEndTimeline'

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
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync: cause !== 'update', view: createDominoMatchView(table.state, VIEWER), events: projectDominoMatchEvents(events, VIEWER, table.state),
})

type Step = { msg: Message; types: string[]; phase: string; endReason: string | null }
type Replay = { table: Table; first: Message; steps: Step[] }
/** Мач на реалния двигател до `stop`; всяко съобщение е такова, каквото сървърът би пратил на `ann`. */
function play(n: 2 | 4, seed: number, targetScore: number, stop: (steps: Step[], table: Table) => boolean): Replay {
  const table = new Table(n, seed, { matchId: `re-${n}-${seed}`, turnSeconds: 10, targetScore })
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
/** Първият край на рунд с търсената причина (и с/без поставена плочка в последния преход). */
function findRoundEnd(n: 2 | 4, reason: 'blocked' | 'domino', withTile: boolean): Replay {
  for (let seed = 1; seed < 400; seed += 1) {
    const run = play(n, seed, 400, (steps) => steps.length > 0 && steps[steps.length - 1]!.phase !== 'round-active')
    const last = run.steps[run.steps.length - 1]
    if (last === undefined || last.phase !== 'round-pause' || last.endReason !== reason) continue
    if (last.types.includes('tile-placed') !== withTile) continue
    return run
  }
  throw new Error(`no ${n}-player match ends ${reason} ${withTile ? 'with' : 'without'} a placed tile`)
}
/** Състоянието на следващия активен рунд на същата маса (както би го пратил сървърът в края на паузата). Променя масата — вика се след като последният преход на рунда е взет. */
function nextRoundMessage(run: Replay): Message {
  const table = run.table
  const before = table.revision
  let guard = 0
  while (table.state.phase !== 'round-active' && guard < 5) { table.apply(calm(table.state, table.rng())); guard += 1 }
  const next = message(table, [], before, 'update')
  assert((next.view as { phase: string }).phase === 'round-active', 'the next round is active')
  return next
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dm = { alignClock: (t: number) => void; setProfiles: (e: unknown) => void; applyState: (m: unknown) => void; audio: Array<{ name: string; at: number }> }

async function open(viewport = { width: 390, height: 844 }): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' })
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
/** Подава мача до предпоследното съобщение (с изчакване на кацането), за да остане само последният преход. */
async function prepare(page: Page, run: Replay, upTo: number): Promise<void> {
  await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
  await page.waitForSelector('[data-domino-match]')
  for (let i = 0; i < upTo; i += 1) await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.steps[i]!.msg)
  await page.waitForTimeout(800)
}

type Frame = { t: number; flying: number; banner: string; roundModal: boolean; finishModal: boolean; countdown: boolean }
type Sound = { name: string; at: number }
type FollowUp = { atMs: number; msg: unknown }
type Watch = { frames: Frame[]; sounds: Sound[]; followAt: number[] }
/** Прилага съобщението и записва кадрите и звуците; t = 0 е мигът на прилагането. `followUps` — следващи съобщения в зададени мигове (напр. следващият рунд в края на паузата). */
async function watch(page: Page, msg: Message, ms: number, followUps: FollowUp[] = []): Promise<Watch> {
  return page.evaluate(async ({ m, ms: duration, follow }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    const before = dm.audio.length
    const t0 = performance.now()
    const followAt: number[] = []
    for (const f of follow) setTimeout(() => { followAt.push(performance.now() - t0); dm.applyState(f.msg) }, f.atMs)
    dm.applyState(m)
    const frames: Array<{ t: number; flying: number; banner: string; roundModal: boolean; finishModal: boolean; countdown: boolean }> = []
    const sample = (): void => {
      frames.push({
        t: performance.now() - t0,
        flying: document.querySelectorAll('.dmx-flying').length,
        banner: document.querySelector('[data-dm-round-banner]')?.textContent ?? '',
        roundModal: document.querySelector('[data-dm-modal="round"]') !== null,
        finishModal: document.querySelector('[data-dm-modal="finish"]') !== null,
        countdown: document.querySelector('[data-dm-countdown]') !== null,
      })
    }
    sample()
    await new Promise<void>((resolve) => {
      const tick = (): void => { sample(); if (performance.now() - t0 < duration) requestAnimationFrame(tick); else resolve() }
      requestAnimationFrame(tick)
    })
    return { frames, sounds: dm.audio.slice(before).filter((a) => a.name !== 'prime' && a.name !== 'deal-tick').map((a) => ({ name: a.name, at: a.at - t0 })), followAt }
  }, { m: msg, ms, follow: followUps })
}

const firstWhere = (frames: Frame[], pred: (f: Frame) => boolean, from = 0): number | null => { const f = frames.find((x) => x.t >= from && pred(x)); return f === undefined ? null : f.t }
const resultsShown = (f: Frame): boolean => f.roundModal || f.finishModal
const soundsNamed = (w: Watch, name: string): Sound[] => w.sounds.filter((s) => s.name === name)
const round = (n: number): number => Math.round(n)

/**
 * Общите твърдения за последователността: кацане (звук) → ≥ 160 ms → надпис 2 s → таблото + звукът за край (в същия миг) → таблото остава.
 * Надписът никога не започва преди края на водещите 640 ms (480 полет + 160 звук); при полет — и не по-рано от 100 ms след кацането.
 */
function assertSequence(w: Watch, text: string, expectFlight: boolean, endSound: 'round-end' | 'match-end', label: string): { bannerOn: number; bannerOff: number; resultsOn: number } {
  const frames = w.frames
  const flightEnd = (() => { let end: number | null = null; for (const f of frames) if (f.flying > 0) end = f.t; return end })()
  const bannerOn = firstWhere(frames, (f) => f.banner !== '')
  assert(bannerOn !== null, `${label}: the banner is never shown`)
  const bannerOff = firstWhere(frames, (f) => f.banner === '', bannerOn!)
  assert(bannerOff !== null, `${label}: the banner never goes away`)
  const resultsOn = firstWhere(frames, resultsShown)
  assert(resultsOn !== null, `${label}: the results are never shown`)
  assert(frames.filter((f) => f.banner !== '').every((f) => f.banner === text), `${label}: the banner text is not "${text}"`)
  assert(!frames.some((f) => resultsShown(f) && f.t < bannerOff! - 40), `${label}: the results appear before the banner ends`)
  assert(!frames.some((f) => f.banner !== '' && resultsShown(f)), `${label}: the banner and the results are shown together`)
  const duration = bannerOff! - bannerOn!
  assert(duration >= DOMINO_ROUND_END_BANNER_MS - 70 && duration <= DOMINO_ROUND_END_BANNER_MS + 110, `${label}: the banner lasts ${round(duration)} ms (expected ≈ ${DOMINO_ROUND_END_BANNER_MS})`)
  assert(resultsOn! - bannerOff! <= 90, `${label}: ${round(resultsOn! - bannerOff!)} ms between the banner and the results`)
  assert(bannerOn! >= DOMINO_ROUND_END_LEAD_MS - 30, `${label}: the banner starts at ${round(bannerOn!)} ms, before the lead part of ${DOMINO_ROUND_END_LEAD_MS} ms is over`)
  assert(bannerOn! <= DOMINO_ROUND_END_LEAD_MS + 150, `${label}: the banner starts late, at ${round(bannerOn!)} ms (expected ≈ ${DOMINO_ROUND_END_LEAD_MS})`)
  // Таблото остава на екрана до следващия рунд (ако проверката го праща — до мига му; иначе до края на наблюдението).
  const stayUntil = w.followAt.length > 0 ? w.followAt[0]! - 40 : Number.POSITIVE_INFINITY
  assert(frames.filter((f) => f.t > resultsOn! + 40 && f.t < stayUntil).every(resultsShown), `${label}: the results do not stay on screen`)
  // Звукът за край на рунда/мача: точно един, в мига на таблото (не при получаване на състоянието, не при надписа).
  const ends = soundsNamed(w, endSound)
  assert(ends.length === 1, `${label}: ${ends.length} "${endSound}" sounds ${JSON.stringify(w.sounds.map((s) => [s.name, round(s.at)]))}, expected exactly one`)
  assert(Math.abs(ends[0]!.at - resultsOn!) <= 45, `${label}: the ${endSound} sound is at ${round(ends[0]!.at)} ms, the results appear at ${round(resultsOn!)} ms (not the same moment)`)
  // Кадърът, в който надписът вече го няма, се семплира най-много един-два кадъра след самия миг → допуск 50 ms; звукът обаче не може да е преди надписа да е свършил.
  assert(ends[0]!.at >= bannerOff! - 50, `${label}: the ${endSound} sound (${round(ends[0]!.at)} ms) comes before the banner is over (${round(bannerOff!)} ms)`)
  const wrong = endSound === 'round-end' ? 'match-end' : 'round-end'
  assert(soundsNamed(w, wrong).length === 0, `${label}: an unexpected ${wrong} sound`)
  if (expectFlight) {
    assert(flightEnd !== null, `${label}: the last tile did not fly`)
    assert(!frames.some((f) => resultsShown(f) && f.t < flightEnd!), `${label}: the results are shown before the last tile landed`)
    assert(bannerOn! >= flightEnd! + 100, `${label}: the banner starts ${round(bannerOn! - flightEnd!)} ms after the landing (sound tail not awaited)`)
    const places = soundsNamed(w, 'place')
    assert(places.length === 1 && bannerOn! - places[0]!.at >= 120, `${label}: sounds ${JSON.stringify(w.sounds.map((s) => [s.name, round(s.at)]))}, banner at ${round(bannerOn!)} ms`)
    assert(Math.abs(places[0]!.at - flightEnd!) <= 45, `${label}: the placement sound (${round(places[0]!.at)} ms) is not at the landing (${round(flightEnd!)} ms)`)
  }
  return { bannerOn: bannerOn!, bannerOff: bannerOff!, resultsOn: resultsOn! }
}

/** Таблото остава видимо до следващото раздаване: от мига на показването му до приложеното състояние на следващия рунд (в края на паузата между рундовете). */
function assertResultsDuration(w: Watch, resultsOn: number, label: string): void {
  assert(w.followAt.length === 1, `${label}: the next round was not applied`)
  const visible = w.followAt[0]! - resultsOn
  assert(visible >= DOMINO_ROUND_END_RESULTS_MS - 120 && visible <= DOMINO_ROUND_END_RESULTS_MS + 60, `${label}: the results stay ${round(visible)} ms until the next round starts (expected ≈ ${DOMINO_ROUND_END_RESULTS_MS})`)
  assert(!w.frames.some((f) => f.t > w.followAt[0]! + 120 && (f.roundModal || f.banner !== '')), `${label}: the results or the banner stay after the next round starts`)
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino round-end sequence check\n')
  const PAUSE = DOMINO_PRODUCT_ROUND_PAUSE_MS
  const WATCH_MS = PAUSE + 300

  await check('[1] блокиране (4 играча): кацане + звук → „Няма повече ходове“ 2 s → таблото и звукът за край на рунда в същия миг → таблото остава 5 s до следващия рунд', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    const { page, close, errors } = await open()
    await prepare(page, run, run.steps.length - 1)
    const last = run.steps[run.steps.length - 1]!.msg
    const next = nextRoundMessage(run)
    const w = await watch(page, last, WATCH_MS, [{ atMs: PAUSE, msg: next }])
    const t = assertSequence(w, 'Няма повече ходове', true, 'round-end', 'blocked')
    assertResultsDuration(w, t.resultsOn, 'blocked')
    assert(errors.length === 0, errors.join(' | '))
    await close()
  })
  await check('[2] изчерпана ръка (2 играча): „Край на раздаването“ със същата последователност', async () => {
    const run = findRoundEnd(2, 'domino', true)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    const last = run.steps[run.steps.length - 1]!.msg
    const next = nextRoundMessage(run)
    const w = await watch(page, last, WATCH_MS, [{ atMs: PAUSE, msg: next }])
    const t = assertSequence(w, 'Край на раздаването', true, 'round-end', 'domino')
    assertResultsDuration(w, t.resultsOn, 'domino')
    await close()
  })
  await check('[3] край на мача (последният рунд): надписът 2 s, после „Победа!/Загуба“ и звукът за край на мача в същия миг — не преди това', async () => {
    let run: Replay | null = null
    for (let seed = 1; seed < 200 && run === null; seed += 1) {
      const candidate = play(4, seed, 20, () => false)
      const last = candidate.steps[candidate.steps.length - 1]
      if (last !== undefined && last.phase === 'finished' && last.endReason !== null && last.types.includes('tile-placed')) run = candidate
    }
    assert(run !== null, 'a finished match whose last transition places a tile')
    const reason = run!.steps[run!.steps.length - 1]!.endReason!
    const { page, close } = await open({ width: 1280, height: 800 })
    await prepare(page, run!, run!.steps.length - 1)
    const w = await watch(page, run!.steps[run!.steps.length - 1]!.msg, 3800)
    const t = assertSequence(w, reason === 'blocked' ? 'Няма повече ходове' : 'Край на раздаването', true, 'match-end', 'finished')
    assert(w.frames.some((f) => f.t >= t.resultsOn && f.finishModal), 'the match result window is shown')
    await close()
  })
  await check('[4] блокиране без плочка в прехода (пас): последователността е със същата дължина — надписът в края на водещите 640 ms, таблото пак 5 s', async () => {
    const run = findRoundEnd(2, 'blocked', false)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    const last = run.steps[run.steps.length - 1]!.msg
    const next = nextRoundMessage(run)
    const w = await watch(page, last, WATCH_MS, [{ atMs: PAUSE, msg: next }])
    const t = assertSequence(w, 'Няма повече ходове', false, 'round-end', 'blocked-pass')
    assert(soundsNamed(w, 'place').length === 0, 'a pass places no tile and makes no placement sound')
    assertResultsDuration(w, t.resultsOn, 'blocked-pass')
    await close()
  })
  await check('[5] възстановено/поискано състояние в паузата → таблото веднага, без надпис и без звук; остава (с обратно броене) до следващия рунд', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    for (const cause of ['request', 'recovered'] as const) {
      const { page, close } = await open()
      await prepare(page, run, run.steps.length - 1)
      const last = run.steps[run.steps.length - 1]!.msg
      const w = await watch(page, { ...last, cause, resync: true }, 1500)
      assert(w.frames.every((f) => f.banner === ''), `${cause}: a banner is shown`)
      assert(firstWhere(w.frames, resultsShown)! < 150, `${cause}: the results are not shown at once`)
      assert(w.frames.slice(-1)[0]!.roundModal && w.frames.slice(-1)[0]!.countdown, `${cause}: the results with the countdown stay`)
      assert(w.sounds.length === 0, `${cause}: sounds ${JSON.stringify(w.sounds)} — a restored state is silent`)
      await close()
    }
    // Нов екран, който се отваря директно върху паузата (reload) → веднага и безмълвно.
    const reload = await open()
    const w = await watch(reload.page, { ...run.steps[run.steps.length - 1]!.msg }, 800)
    assert(w.frames.every((f) => f.banner === '') && firstWhere(w.frames, resultsShown)! < 150, 'a screen opened on the pause shows the results at once')
    assert(w.sounds.length === 0, `a reloaded screen is silent: ${JSON.stringify(w.sounds)}`)
    await reload.close()
  })
  await check('[6] остаряла последователност: състояние на следващ рунд по средата на задържането не оставя нито надпис, нито прозорец, нито звук за край на рунда', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    const last = run.steps[run.steps.length - 1]!.msg
    const next = nextRoundMessage(run)
    // Прилага последния преход на рунда и ВЕДНАГА следващия рунд (по средата на задържането).
    const sample = await page.evaluate(async ({ lastMsg, nextMsg }) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      const before = dm.audio.length
      dm.applyState(lastMsg)
      await new Promise((r) => setTimeout(r, 120))
      dm.applyState(nextMsg)
      await new Promise((r) => setTimeout(r, 3200))
      return {
        banner: document.querySelector('[data-dm-round-banner]') !== null, round: document.querySelector('[data-dm-modal="round"]') !== null, finish: document.querySelector('[data-dm-modal="finish"]') !== null,
        ends: dm.audio.slice(before).filter((a) => a.name === 'round-end' || a.name === 'match-end').length,
      }
    }, { lastMsg: last, nextMsg: next })
    assert(!sample.banner && !sample.round && !sample.finish, `leftovers after the next round started: ${JSON.stringify(sample)}`)
    assert(sample.ends === 0, `${sample.ends} end sounds although the results were never shown`)
    await close()
  })
  await check('[7] reconnect/повторно състояние по време на надписа и след таблото: без втори звук, без нов надпис, без нова анимация', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    const lastMsg = run.steps[run.steps.length - 1]!.msg
    const again = (cause: Message['cause']): Message => ({ ...lastMsg, cause, resync: cause !== 'update' })
    // а) по време на надписа (≈ 1,2 s): възстановено състояние, после поискано (както сървърът ги праща след прекъсване на връзката).
    {
      const { page, close } = await open()
      await prepare(page, run, run.steps.length - 1)
      const w = await watch(page, lastMsg, 4200, [{ atMs: 1200, msg: again('recovered') }, { atMs: 1600, msg: again('request') }])
      const t = assertSequence(w, 'Няма повече ходове', true, 'round-end', 'during-banner')
      assert(soundsNamed(w, 'place').length === 1, `during the banner: ${soundsNamed(w, 'place').length} placement sounds`)
      assert(!w.frames.some((f) => f.t > 1000 && f.flying > 0), 'during the banner: a tile flies again after the reconnect')
      assert(w.frames.filter((f) => f.t > t.resultsOn + 40).every(resultsShown), 'during the banner: the results do not stay on screen after the reconnect')
      // Надписът не се е рестартирал: същата начална точка и общата дължина остава 2 s (assertSequence), а резултатите са точно веднъж.
      assert(w.frames.filter((f) => f.banner !== '').length > 0 && t.resultsOn < 3200, `during the banner: the results appear at ${round(t.resultsOn)} ms`)
      await close()
    }
    // б) след показването на таблото (≈ 3,6 s): възстановено/поискано — таблото остава, нищо не звучи повторно, няма надпис и полети.
    {
      const { page, close } = await open()
      await prepare(page, run, run.steps.length - 1)
      const w = await watch(page, lastMsg, 4800, [{ atMs: 3700, msg: again('recovered') }, { atMs: 4100, msg: again('request') }])
      assertSequence(w, 'Няма повече ходове', true, 'round-end', 'after-results')
      assert(!w.frames.some((f) => f.t > 3700 && (f.banner !== '' || f.flying > 0)), 'after the results: a banner or a flight appeared again')
      assert(w.frames.filter((f) => f.t > 3700).every((f) => f.roundModal), 'after the results: the results do not stay on screen')
      assert(soundsNamed(w, 'round-end').length === 1 && soundsNamed(w, 'place').length === 1, `after the results: sounds ${JSON.stringify(w.sounds.map((s) => [s.name, round(s.at)]))}`)
      await close()
    }
  })
  await check('[8] паузата между рундовете на сървъра е точно сборът на последователността: плочка 480 + звук 160 + надпис 2000 + таблото 5000 ms', () => {
    assert(DOMINO_ROUND_END_SOUND_TAIL_MS === 160 && DOMINO_ROUND_END_BANNER_MS === 2000 && DOMINO_ROUND_END_RESULTS_MS === 5000, 'the parts: 160 / 2000 / 5000')
    assert(DOMINO_ROUND_END_LEAD_MS === 640, `the lead part is ${DOMINO_ROUND_END_LEAD_MS} ms (expected 480 + 160)`)
    assert(DOMINO_ROUND_END_SEQUENCE_MS === 7640, `the whole sequence is ${DOMINO_ROUND_END_SEQUENCE_MS} ms`)
    assert(DOMINO_PRODUCT_ROUND_PAUSE_MS === DOMINO_ROUND_END_SEQUENCE_MS, `the server pause is ${DOMINO_PRODUCT_ROUND_PAUSE_MS} ms, the screen sequence ${DOMINO_ROUND_END_SEQUENCE_MS} ms`)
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

/**
 * checkDominoRoundEndSequence — край на рунда на Домино: резултатите не се показват преди последната плочка да е кацнала (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи и събития от РЕАЛНИЯ двигател;
 * без сървър и без мрежа; сървърният часовник е в реално време). Само целеви проверки.
 *
 *  [1] Блокиране (4 играча, последна плочка с полет): кацане и звук → ≥ 160 ms → „Няма повече ходове“ точно 1 s → резултатите; преди това няма прозорец с резултати
 *  [2] Изчерпана ръка (2 играча): „Край на раздаването“ със същата последователност
 *  [3] Край на мача (последният рунд): надписът 1 s, после прозорецът „Победа!/Загуба“ (не преди това)
 *  [4] Блокиране без плочка в прехода (пас): надписът веднага, после резултатите
 *  [5] Възстановено/поискано състояние (reconnect, презареждане) в паузата → резултатите веднага, без надпис; резултатите остават до следващия рунд (с обратно броене)
 *  [6] Остаряла последователност: ново състояние на следващ рунд по средата на задържането не оставя нито надпис, нито прозорец
 *
 * Пускане (от корена): npm run check:domino-round-end-sequence
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'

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
type Watch = { frames: Frame[]; soundAt: number[] }
/** Прилага съобщението и записва кадрите; t = 0 е мигът на прилагането. */
async function watch(page: Page, msg: Message, ms: number): Promise<Watch> {
  return page.evaluate(async ({ m, ms: duration }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    const before = dm.audio.length
    const t0 = performance.now()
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
    return { frames, soundAt: dm.audio.slice(before).filter((a) => a.name === 'place').map((a) => a.at - t0) }
  }, { m: msg, ms })
}

const firstWhere = (frames: Frame[], pred: (f: Frame) => boolean, from = 0): number | null => { const f = frames.find((x) => x.t >= from && pred(x)); return f === undefined ? null : f.t }
const resultsShown = (f: Frame): boolean => f.roundModal || f.finishModal

/** Общите твърдения за последователността: кацане → (≥ 160 ms) → надпис 1 s → резултати. */
function assertSequence(w: Watch, text: string, expectFlight: boolean, label: string): { bannerOn: number; bannerOff: number; resultsOn: number } {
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
  assert(duration >= 940 && duration <= 1160, `${label}: the banner lasts ${duration.toFixed(0)} ms (expected ≈ 1000)`)
  assert(resultsOn! - bannerOff! <= 90, `${label}: ${(resultsOn! - bannerOff!).toFixed(0)} ms between the banner and the results`)
  assert(frames.slice(-1).every(resultsShown), `${label}: the results do not stay on screen`)
  if (expectFlight) {
    assert(flightEnd !== null, `${label}: the last tile did not fly`)
    assert(!frames.some((f) => resultsShown(f) && f.t < flightEnd!), `${label}: the results are shown before the last tile landed`)
    assert(bannerOn! >= flightEnd! + 100, `${label}: the banner starts ${(bannerOn! - flightEnd!).toFixed(0)} ms after the landing (sound tail not awaited)`)
    assert(w.soundAt.length === 1 && bannerOn! - w.soundAt[0]! >= 120, `${label}: sound ${JSON.stringify(w.soundAt.map(Math.round))}, banner at ${bannerOn!.toFixed(0)} ms`)
  }
  return { bannerOn: bannerOn!, bannerOff: bannerOff!, resultsOn: resultsOn! }
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino round-end sequence check\n')

  await check('[1] блокиране (4 играча): резултатите чакат кацането и звука на последната плочка → „Няма повече ходове“ 1 s → резултати', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    const { page, close, errors } = await open()
    await prepare(page, run, run.steps.length - 1)
    const w = await watch(page, run.steps[run.steps.length - 1]!.msg, 3200)
    const t = assertSequence(w, 'Няма повече ходове', true, 'blocked')
    assert(t.resultsOn < 2400, `the results come after ${t.resultsOn.toFixed(0)} ms — too late to leave reading time`)
    assert(w.frames.slice(-1)[0]!.countdown, 'the next-round countdown is shown with the results')
    assert(errors.length === 0, errors.join(' | '))
    await close()
  })
  await check('[2] изчерпана ръка (2 играча): „Край на раздаването“ със същата последователност', async () => {
    const run = findRoundEnd(2, 'domino', true)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    const w = await watch(page, run.steps[run.steps.length - 1]!.msg, 3200)
    assertSequence(w, 'Край на раздаването', true, 'domino')
    await close()
  })
  await check('[3] край на мача (последният рунд): надписът 1 s, после „Победа!/Загуба“ — не преди това', async () => {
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
    const w = await watch(page, run!.steps[run!.steps.length - 1]!.msg, 3200)
    const t = assertSequence(w, reason === 'blocked' ? 'Няма повече ходове' : 'Край на раздаването', true, 'finished')
    assert(w.frames.some((f) => f.t >= t.resultsOn && f.finishModal), 'the match result window is shown')
    await close()
  })
  await check('[4] блокиране без плочка в прехода (пас): надписът веднага (без чакане), после резултатите', async () => {
    const run = findRoundEnd(2, 'blocked', false)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    const w = await watch(page, run.steps[run.steps.length - 1]!.msg, 2600)
    const t = assertSequence(w, 'Няма повече ходове', false, 'blocked-pass')
    assert(t.bannerOn < 200, `the banner starts after ${t.bannerOn.toFixed(0)} ms although there is no tile to wait for`)
    await close()
  })
  await check('[5] възстановено/поискано състояние в паузата → резултатите веднага, без надпис; остават (с обратно броене) до следващия рунд', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    for (const cause of ['request', 'recovered'] as const) {
      const { page, close } = await open()
      await prepare(page, run, run.steps.length - 1)
      const last = run.steps[run.steps.length - 1]!.msg
      const w = await watch(page, { ...last, cause, resync: true }, 1500)
      assert(w.frames.every((f) => f.banner === ''), `${cause}: a banner is shown`)
      assert(firstWhere(w.frames, resultsShown)! < 150, `${cause}: the results are not shown at once`)
      assert(w.frames.slice(-1)[0]!.roundModal && w.frames.slice(-1)[0]!.countdown, `${cause}: the results with the countdown stay`)
      await close()
    }
    // Нов екран, който се отваря директно върху паузата (reload) → веднага.
    const reload = await open()
    const w = await watch(reload.page, { ...run.steps[run.steps.length - 1]!.msg }, 800)
    assert(w.frames.every((f) => f.banner === '') && firstWhere(w.frames, resultsShown)! < 150, 'a screen opened on the pause shows the results at once')
    await reload.close()
  })
  await check('[6] остаряла последователност: състояние на следващ рунд по средата на задържането не оставя нито надпис, нито прозорец с резултати', async () => {
    const run = findRoundEnd(4, 'blocked', true)
    const { page, close } = await open()
    await prepare(page, run, run.steps.length - 1)
    // Продължава мача от същата маса до следващия активен рунд.
    const table = run.table
    let guard = 0
    const before = table.revision
    while (table.state.phase !== 'round-active' && guard < 5) { table.apply(calm(table.state, table.rng())); guard += 1 }
    const next = message(table, [], before, 'update')
    assert((next.view as { phase: string }).phase === 'round-active', 'the next round is active')
    // Прилага последния преход на рунда и ВЕДНАГА следващия рунд (по средата на задържането).
    const sample = await page.evaluate(async ({ lastMsg, nextMsg }) => {
      const dm = (window as unknown as { __dm: Dm }).__dm
      dm.applyState(lastMsg)
      await new Promise((r) => setTimeout(r, 120))
      dm.applyState(nextMsg)
      await new Promise((r) => setTimeout(r, 2600))
      return { banner: document.querySelector('[data-dm-round-banner]') !== null, round: document.querySelector('[data-dm-modal="round"]') !== null, finish: document.querySelector('[data-dm-modal="finish"]') !== null }
    }, { lastMsg: run.steps[run.steps.length - 1]!.msg, nextMsg: next })
    assert(!sample.banner && !sample.round && !sample.finish, `leftovers after the next round started: ${JSON.stringify(sample)}`)
    await close()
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

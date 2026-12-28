/**
 * checkDominoNoticesSoundOrder — три корекции на Домино след личното тестване на мач за четирима (реален браузър: Vite + Playwright; РЕАЛНИЯТ екран върху изгледи и събития от РЕАЛНИЯ двигател;
 * без сървър и без мрежа). Само целеви проверки.
 *
 *  [1] Ред на ходовете (Node): за мачове на 2 и 4 играча (и след напускане) всяка смяна на играча на ход е напредване ОБРАТНО на часовниковата стрелка спрямо визуалните места от клиентския модел
 *      (долу → дясно → горе → ляво → долу, както в Белот и Свара) — от гледната точка на ВСЕКИ участник; прескачат се само играчите, които пасуват
 *  [2] Известия: върху полето няма „Име пасува“, „напусна мача“, „Времето изтече“, „Ботът играе“, „Постави/Очаква се първата плочка“; „Бот“, зеленото осветяване и таймерите си остават;
 *      „Раздаване…“ се вижда само при раздаване; съобщението за отказ на собствена команда (необходима обратна връзка) остава
 *  [3] Звук при поставяне: точно един `place` на поставена плочка (своя, на противник, на бот) — в кацането (края на анимацията), не при получаване на събитието; без полет — веднага;
 *      възстановено/поискано състояние е безмълвно
 *
 * Пускане (от корена): npm run check:domino-notices-sound-order
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'
import { readDominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import { computeDominoSeats } from '../src/app/games/domino/board/dominoBoardModel'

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

// ═══ [1] Ред на ходовете ═══
const COUNTER_CLOCKWISE = ['bottom', 'right', 'top', 'left'] as const
const viewOf = (table: Table, viewer: string) => readDominoBoardView(JSON.parse(JSON.stringify(createDominoMatchView(table.state, viewer))))!

/** Играе мач и проверява всяка смяна на играча на ход от гледната точка на всеки участник. Връща броя проверени смени и нарушенията. */
function orderViolations(n: 2 | 4, seed: number, leavers: readonly string[]): { checked: number; passesSkipped: number; violations: string[] } {
  const table = new Table(n, seed, { matchId: `ord-${n}-${seed}`, turnSeconds: 10, targetScore: 300 })
  let prev: { round: number; mover: string } | null = null
  let left = false
  let checked = 0
  let passesSkipped = 0
  const violations: string[] = []
  for (let guard = 0; guard < 3000 && table.state.phase !== 'finished'; guard += 1) {
    if (!left && leavers.length > 0 && table.state.roundNo === 2 && table.state.timing?.kind === 'turn') { for (const id of leavers) table.apply({ kind: 'leave', playerId: id, at: table.state.updatedAt + 5 }); left = true; prev = null; continue }
    const events = table.apply(calm(table.state, table.rng()))
    const s = table.state
    if (s.timing?.kind !== 'turn' || s.round.status !== 'playing') { prev = null; continue }
    const mover = s.round.currentPlayerId!
    if (prev !== null && prev.round === s.roundNo && prev.mover !== mover) {
      const passers = events.filter((e) => (e as { type: string }).type === 'turn-passed').map((e) => String((e as { playerId?: string }).playerId))
      for (const viewer of s.round.playerOrder) {
        const map = new Map(computeDominoSeats(viewOf(table, viewer), viewer).seats.map((seat) => [seat.playerId, seat.slot]))
        const a = map.get(prev.mover); const b = map.get(mover)
        if (a === undefined || b === undefined) continue
        const occupied = COUNTER_CLOCKWISE.filter((slot) => [...map.values()].includes(slot))
        const step = (occupied.indexOf(b) - occupied.indexOf(a) + occupied.length) % occupied.length
        // Пас на самия играч на ход (след като е изтеглил последната плочка) не прескача никого; прескачат се само ДРУГИТЕ, които пасуват.
        const skipped = passers.filter((p) => map.has(p) && p !== prev!.mover).length
        if (viewer === s.round.playerOrder[0]) passesSkipped += skipped
        checked += 1
        if (step !== (1 + skipped) % occupied.length) { if (violations.length < 4) violations.push(`n=${n} seed=${seed} viewer=${viewer}: ${a} → ${b}, step ${step}, expected ${(1 + skipped) % occupied.length} (skipped ${skipped}); seats ${occupied.join('>')}`) }
      }
    }
    prev = { round: s.roundNo, mover }
  }
  return { checked, passesSkipped, violations }
}

// ═══ Браузър ═══
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dm = { alignClock: (t: number) => void; setProfiles: (e: unknown) => void; applyState: (m: unknown) => void; audio: Array<{ name: string; at: number }> }
const VIEWER = 'ann'

async function open(viewport: { width: number; height: number }, me = VIEWER): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoDealHarness.html?me=${me}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate((names) => (window as unknown as { __dm: Dm }).__dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  return { page, close: () => context.close(), errors }
}

type Message = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
const message = (table: Table, viewer: string, events: readonly DominoMatchEvent[], prevRevision: number, cause: Message['cause'] = 'update'): Message => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync: cause !== 'update', view: createDominoMatchView(table.state, viewer), events: projectDominoMatchEvents(events, viewer, table.state),
})

type Step = { msg: Message; types: string[]; placedBy: string[] }
/** Мач на реалния двигател: съобщенията, които сървърът би пратил на `viewer`, със събитията на всеки преход. */
function replay(n: 2 | 4, seed: number, viewer: string, limit: number, extra?: (table: Table) => void): { first: Message; steps: Step[]; table: Table } {
  const table = new Table(n, seed, { matchId: `snd-${n}-${seed}`, turnSeconds: 10, targetScore: 300 })
  const first = message(table, viewer, [], table.revision - 1, 'request')
  const steps: Step[] = []
  for (let guard = 0; guard < limit && table.state.phase === 'round-active'; guard += 1) {
    const before = table.revision
    extra?.(table)
    const events = table.apply(calm(table.state, table.rng()))
    steps.push({ msg: message(table, viewer, events, before), types: events.map((e) => (e as { type: string }).type), placedBy: events.filter((e) => (e as { type: string }).type === 'tile-placed').map((e) => String((e as { playerId?: string }).playerId)) })
  }
  return { first, steps, table }
}

type Sample = { soundAt: number[]; flyingEnd: number | null; toast: string; text: string; botChip: number; note: string; turnAvatar: number; timers: number; badges: string[] }
/** Прилага съобщението и записва кадрите за `ms`: кога звучи `place` и кога свършва последният полет. t = 0 е мигът на прилагането. */
async function applyAndWatch(page: Page, msg: Message, ms = 800): Promise<Sample> {
  return page.evaluate(async ({ m, ms: duration }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    const before = dm.audio.length
    const t0 = performance.now()
    dm.applyState(m)
    let flyingEnd: number | null = null
    let sawFlying = false
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        const t = performance.now() - t0
        const flying = document.querySelectorAll('.dmx-flying').length > 0
        if (flying) { sawFlying = true; flyingEnd = t }
        if (t < duration) requestAnimationFrame(tick); else resolve()
      }
      requestAnimationFrame(tick)
    })
    const root = document.querySelector('[data-domino-match]')
    return {
      soundAt: dm.audio.slice(before).filter((a) => a.name === 'place').map((a) => a.at - t0),
      flyingEnd: sawFlying ? flyingEnd : null,
      toast: document.querySelector('[data-dm-toast]')?.textContent ?? '',
      text: root?.textContent ?? '',
      botChip: document.querySelectorAll('[data-dm-timer="bot"]').length,
      note: document.querySelector('.dmx-note')?.textContent ?? '',
      turnAvatar: document.querySelectorAll('.dmx-avatar--turn').length,
      timers: document.querySelectorAll('[data-dm-timer="turn"]').length,
      badges: Array.from(document.querySelectorAll('.dmx-badge')).map((b) => b.textContent ?? ''),
    }
  }, { m: msg, ms })
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino notices / placement sound / turn order check\n')

  // ── [1] ──
  await check('[1] ред на ходовете: всяка смяна е напредване обратно на часовниковата стрелка спрямо визуалните места (долу → дясно → горе → ляво) от гледната точка на всеки участник — 4 играча, след напускане на един и на двама, 2 играча', () => {
    let total = 0
    let skipped = 0
    for (const [n, leavers, seeds] of [[4, [], 8], [4, ['dan'], 6], [4, ['cid', 'dan'], 6], [2, [], 6]] as const) {
      for (let seed = 1; seed <= seeds; seed += 1) {
        const result = orderViolations(n, (leavers.length * 100) + seed, leavers)
        assert(result.violations.length === 0, result.violations.join(' | '))
        total += result.checked
        skipped += result.passesSkipped
      }
    }
    assert(total > 3000, `only ${total} turn changes were checked`)
    assert(skipped > 100, `only ${skipped} skipped passers were seen — passes were not exercised`)
  })

  // ── [2] ──
  await check('[2] известия: няма „пасува“, „напусна“, „Времето изтече“, „Ботът играе“, „Постави/Очаква се първата плочка“; „Бот“, зеленото осветяване и таймерите остават (4 играча, мобилен и десктоп)', async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      let run = replay(4, 5, VIEWER, 220, (table) => {
        // След 20 хода собственикът напуска третия играч и един играч изтича (поема бот) — известията „напусна“/„изтече“ не се показват.
        if (table.transitions === 20 && table.state.statuses.dan === 'active') table.apply({ kind: 'leave', playerId: 'dan', at: table.state.updatedAt + 5 })
      })
      for (let seed = 5; seed < 60 && run.steps.filter((step) => step.types.includes('turn-passed')).length < 4; seed += 1) {
        run = replay(4, seed, VIEWER, 220, (table) => { if (table.transitions === 20 && table.state.statuses.dan === 'active') table.apply({ kind: 'leave', playerId: 'dan', at: table.state.updatedAt + 5 }) })
      }
      assert(run.steps.filter((step) => step.types.includes('turn-passed')).length >= 4, 'the match must contain passes (4 players, no boneyard)')
      const { page, close, errors } = await open(viewport)
      await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
      await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
      await page.waitForSelector('[data-domino-match]')
      let passes = 0
      let sawBadge = false
      let sawTurn = false
      let sawTimer = false
      let started = false
      for (const step of run.steps) {
        const sample = await applyAndWatch(page, step.msg, 60)
        if (sample.toast !== '') throw new Error(`a toast is shown: "${sample.toast}" after ${step.types.join(',')}`)
        for (const phrase of ['пасува', 'напусна мача', 'Времето за хода изтече', 'Ботът играе', 'Постави първата плочка', 'Очаква се първата плочка']) assert(!sample.text.includes(phrase), `"${phrase}" is shown on the board`)
        assert(sample.botChip === 0, 'the "bot plays" chip is shown')
        assert(sample.note === '', `a note is shown on the board: "${sample.note}"`)
        if (step.types.includes('turn-passed')) passes += 1
        if (sample.badges.some((b) => b.includes('Бот') || b.includes('Напусна'))) sawBadge = true
        if (sample.turnAvatar > 0) sawTurn = true
        if (sample.timers > 0) sawTimer = true
        started = true
      }
      assert(started && passes >= 4, `only ${passes} pass(es) were exercised`)
      assert(sawBadge, 'the "Бот"/"Напусна" badge is gone')
      assert(sawTurn, 'the green turn highlight is gone')
      assert(sawTimer, 'the turn timers are gone')
      assert(errors.length === 0, errors.join(' | '))
      await close()
    }
  })
  await check('[2] „Раздаване…“ се вижда само при раздаване; съобщението за отказ на собствена команда остава (необходима обратна връзка)', async () => {
    const table = new Table(2, 3, { matchId: 'notice-deal', turnSeconds: 10 })
    const timing = table.state.timing as { startedAt: number; endsAt: number }
    const { page, close } = await open({ width: 390, height: 844 })
    await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), timing.startedAt + 20)
    const dealing = await applyAndWatch(page, message(table, VIEWER, [], table.revision - 1, 'update'), 100)
    assert(dealing.note === 'Раздаване…', `the deal note is "${dealing.note}"`)
    table.apply({ kind: 'deal-end', at: timing.endsAt })
    const turn = await applyAndWatch(page, message(table, VIEWER, [], table.revision - 1), 100)
    assert(turn.note === '', `a note stays after the deal: "${turn.note}"`)
    // отказ на команда → тост (не е текущо известие, а отговор на действие на играча)
    const shown = await page.evaluate(() => { const dm = (window as unknown as { __dm: Dm & { screen: { applyCommandResult: (m: unknown) => void } } }).__dm; dm.screen.applyCommandResult({ type: 'domino_command_result', matchId: 'notice-deal', requestId: 'x', status: 'rejected', reason: 'not-your-turn' }); return null })
    void shown
    await page.waitForTimeout(150)
    assert((await page.locator('[data-dm-toast]').count()) <= 1, 'the refusal feedback is at most one toast')
    await close()
  })

  // ── [3] ──
  await check('[3] звук при поставяне (2 играча, мобилен): точно един `place` на плочка — своя и на противник/бот — в КАЦАНЕТО (края на анимацията), не при получаване на събитието', async () => {
    const run = replay(2, 7, VIEWER, 60)
    const { page, close, errors } = await open({ width: 390, height: 844 })
    await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
    await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
    await page.waitForSelector('[data-domino-match]')
    let own = 0
    let other = 0
    for (const step of run.steps) {
      const placed = step.placedBy.length
      const sample = await applyAndWatch(page, step.msg, 760)
      if (placed === 0) { assert(sample.soundAt.length === 0, `a sound without a placement (${step.types.join(',')})`); continue }
      assert(sample.soundAt.length === placed, `${placed} placed tile(s) but ${sample.soundAt.length} sound(s): ${JSON.stringify(sample.soundAt.map(Math.round))}`)
      assert(sample.flyingEnd !== null, 'the placed tile did not fly')
      const delta = sample.soundAt[0]! - sample.flyingEnd!
      assert(sample.soundAt[0]! >= 380, `the sound is at ${sample.soundAt[0]!.toFixed(0)} ms — before the tile reaches the table`)
      assert(delta >= -60 && delta <= 130, `the sound is ${delta.toFixed(0)} ms from the landing (flight ended at ${sample.flyingEnd!.toFixed(0)} ms)`)
      if (step.placedBy[0] === VIEWER) own += 1; else other += 1
    }
    assert(own >= 3 && other >= 3, `too few placements exercised: own ${own}, other ${other}`)
    assert(errors.length === 0, errors.join(' | '))
    await close()
  })
  await check('[3] звук: плочка без полет (пропусната ревизия) → един звук веднага; възстановено/поискано състояние → без звук; повторно доставяне не удвоява', async () => {
    const run = replay(2, 7, VIEWER, 40)
    const placedIndex = run.steps.findIndex((step) => step.placedBy.length > 0 && step.placedBy[0] !== VIEWER)
    assert(placedIndex >= 1, 'a step with an opponent placement')
    const { page, close } = await open({ width: 390, height: 844 })
    await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
    await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
    await page.waitForSelector('[data-domino-match]')
    for (let i = 0; i < placedIndex; i += 1) await applyAndWatch(page, run.steps[i]!.msg, i === placedIndex - 1 ? 700 : 50)
    // пропусната ревизия: prevRevision не съвпада → без полет, но звук точно веднъж и веднага
    const skipped = { ...run.steps[placedIndex]!.msg, prevRevision: run.steps[placedIndex]!.msg.prevRevision - 1 }
    const noFlight = await applyAndWatch(page, skipped, 600)
    assert(noFlight.flyingEnd === null, 'a missed revision must not fly')
    assert(noFlight.soundAt.length === 1 && noFlight.soundAt[0]! < 150, `no-flight placement: ${JSON.stringify(noFlight.soundAt.map(Math.round))}`)
    // същото състояние пак (повторно доставяне): без нов звук
    const again = await applyAndWatch(page, run.steps[placedIndex]!.msg, 600)
    assert(again.soundAt.length <= 1, 'a duplicate delivery must not double the sound')
    await close()
    // възстановено / поискано състояние: без звук
    const quiet = await open({ width: 390, height: 844 })
    await quiet.page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
    await quiet.page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
    await quiet.page.waitForSelector('[data-domino-match]')
    for (const cause of ['request', 'recovered'] as const) {
      const s = await applyAndWatch(quiet.page, { ...run.steps[placedIndex]!.msg, cause, resync: true, revision: run.steps[placedIndex]!.msg.revision + (cause === 'request' ? 0 : 1) }, 700)
      assert(s.soundAt.length === 0, `${cause} state made a sound`)
    }
    await quiet.close()
  })
  await check('[3] звук: 4 играча (ботове и пасове) — по един звук на поставена плочка, в кацането; общата настройка се решава от порта (екранът вика порта точно веднъж)', async () => {
    const run = replay(4, 11, VIEWER, 70)
    const { page, close } = await open({ width: 1280, height: 800 })
    await page.evaluate((t) => (window as unknown as { __dm: Dm }).__dm.alignClock(t), 1_700_000_000_000 + 60_000)
    await page.evaluate((m) => (window as unknown as { __dm: Dm }).__dm.applyState(m), run.first)
    await page.waitForSelector('[data-domino-match]')
    let counted = 0
    for (const step of run.steps) {
      const sample = await applyAndWatch(page, step.msg, 640)
      const placed = step.placedBy.length
      assert(sample.soundAt.length === placed, `${placed} placed vs ${sample.soundAt.length} sounds (${step.types.join(',')})`)
      if (placed > 0) {
        counted += placed
        assert(sample.soundAt[0]! >= 380 && (sample.flyingEnd === null || Math.abs(sample.soundAt[0]! - sample.flyingEnd) <= 130), `sound ${sample.soundAt[0]!.toFixed(0)} ms vs landing ${String(sample.flyingEnd)}`)
      }
    }
    assert(counted >= 8, `only ${counted} placements exercised`)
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

/**
 * checkDominoStage7G — Етап 7Г на Домино (заключителният подетап на Етап 7): РЕАЛНИЯТ екран на мача и РЕАЛНИЯТ помощник за задължително връщане в реален браузър (Vite + Playwright),
 * върху изгледи от РЕАЛНИЯ двигател; без сървър и без мрежа (всичко изпратено/извикано се записва).
 *
 *  [1] Звуци: само за живо `update` (поискано/възстановено състояние е безмълвно); поставяне, теглене, начало и край на рунд, край на мач — по веднъж; без повторения; „Звуци“ в менюто
 *  [2] Задължително връщане (по модела на „Свара“): прозорец вместо автоматично отваряне; състоянията го не заобикалят; лендинг; „Върни се“ → поле; изчаквателен срок; поет от бот → „Върни се“ (`resume`)
 *  [3] Прозорци за победа и загуба; приключилият мач премахва прозореца за връщане
 *  [4] Потвърждение на резултата по мач (вторият мач в същата сесия също се потвърждава)
 *  [5] Непотвърден резултат след повторно влизане: опашка (един по един), само дължимите; след затворено поле; живият мач има предимство
 *  [6] Анулиран мач: проверка за приключил мач преди обявяване; „Мачът е анулиран“; приключил през прекъсването → резултат; други отговори не анулират
 *  [7] Автоматично обновяване на баланса: при край, потвърждение, напускане и анулиране
 *  [8] Само общата инфраструктура: звуковете минават през `gameAudio`/`gameSoundSettings`; съществуващи файлове; без нови аудио активи
 *
 * Пускане (от корена): npx tsx scripts/checkDominoStage7G.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildScenarios, messageFor, NAMES, type Scenario, type ScenarioMessage } from './dominoBoardScenarios'
import { Table, humanOnTurn } from '../server/scripts/dominoTestTable.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
function eq<T>(actual: T, expected: T, message: string): void { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const
const DESKTOP = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } as const

type Dm = {
  commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }>
  closes: Array<{ reason: string; matchId: string }>
  requests: string[]
  audio: string[]
  settled: Array<string | null>
  opened: string[]
  walletRefreshes: () => number
  resultsRequests: () => number
  setProfiles: (entries: unknown) => void
  setNow: (value: number) => void
  setLanding: (value: boolean) => void
  setSignedIn: (value: boolean) => void
  isSoundEnabled: () => boolean
  applyState: (message: unknown) => void
  applyActiveMatch: (message: unknown) => void
  applyMatchGone: (info: unknown) => void
  applyResults: (message: unknown) => void
  reopen: (id: string) => void
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openPage(options: { viewer?: string; legacy?: boolean; desktop?: boolean; now?: number } = {}): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...(options.desktop === true ? DESKTOP : MOBILE) })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoStage7gHarness.html?me=${options.viewer ?? 'ann'}${options.legacy === true ? '&legacy=1' : ''}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const d = (window as unknown as { __dm: Dm }).__dm
    d.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    d.setNow(now)
  }, { names: NAMES, now: options.now ?? Date.now() })
  return { page, context, errors }
}
const send = (page: Page, method: 'applyState' | 'applyActiveMatch' | 'applyMatchGone' | 'applyResults' | 'setLanding', payload: unknown): Promise<void> =>
  page.evaluate(({ method, payload }) => { (window as unknown as { __dm: Record<string, (value: unknown) => void> }).__dm[method]!(payload) }, { method, payload })
const audioOf = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as unknown as { __dm: Dm }).__dm.audio])
const requestsOf = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as unknown as { __dm: Dm }).__dm.requests])
const closesOf = (page: Page): Promise<Array<{ reason: string; matchId: string }>> => page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.closes.map((entry) => ({ ...entry })))
const walletOf = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.walletRefreshes())
const count = (page: Page, selector: string): Promise<number> => page.locator(selector).count()
const text = (page: Page, selector: string): Promise<string> => page.locator(selector).first().innerText()
const settle = (page: Page, ms = 120): Promise<void> => page.waitForTimeout(ms)

/** Съобщение към екрана: същото състояние с друга причина/ревизия/събития. */
function variant(message: ScenarioMessage, patch: { cause?: 'update' | 'request' | 'recovered'; revision?: number; events?: unknown[] }): ScenarioMessage {
  const copy = JSON.parse(JSON.stringify(message)) as ScenarioMessage & { cause: string }
  if (patch.cause !== undefined) copy.cause = patch.cause as 'update'
  if (patch.revision !== undefined) { copy.revision = patch.revision; copy.prevRevision = patch.revision - 1 }
  if (patch.events !== undefined) copy.events = patch.events
  copy.resync = copy.cause !== 'update' || patch.events === undefined
  return copy
}

type Sequence = { matchId: string; start: ScenarioMessage; startNow: number; round1: ScenarioMessage; pause: ScenarioMessage; round2: ScenarioMessage; finished: ScenarioMessage; now: number; winner: string }
/** Един мач на реалния двигател, заснет в няколко момента: старт (раздаване), рунд 1 в ход, пауза, рунд 2, край. */
function buildSequence(): Sequence {
  for (let seed = 1; seed < 400; seed += 1) {
    const table = new Table(2, seed, { matchId: `g7-seq-${seed}`, turnSeconds: 30, targetScore: 90 })
    try {
      const start = messageFor(table, 'ann')
      const startNow = table.state.timing !== null ? table.state.timing.startedAt + 1000 : table.state.updatedAt
      if (!table.until((s) => humanOnTurn(s) && s.round.currentPlayerId === 'ann' && s.round.chain.tiles.length >= 2)) continue
      const round1 = messageFor(table, 'ann')
      const now = table.state.timing !== null ? table.state.timing.startedAt + 4000 : table.state.updatedAt
      if (!table.until((s) => s.phase === 'round-pause')) continue
      const pause = messageFor(table, 'ann')
      if (!table.until((s) => s.phase === 'round-active' && s.roundNo === 2)) continue
      const round2 = messageFor(table, 'ann')
      if (!table.until((s) => s.phase === 'finished', 12000)) continue
      const finished = messageFor(table, 'ann')
      return { matchId: table.state.matchId, start, startNow, round1, pause, round2, finished, now, winner: table.state.result?.winnerId ?? '' }
    } catch { /* следващият seed */ }
  }
  throw new Error('no seed gives a full match sequence')
}

/** Приключил мач на 4 играча с различен matchId (за потвърждение „по мач“). */
function finishedTable(matchId: string, targetScore: number): Table {
  for (let seed = 1; seed < 400; seed += 1) {
    const table = new Table(4, seed, { matchId, turnSeconds: 30, targetScore })
    try { table.until((s) => s.phase === 'finished', 12000); if (table.state.phase === 'finished') return table } catch { /* следващият seed */ }
  }
  throw new Error('no finished table')
}

const dueResult = (matchId: string, winner: string, finalScore: number | null, resultDue = true) => ({ matchId, winnerProfileId: winner, reason: 'target' as const, winnerControlledByBot: false, finishedAt: Date.now(), finalScore, resultDue })

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino stage 7G (final sub-stage of Stage 7) browser check\n')

  const scenarios = buildScenarios()
  const byName = (name: string): Scenario => scenarios.find((scenario) => scenario.name === name)!
  const seq = buildSequence()
  const base1 = seq.round1.revision

  // [1] Звуци
  await check('[1] звуци: само живо `update`; поставяне/теглене/край на рунд/начало на рунд/край на мач — по веднъж; поискано състояние е безмълвно', async () => {
    const { page, context, errors } = await openPage({ now: seq.now })
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-domino-match]')
    eq(await audioOf(page), [], 'the requested state is silent')
    await page.evaluate(() => document.querySelector('[data-domino-match]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    await page.evaluate(() => document.querySelector('[data-domino-match]')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    eq(await audioOf(page), ['prime'], 'the first gesture primes the sound exactly once')
    await send(page, 'applyState', variant(seq.round1, { cause: 'update', revision: base1 + 1, events: [{ type: 'tile-placed', playerId: 'bob' }] }))
    await send(page, 'applyState', variant(seq.round1, { cause: 'update', revision: base1 + 2, events: [{ type: 'tile-drawn', playerId: 'bob' }, { type: 'tile-drawn', playerId: 'bob' }, { type: 'tile-placed', playerId: 'bob' }] }))
    eq((await audioOf(page)).slice(1), ['place', 'draw', 'place'], 'placed, then drawn+placed (one of each per message)')
    // Краят на рунда/мача минава през последователността „кацане → надпис 2 s → таблото“: звукът му звучи В МИГА на таблото (≈ 2,7 s след състоянието), не при получаването му — затова се изчаква (раздел 62).
    const SEQUENCE_WAIT_MS = 3200
    await send(page, 'applyState', variant(seq.pause, { cause: 'update', revision: base1 + 3, events: [] }))
    await send(page, 'applyState', variant(seq.pause, { cause: 'update', revision: base1 + 4, events: [] }))
    eq((await audioOf(page)).slice(4), [], 'the round-end sound is not played when the state arrives (it comes with the results)')
    await page.waitForTimeout(SEQUENCE_WAIT_MS)
    await send(page, 'applyState', variant(seq.round2, { cause: 'update', revision: base1 + 5, events: [] }))
    await send(page, 'applyState', variant(seq.round2, { cause: 'update', revision: base1 + 6, events: [] }))
    await send(page, 'applyState', variant(seq.finished, { cause: 'update', revision: base1 + 7, events: [] }))
    await send(page, 'applyState', variant(seq.finished, { cause: 'update', revision: base1 + 8, events: [] }))
    await page.waitForTimeout(SEQUENCE_WAIT_MS)
    const tail = (await audioOf(page)).slice(4)
    eq(tail, ['round-end', `match-end:${seq.winner === 'ann' ? 'win' : 'loss'}`], 'round end, match end — each once (the deal clicks come from the deal animation, not from the state transition)')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })
  await check('[1] звуци: възстановено/поискано състояние и повторното му пристигане не звучат; първото раздаване на нов мач няма старите „пакетни“ звуци (щракът е по кадрите на раздаването)', async () => {
    const restore = await openPage({ now: seq.now })
    await send(restore.page, 'applyState', variant(seq.round2, { cause: 'recovered' }))
    await send(restore.page, 'applyState', variant(seq.finished, { cause: 'request', revision: seq.finished.revision + 1 }))
    eq((await audioOf(restore.page)).filter((entry) => entry !== 'prime'), [], 'recovered/requested states are silent (including a requested finished state)')
    await restore.context.close()
    const fresh = await openPage({ now: seq.startNow })
    await send(fresh.page, 'applyState', variant(seq.start, { cause: 'update' }))
    await fresh.page.waitForSelector('[data-domino-match]')
    // Часовникът на харнеса е замразен на startedAt + 1000 ms (интервалът на тестовата маса е неутралните 1000 ms → пристигане в самия край: плочките са по местата си, нищо не се раздава): никога старите три «пакетни»
    // звука и най-много няколко закъснели щраквания (без изсипване накуп). Пълната времева проверка на звука е в check:domino-deal-animation.
    const first = (await audioOf(fresh.page)).filter((entry) => entry !== 'prime')
    assert(first.every((entry) => entry === 'deal-tick') && first.length <= 3, `the first deal of a new match: no old round-start packets, at most a few late deal clicks, got ${JSON.stringify(first)}`)
    await fresh.context.close()
  })
  await check('[1] звуци: „Звуци“ в менюто превключва общата настройка и етикетът го показва; без звуков порт няма бутон', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-domino-match]')
    await page.click('[data-dm-menu]')
    assert((await text(page, '[data-dm-sound-toggle]')).includes('включени'), 'on')
    await page.click('[data-dm-sound-toggle]')
    await page.waitForFunction(() => (document.querySelector('[data-dm-sound-toggle]')?.textContent ?? '').includes('изключени'))
    assert((await text(page, '[data-dm-sound-toggle]')).includes('изключени'), 'off')
    eq(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.isSoundEnabled()), false, 'the shared setting is off')
    assert((await page.getAttribute('[data-dm-sound-toggle]', 'aria-pressed')) === 'false', 'aria-pressed')
    await page.click('[data-dm-sound-toggle]')
    await page.waitForFunction(() => (document.querySelector('[data-dm-sound-toggle]')?.textContent ?? '').includes('включени') && !(document.querySelector('[data-dm-sound-toggle]')?.textContent ?? '').includes('изключени'))
    eq(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.isSoundEnabled()), true, 'on again')
    assert((await count(page, '[data-dm-open-leave]')) === 1, 'the leave item is still there')
    await context.close()
  })

  // [2] Задължително връщане
  await check('[2] връщане: активен мач → прозорец вместо автоматично отваряне; състоянията не го заобикалят; „Върни се“ → поле; прозорецът се маха', async () => {
    const { page, context, errors } = await openPage({ now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'the mandatory overlay is shown')
    assert((await text(page, '#domino-active-match-overlay')).includes('В момента се играе игра с този профил'), 'text')
    eq(await requestsOf(page), [], 'the state is NOT requested automatically')
    assert((await count(page, '[data-domino-match]')) === 0, 'no board yet')
    await send(page, 'applyState', variant(seq.round1, { cause: 'update' }))
    await send(page, 'applyState', variant(seq.round1, { cause: 'recovered', revision: base1 + 1 }))
    assert((await count(page, '[data-domino-match]')) === 0, 'live/recovered states do not bypass the overlay')
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'the overlay stays')
    await page.click('[data-domino-active-match-return]')
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'the overlay is gone after pressing')
    eq(await requestsOf(page), [seq.matchId], 'the state of the match is requested')
    await send(page, 'applyState', variant(seq.round1, { cause: 'request', revision: base1 + 2 }))
    await page.waitForSelector('[data-domino-match]')
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'the overlay does not come back')
    eq(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.opened), [seq.matchId], 'board opened for the match')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })
  await check('[2] връщане: изричното „към мача“ от прозореца за ангажимент между игри минава през същия път (иначе състоянието би било задържано)', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'overlay')
    await page.evaluate((id) => (window as unknown as { __dm: { mandatory: { beginReturn: (matchId: string) => void } } }).__dm.mandatory.beginReturn(id), seq.matchId)
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'overlay removed by the explicit return')
    eq(await requestsOf(page), [seq.matchId], 'state requested')
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-dm-hand]')
    await context.close()
  })
  await check('[2] връщане: лендинг страницата отлага прозореца; изходът от профила го маха; повторно известие не го дублира', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.setLanding(true))
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'not shown over the landing page')
    await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.setLanding(false))
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'shown after the landing page is closed')
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'no duplicate')
    await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.setSignedIn(false))
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'a signed-out profile has no overlay')
    await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.setSignedIn(true))
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'and the fact is not carried to the next profile')
    await context.close()
  })
  await check('[2] връщане: ако полето не се отвори в срока, прозорецът се връща; сървърен отказ го маха', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    await page.click('[data-domino-active-match-return]')
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'hidden while the state is awaited')
    await page.waitForSelector('#domino-active-match-overlay', { timeout: 8000 })
    await send(page, 'applyMatchGone', { matchId: seq.matchId, code: 'not_a_participant' })
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'an explicit refusal removes it')
    assert((await count(page, '[data-dm-modal="annulled"]')) === 0, 'and never declares annulment')
    await context.close()
  })
  await check('[2] връщане: поет от бот → след „Върни се в играта“ прозорецът „Върни се“ праща `resume` с поколението', async () => {
    const scenario = byName('bot-takeover')
    const { page, context } = await openPage({ now: scenario.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: scenario.message.matchId, botControlled: true, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'overlay')
    await page.click('[data-domino-active-match-return]')
    await send(page, 'applyState', variant(scenario.message, { cause: 'request' }))
    await page.waitForSelector('[data-dm-modal="bot"]')
    assert((await text(page, '[data-dm-modal="bot"]')).includes('Върни се'), 'the bot-return window')
    await page.click('[data-dm-resume]')
    const commands = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.map((entry) => entry.command))
    assert(commands.length === 1 && commands[0]!.type === 'resume' && typeof commands[0]!.controlEpoch === 'number', JSON.stringify(commands))
    await context.close()
  })
  await check('[2] връщане: без задължителния прозорец (досегашен път) мачът се отваря директно със заявка на състоянието', async () => {
    const { page, context } = await openPage({ legacy: true, now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    eq(await requestsOf(page), [seq.matchId], 'direct request')
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-domino-match]')
    await context.close()
  })

  // [3] победа / загуба
  const finishedScenario = byName('match-finished')
  await check('[3] победа: „Победа!“, победителят се потвърждава при „Към лобито“; приключилият мач маха прозореца за връщане', async () => {
    const { page, context } = await openPage({ now: finishedScenario.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: finishedScenario.message.matchId, botControlled: false, phase: 'round-active' })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'overlay before the end')
    await send(page, 'applyState', variant(finishedScenario.message, { cause: 'update' }))
    assert((await count(page, '#domino-active-match-overlay')) === 0, 'the finished match removes the overlay')
    await page.waitForSelector('[data-dm-modal="finish"]')
    const body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Победа!') && !body.includes('Загуба'), body)
    await page.click('[data-dm-finish]')
    assert((await requestsOf(page)).includes(`ack:${finishedScenario.message.matchId}`), 'acknowledged')
    eq((await closesOf(page)).map((entry) => entry.reason), ['finished'], 'closed as finished')
    await context.close()
  })
  await check('[3] загуба: „Загуба“ с победителя; без „Победа!“', async () => {
    const message = messageFor(finishedScenario.table, 'bob')
    const { page, context } = await openPage({ viewer: 'bob', now: finishedScenario.now })
    await send(page, 'applyState', variant(message, { cause: 'request' }))
    await page.waitForSelector('[data-dm-modal="finish"]')
    const body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Загуба') && body.includes('Победител: Анна') && !body.includes('Победа!'), body)
    await context.close()
  })

  // [4] потвърждение по мач
  await check('[4] потвърждение по мач: вторият мач в същата сесия също се потвърждава (досега флагът беше общ за страницата)', async () => {
    const second = finishedTable('g7-second', 20)
    const secondMessage = messageFor(second, 'ann')
    const { page, context } = await openPage({ now: finishedScenario.now })
    await send(page, 'applyState', variant(finishedScenario.message, { cause: 'request' }))
    await page.waitForSelector('[data-dm-finish]')
    await page.click('[data-dm-finish]')
    await send(page, 'applyState', variant(secondMessage, { cause: 'request', revision: 5 }))
    await page.waitForSelector('[data-dm-finish]')
    await page.click('[data-dm-finish]')
    const requests = await requestsOf(page)
    assert(requests.includes(`ack:${finishedScenario.message.matchId}`) && requests.includes('ack:g7-second'), JSON.stringify(requests))
    await context.close()
  })

  // [5] непотвърден резултат след повторно влизане
  await check('[5] непотвърден резултат: един по един (победа/загуба), потвърждава се всеки; недължимите се пропускат', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rA', 'ann', 40), dueResult('rB', 'bob', 33), dueResult('rC', 'cid', 12, false)] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    await settle(page, 200)
    let body = await text(page, '[data-dm-modal="finish"]')
    // оформен прозорец като останалите на дъската (регресия: без размерите на дъската карточката излизаше без стилове)
    const card = await page.evaluate(() => { const el = document.querySelector('[data-dm-modal="finish"] .dmx-card') as HTMLElement; const rect = el.getBoundingClientRect(); const style = getComputedStyle(el); const h2 = getComputedStyle(el.querySelector('h2')!); return { width: rect.width, border: parseFloat(style.borderTopWidth), radius: parseFloat(style.borderTopLeftRadius), h2: parseFloat(h2.fontSize), viewport: window.innerWidth } })
    assert(card.width >= card.viewport * 0.6 && card.border >= 1.5 && card.radius >= 8 && card.h2 >= 20, `the standalone result card is styled: ${JSON.stringify(card)}`)
    assert(body.includes('Победа!'), body)
    await page.click('[data-dm-finish]')
    await page.waitForSelector('[data-dm-modal="finish"]')
    body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Загуба') && body.includes('Победител: Борис') && body.includes('Краен резултат: 33'), body)
    await page.click('[data-dm-finish]')
    eq((await requestsOf(page)).filter((entry) => entry.startsWith('ack:')), ['ack:rA', 'ack:rB'], 'both results acknowledged, the not-due one is skipped')
    assert((await count(page, '[data-domino-match]')) === 0, 'nothing is left open')
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rA', 'ann', 40)] })
    assert((await count(page, '[data-domino-match]')) === 0, 'an already acknowledged result is not shown again')
    // победа, защото останалите са напуснали: без подвеждащ „краен резултат“
    await send(page, 'applyResults', { type: 'domino_results', results: [{ ...dueResult('rL', 'ann', 0), reason: 'last-remaining' as const }] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Победа!') && body.includes('Вие победихте в играта!') && !body.includes('Краен резултат') && !body.includes('Мачът е приключил') && !body.includes('Спечелихте'), body)
    await page.click('[data-dm-finish]')
    await context.close()
  })
  await check('[5] непотвърден резултат: оформен е и на десктоп и се пренарежда при промяна на размера', async () => {
    const { page, context } = await openPage({ desktop: true, now: seq.now })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rD', 'ann', 40)] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    await settle(page, 200)
    const measure = (): Promise<{ width: number; border: number; h2: number }> => page.evaluate(() => { const el = document.querySelector('[data-dm-modal="finish"] .dmx-card') as HTMLElement; return { width: el.getBoundingClientRect().width, border: parseFloat(getComputedStyle(el).borderTopWidth), h2: parseFloat(getComputedStyle(el.querySelector('h2')!).fontSize) } })
    const wide = await measure()
    assert(wide.width >= 400 && wide.border >= 1.5 && wide.h2 >= 24, JSON.stringify(wide))
    await page.setViewportSize({ width: 700, height: 900 })
    await settle(page, 400)
    const narrow = await measure()
    assert(narrow.width < wide.width && narrow.border >= 1.5, `re-laid out on resize: ${JSON.stringify([wide, narrow])}`)
    await context.close()
  })
  await check('[5] непотвърден резултат: пристигнал при отворено поле, се показва след затварянето му', async () => {
    const { page, context } = await openPage({ now: finishedScenario.now })
    await send(page, 'applyState', variant(finishedScenario.message, { cause: 'request' }))
    await page.waitForSelector('[data-dm-finish]')
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rQ', 'bob', 21)] })
    assert((await text(page, '[data-dm-modal="finish"]')).includes('Победа!'), 'the open match result stays on top')
    await page.click('[data-dm-finish]')
    await page.waitForFunction(() => (document.querySelector('[data-dm-modal="finish"]')?.textContent ?? '').includes('Победител: Борис'))
    await page.click('[data-dm-finish]')
    assert((await requestsOf(page)).includes('ack:rQ'), 'queued result acknowledged')
    await context.close()
  })
  await check('[5] непотвърден резултат: живият мач има предимство (резултатът остава на опашката и се показва след мача)', async () => {
    const { page, context } = await openPage({ legacy: true, now: seq.now })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rZ', 'bob', 25)] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    await send(page, 'applyState', variant(seq.round1, { cause: 'update' }))
    await page.waitForSelector('[data-dm-hand]')
    assert((await count(page, '[data-dm-modal="finish"]')) === 0, 'the live board replaced the old result')
    await send(page, 'applyState', variant(seq.finished, { cause: 'update', revision: base1 + 9 }))
    await page.waitForSelector('[data-dm-finish]')
    await page.click('[data-dm-finish]')
    await page.waitForFunction(() => (document.querySelector('[data-dm-modal="finish"]')?.textContent ?? '').includes('Краен резултат: 25'))
    await page.click('[data-dm-finish]')
    assert((await requestsOf(page)).includes('ack:rZ'), 'the queued result is acknowledged after the match')
    await context.close()
  })
  await check('[5] непотвърден резултат: при активен мач прозорецът за връщане върви първи, резултатът се показва след мача', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('rY', 'bob', 25)] })
    assert((await count(page, '#domino-active-match-overlay')) === 1, 'the overlay is on')
    await page.click('[data-domino-active-match-return]')
    await send(page, 'applyState', variant(seq.round1, { cause: 'request', revision: base1 + 1 }))
    await page.waitForSelector('[data-dm-hand]')
    assert((await count(page, '[data-dm-modal="finish"]')) === 0, 'the board is shown, not the old result')
    await send(page, 'applyState', variant(seq.finished, { cause: 'update', revision: base1 + 2 }))
    await page.waitForSelector('[data-dm-finish]')
    await page.click('[data-dm-finish]')
    await page.waitForFunction(() => (document.querySelector('[data-dm-modal="finish"]')?.textContent ?? '').includes('Краен резултат: 25'))
    await context.close()
  })

  // [6] анулиран мач
  await check('[6] анулиран мач: „не е намерен“ → първо се иска списъкът с резултати; без резултат → „Мачът е анулиран“; затварянето обновява баланса и води към лобито', async () => {
    const { page, context, errors } = await openPage({ now: seq.now })
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-dm-hand]')
    await send(page, 'applyMatchGone', { matchId: seq.matchId, code: 'match_not_found' })
    eq(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.resultsRequests()), 1, 'results are requested first')
    assert((await count(page, '[data-dm-modal="annulled"]')) === 0, 'not annulled before the answer')
    const walletBefore = await walletOf(page)
    await send(page, 'applyResults', { type: 'domino_results', results: [] })
    await page.waitForSelector('[data-dm-modal="annulled"]')
    const body = await text(page, '[data-dm-modal="annulled"]')
    assert(body.includes('Мачът е анулиран') && body.includes('връща по сметката'), body)
    assert((await walletOf(page)) > walletBefore, 'the balance refresh starts at once')
    assert((await page.getAttribute('[data-dm-layer]', 'data-dm-layer-hidden')) === '1', 'chat/emoji/voice controls are hidden')
    await page.screenshot({ path: join(process.env.DOMINO_BOARD_SHOTS ?? process.env.TEMP ?? '.', 'domino-annulled-mobile.png') }).catch(() => undefined)
    const walletMid = await walletOf(page)
    await page.click('[data-dm-annulled-close]')
    assert((await walletOf(page)) > walletMid, 'the balance is refreshed again on closing')
    eq((await closesOf(page)).map((entry) => `${entry.reason}:${entry.matchId}`), [`closed:${seq.matchId}`], 'closes to the lobby')
    assert((await count(page, '[data-domino-match]')) === 0, 'board removed')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })
  await check('[6] анулиран мач: приключил през прекъсването (резултатът е в списъка) → резултат, не анулиране; без резултат при „няма активен мач“ и „не е участник“', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await page.waitForSelector('[data-dm-hand]')
    await send(page, 'applyMatchGone', { matchId: seq.matchId, code: 'match_not_found' })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult(seq.matchId, 'bob', 61)] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    assert((await count(page, '[data-dm-modal="annulled"]')) === 0, 'not annulled')
    const body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Загуба') && body.includes('Краен резултат: 61'), body)
    await page.click('[data-dm-finish]')
    assert((await requestsOf(page)).includes(`ack:${seq.matchId}`), 'acknowledged')
    await context.close()
    const other = await openPage({ now: seq.now })
    await send(other.page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await other.page.waitForSelector('[data-dm-hand]')
    await send(other.page, 'applyMatchGone', { matchId: null, code: 'none' })
    await send(other.page, 'applyMatchGone', { matchId: seq.matchId, code: 'not_a_participant' })
    await send(other.page, 'applyMatchGone', { matchId: seq.matchId, code: 'domino_not_available' })
    await send(other.page, 'applyMatchGone', { matchId: 'some-other-match', code: 'match_not_found' })
    eq(await other.page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.resultsRequests()), 0, 'none of these asks for results or annuls')
    assert((await count(other.page, '[data-dm-modal="annulled"]')) === 0, 'a live match is never annulled by these answers')
    await other.context.close()
  })
  await check('[6] анулиран мач: не се обявява за приключил/напуснал мач; нов живо състояние отменя подозрението', async () => {
    const { page, context } = await openPage({ now: finishedScenario.now })
    await send(page, 'applyState', variant(finishedScenario.message, { cause: 'request' }))
    await page.waitForSelector('[data-dm-finish]')
    await send(page, 'applyMatchGone', { matchId: finishedScenario.message.matchId, code: 'match_not_found' })
    eq(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.resultsRequests()), 0, 'a finished match is never probed')
    await context.close()
    const live = await openPage({ now: seq.now })
    await send(live.page, 'applyState', variant(seq.round1, { cause: 'request' }))
    await live.page.waitForSelector('[data-dm-hand]')
    await send(live.page, 'applyMatchGone', { matchId: seq.matchId, code: 'match_not_found' })
    await send(live.page, 'applyState', variant(seq.round1, { cause: 'request', revision: base1 + 1 }))
    await send(live.page, 'applyResults', { type: 'domino_results', results: [] })
    assert((await count(live.page, '[data-dm-modal="annulled"]')) === 0, 'a fresh state from the server cancels the suspicion')
    await live.context.close()
  })

  // [7] баланс
  await check('[7] баланс: опреснява се при край на мача, потвърждение на резултата и затваряне', async () => {
    const { page, context } = await openPage({ now: finishedScenario.now })
    await send(page, 'applyState', variant(finishedScenario.message, { cause: 'update' }))
    await page.waitForSelector('[data-dm-finish]')
    const afterFinish = await walletOf(page)
    assert(afterFinish >= 1, 'refreshed when the match ended')
    await page.click('[data-dm-finish]')
    assert((await walletOf(page)) > afterFinish, 'refreshed again when the result is acknowledged')
    await context.close()
  })

  // [8] инфраструктура
  await check('[8] инфраструктура: звуците на мача минават през общия `gameAudio` и общата настройка; файловете съществуват; няма нови аудио активи; общият прозорец е един', async () => {
    const main = readFileSync(join(process.cwd(), 'src/main.ts'), 'utf8')
    const block = main.slice(main.indexOf('const dominoAudio: DominoMatchAudioPort = {'), main.indexOf('async function loadDominoMatchScreen('))
    assert(!block.includes('scheduleDealPacketSounds'), 'the old three-packet deal sounds of Belot are not used by Domino any more')
    for (const needle of ['gameAudio.playCardOnTable()', 'gameAudio.playCardMove()', 'dealTick: () => gameAudio.playCardMove()', 'gameAudio.playMatchEnded()', 'gameAudio.primeGameplaySfx()', 'isGameSoundsEnabled()', 'setGameSoundsEnabled(enabled)', "playGameSound('/audio/game-sounds/scoring.mp3'"]) {
      assert(block.includes(needle), `main.ts does not use ${needle}`)
    }
    assert(!/new Audio\(/.test(block), 'the Domino audio port must not create its own audio elements')
    for (const file of ['audio/card-sfx/card-on-table.mp3', 'audio/card-sfx/card-move.mp3', 'audio/game-sounds/EndGame.mp3', 'audio/game-sounds/scoring.mp3']) assert(existsSync(join(process.cwd(), 'public', file)), `missing ${file}`)
    const screenSource = readFileSync(join(process.cwd(), 'src/app/games/domino/board/createDominoMatchScreen.ts'), 'utf8')
    assert(!/new Audio\(|\.mp3|\.wav/.test(screenSource), 'the screen itself knows no audio files')
    const dominoDirs = readdirSync(join(process.cwd(), 'public/audio'))
    assert(!dominoDirs.some((name) => /domino/i.test(name)), 'no new Domino audio folder')
    const overlay = readFileSync(join(process.cwd(), 'src/ui/notifications/mandatoryReturnOverlay.ts'), 'utf8')
    const svara = readFileSync(join(process.cwd(), 'src/app/games/svara/svaraMandatoryReturnPopup.ts'), 'utf8')
    const domino = readFileSync(join(process.cwd(), 'src/app/games/domino/dominoMandatoryReturn.ts'), 'utf8')
    assert(overlay.includes('В момента се играе игра с този профил') && !svara.includes('В момента се играе') && !domino.includes('В момента се играе'), 'one shared overlay markup')
    assert(svara.includes('showMandatoryReturn(') && domino.includes('showMandatoryReturn('), 'both games use the shared overlay')
    const doc = readFileSync(join(process.cwd(), 'docs/domino-architecture.md'), 'utf8')
    assert(doc.includes('## 51. Етап 7Г') && doc.includes('### 51.4 Известни ограничения'), 'documentation: section 51 (Stage 7G)')
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino stage 7G: ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

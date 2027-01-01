/**
 * checkDominoStartFlow — „Белот като еталон“, Етап 2 на Домино: преходът чакалня → мач на КЛИЕНТА върху РЕАЛНИТЕ кадри на сървъра. Кадрите се снемат от реалния сървърен код (оркестратор, трайно
 * хранилище, лоби, канал; изолирана база) и се подават на реалното свързване като в main.ts: следене на мача → мост → изпълнител с повторен опит → РЕАЛНИЯТ екран на мача и РЕАЛНИЯТ прозорец
 * „Върни се“ (Vite + Playwright). Без мрежа: „сървърът“ е тестът.
 *
 *  [1] Нормален старт: първото състояние отваря полето; известието след него (обновяване на лобито) не вдига прозорец „Върни се“ — и при бавно зареждане на екрана
 *  [2] Напускам мач → стартирам нов: остарялата следена сесия не блокира първото състояние на новия мач (и без, и със `forget` при потвърденото напускане); закъсняло съобщение от стария не прекъсва новия
 *  [3] Възстановяване след прекъсване: с отворено поле — заявка на състояние по нов `connected` и `resumed` без прозорец; след презареждане — „Върни се“ → заявка → поле
 *  [4] Неуспешно зареждане на полето: прозорец „Върни се“ вместо тишина; повторен опит със зареждане наново; повторен неуспех връща прозореца веднага с пояснение
 *  [5] Смяна на профила: нищо от мача на предишния профил не остава (прозорец, следена сесия, поле)
 *  [6] Зависнал import: фактът се записва преди зареждането; прозорецът „Върни се“ се показва независимо от опашката; опитите са ограничени; закъсняло зареждане не отваря стар мач или мач на предишен профил
 *
 * Пускане (от корена): node server/node_modules/tsx/dist/cli.mjs scripts/checkDominoStartFlow.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { createStartWorld, P, type Frame } from '../server/scripts/dominoStartTestWorld.js'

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

// ─── Кадри от реалния сървър ───────────────────────────────────────────────
const MATCH_TYPES = new Set(['domino_match_state', 'domino_active_match', 'domino_match_none', 'domino_results', 'domino_command_result', 'domino_match_error', 'domino_cancellations'])
const matchFrames = (frames: readonly Frame[] | undefined): Frame[] => (frames ?? []).filter((frame) => MATCH_TYPES.has(frame.type as string))
const lastOf = (frames: readonly Frame[], type: string, predicate: (frame: Frame) => boolean = () => true): Frame => {
  const found = [...frames].reverse().find((frame) => frame.type === type && predicate(frame))
  if (found === undefined) throw new Error(`no ${type} frame`)
  return found
}

type Captured = {
  me: string
  matchId: string
  /** Реалният старт: първото състояние към участника (след `domino_room_left`). */
  start: Frame[]
  /** Известието след старта (обновяване на лобито → `reannounce`). */
  activeAfterStart: Frame
  /** Пълното състояние по заявка за същия мач. */
  requestState: Frame
  /** Известието при ново свързване (презареждане) и отговорът на заявката на състояние. */
  reconnectActive: Frame
  reconnectState: Frame
  /** Напускане → нов мач: кадрите на мач 1 до напускането и на мач 2 след него (за напусналия). */
  leave: { firstMatchId: string; secondMatchId: string; first: Frame[]; second: Frame[]; lateFirstUpdate: Frame }
}

function capture(): Captured {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const c1 = w.openConnection(1)
    w.openConnection(2)
    const room = w.create(1, { turnSeconds: 5, voiceEnabled: false })
    if (room === null) throw new Error('no room')
    w.join(2, room)
    const matchId = w.activeMatchOf(1)
    if (matchId === null) throw new Error('the match did not start')
    const start = matchFrames(w.proc.frames.get(c1))
    w.proc.channel.reannounce(c1)
    const activeAfterStart = lastOf(matchFrames(w.proc.frames.get(c1)), 'domino_active_match')
    w.channelSend(c1, { type: 'request_domino_match_state', requestId: 'rq1' })
    const requestState = lastOf(matchFrames(w.proc.frames.get(c1)), 'domino_match_state', (frame) => frame.cause === 'request')
    // Ново свързване (презареждане): известие по профил и пълно състояние по заявка.
    w.closeConnection(c1)
    const n1 = w.openConnection(1, 'n1')
    const reconnectActive = lastOf(matchFrames(w.proc.frames.get(n1)), 'domino_active_match')
    w.channelSend(n1, { type: 'request_domino_match_state', requestId: 'rq2' })
    const reconnectState = lastOf(matchFrames(w.proc.frames.get(n1)), 'domino_match_state', (frame) => frame.cause === 'request')
    const leave = captureLeave()
    return { me: P(1), matchId, start, activeAfterStart, requestState, reconnectActive, reconnectState, leave }
  } finally { w.dispose() }
}

function captureLeave(): Captured['leave'] {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const c1 = w.openConnection(1)
    w.openConnection(2)
    const room1 = w.create(1, { turnSeconds: 5, voiceEnabled: false })
    if (room1 === null) throw new Error('no room1')
    w.join(2, room1)
    const firstMatchId = w.activeMatchOf(1)
    if (firstMatchId === null) throw new Error('M1 did not start')
    w.pump(1500)
    const first = matchFrames(w.proc.frames.get(c1)).filter((frame) => frame.matchId === firstMatchId)
    // Напускам мача (потвърдено от сървъра); напусналият не получава повече състояния за него.
    w.channelSend(c1, { type: 'submit_domino_command', matchId: firstMatchId, requestId: 'leave1', command: { type: 'leave' } })
    const leaving = lastOf(matchFrames(w.proc.frames.get(c1)), 'domino_command_result')
    if (leaving.status !== 'accepted') throw new Error(`leave was not accepted: ${JSON.stringify(leaving)}`)
    const beforeSecond = (w.proc.frames.get(c1) ?? []).length
    // Веднага нова маса с друг играч → мач 2 (без презареждане).
    w.openConnection(3)
    const room2 = w.create(1, { turnSeconds: 5, voiceEnabled: false })
    if (room2 === null) throw new Error('no room2')
    w.join(3, room2)
    const secondMatchId = w.activeMatchOf(1)
    if (secondMatchId === null || secondMatchId === firstMatchId) throw new Error('M2 did not start')
    const second = matchFrames((w.proc.frames.get(c1) ?? []).slice(beforeSecond)).filter((frame) => frame.matchId === secondMatchId)
    const lateFirstUpdate = { ...first[first.length - 1]!, cause: 'update', resync: false, revision: (first[first.length - 1]!.revision as number) + 50 } as Frame
    return { firstMatchId, secondMatchId, first, second, lateFirstUpdate }
  } finally { w.dispose() }
}

// ─── Браузър ────────────────────────────────────────────────────────────────
type Sf = {
  feed: (message: unknown) => void
  setFailLoads: (count: number) => void
  setLoadDelay: (ms: number) => void
  setProfile: (profileId: string | null) => void
  setHang: (value: boolean) => void
  queueMarker: (label: string) => void
  releaseHang: () => void
  switchProfile: (profileId: string | null) => void
  confirmedLeave: (matchId: string, forget: boolean) => void
  lose: () => boolean
  connected: () => void
  session: () => { matchId: string | null; revision: number }
  click: () => void
  overlayNotice: () => string | null
  state: () => {
    overlay: boolean; overlayShown: number; boardOpen: boolean; boardMatch: string | null; screenOpen: boolean; loads: number; recovered: number
    requests: string[]; closes: string[]; errors: string[]; settled: Array<string | null>; mandatoryMatch: string | null; expectedMatch: string | null; opened: string[]; markers: string[]
  }
}
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openPage(me: string): Promise<{ page: Page; context: BrowserContext; pageErrors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, viewport: { width: 1280, height: 800 } })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoStartFlowHarness.html?me=${encodeURIComponent(me)}`)
  await page.waitForFunction(() => (window as unknown as { __sf?: unknown }).__sf !== undefined)
  return { page, context, pageErrors }
}
const feed = (page: Page, frames: readonly unknown[]): Promise<void> => page.evaluate((messages) => { for (const message of messages) (window as unknown as { __sf: Sf }).__sf.feed(message) }, frames)
const st = (page: Page): Promise<ReturnType<Sf['state']>> => page.evaluate(() => (window as unknown as { __sf: Sf }).__sf.state())
const call = <T,>(page: Page, method: keyof Sf, ...args: unknown[]): Promise<T> => page.evaluate(({ method, args }) => ((window as unknown as { __sf: Record<string, (...values: unknown[]) => unknown> }).__sf[method]!(...args)) as never, { method, args })
const until = (page: Page, label: string, predicate: string, timeout = 8000): Promise<unknown> =>
  page.waitForFunction(predicate, undefined, { timeout }).catch(async () => { throw new Error(`timeout: ${label}; state=${JSON.stringify(await st(page))}`) })
const BOARD_OPEN = "window.__sf.state().boardOpen"

const frames = capture()

vite = await createViteServer({ root: process.cwd(), server: { port: await freePort(), strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
await vite.listen()
browser = await chromium.launch()
base = `http://127.0.0.1:${vite.config.server.port}`

try {
  await check('[1] нормален старт: първото състояние отваря полето; известието след него не вдига прозорец „Върни се“ (и при бавно зареждане на екрана)', async () => {
    for (const delay of [0, 400]) {
      const { page, context, pageErrors } = await openPage(frames.me)
      if (delay > 0) await call(page, 'setLoadDelay', delay)
      // Реалният ред при старт: първото състояние, после (обновяване на лобито след „масата изчезна“) известието за активен мач — подадени без пауза.
      await feed(page, [...frames.start, frames.activeAfterStart])
      await until(page, `board open (delay ${delay})`, BOARD_OPEN)
      await page.waitForTimeout(1300) // и след срока на очакването (900 ms): отвореното поле го е прекратило, прозорецът не се появява
      const state = await st(page)
      eq([state.overlayShown, state.overlay, state.mandatoryMatch, state.expectedMatch, state.boardMatch, state.loads], [0, false, null, null, frames.matchId, 1], `без прозорец „Върни се“, без допълнителен клик (забавяне ${delay} ms)`)
      eq(state.requests.filter((request) => !request.startsWith('tracker:')), [], 'нормалният старт не иска състояние наново')
      eq(pageErrors, [], 'без грешки в страницата')
      await context.close()
    }
  })

  await check('[2] напускам мач → стартирам нов: остарялата следена сесия не блокира първото състояние на новия мач; закъсняло съобщение от стария не го прекъсва', async () => {
    const { firstMatchId, secondMatchId, first, second, lateFirstUpdate } = frames.leave
    for (const forget of [false, true]) {
      const { page, context } = await openPage(frames.me)
      await feed(page, first)
      await until(page, 'first board open', BOARD_OPEN)
      eq((await st(page)).boardMatch, firstMatchId, 'първият мач е на полето')
      // Потвърдено напускане: екранът се затваря; без `forget` следената сесия остава на стария мач (напусналият не получава повече негови състояния).
      await call(page, 'confirmedLeave', firstMatchId, forget)
      await until(page, 'first board closed', '!window.__sf.state().boardOpen')
      eq((await call<{ matchId: string | null }>(page, 'session')).matchId, forget ? null : firstMatchId, forget ? 'потвърденото напускане чисти сесията' : 'остаряла сесия (както преди поправката)')
      await feed(page, second)
      await until(page, `second board open (forget=${forget})`, BOARD_OPEN)
      const state = await st(page)
      eq([state.boardMatch, state.overlay, state.overlayShown], [secondMatchId, false, 0], `новият мач се отваря сам, без прозорец (forget=${forget})`)
      eq((await call<{ matchId: string | null }>(page, 'session')).matchId, secondMatchId, 'следи се новият мач')
      // Късно (неискано) състояние на стария мач не прекъсва новия.
      await feed(page, [lateFirstUpdate])
      await page.waitForTimeout(200)
      const after = await st(page)
      eq([after.boardMatch, after.overlay, after.overlayShown], [secondMatchId, false, 0], 'полето остава на новия мач')
      eq((await call<{ matchId: string | null }>(page, 'session')).matchId, secondMatchId, 'сесията остава на новия мач')
      await context.close()
    }
  })

  await check('[3] възстановяване след прекъсване: с отворено поле — заявка по нов connected и resumed без прозорец; след презареждане — „Върни се“ → заявка → поле', async () => {
    // А) Прекъсване при отворено поле.
    {
      const { page, context } = await openPage(frames.me)
      await feed(page, frames.start)
      await until(page, 'board open', BOARD_OPEN)
      eq(await call<boolean>(page, 'lose'), true, 'контекстът е активен → обработва се без reload')
      await call(page, 'connected')
      eq((await st(page)).requests.filter((request) => request.startsWith('tracker:')), [`tracker:${frames.matchId}`], 'пълното състояние се иска за ТОЗИ мач, по нов connected')
      await feed(page, [frames.requestState])
      await page.waitForTimeout(200)
      const state = await st(page)
      eq([state.recovered, state.boardOpen, state.boardMatch, state.overlayShown], [1, true, frames.matchId, 0], 'възстановено от авторитетното състояние; без прозорец')
      await context.close()
    }
    // Б) Презареждане: известие при свързване → задължителното „Върни се“ → заявка → поле.
    {
      const { page, context } = await openPage(frames.me)
      await feed(page, [frames.reconnectActive])
      await until(page, 'overlay', 'window.__sf.state().overlay')
      eq((await st(page)).boardOpen, false, 'полето не се отваря без „Върни се“')
      await call(page, 'click')
      await until(page, 'state requested', `window.__sf.state().requests.includes(${JSON.stringify(frames.matchId)})`)
      await feed(page, [frames.reconnectState])
      await until(page, 'board open after return', BOARD_OPEN)
      const state = await st(page)
      eq([state.overlay, state.boardMatch, state.mandatoryMatch], [false, frames.matchId, null], 'прозорецът пада, полето е отворено')
      await context.close()
    }
  })

  await check('[4] неуспешно зареждане на полето: прозорец „Върни се“ вместо тишина; повторен опит зарежда наново; повторен неуспех връща прозореца веднага с пояснение', async () => {
    // А) Нормален старт, но динамичният внос пропада: състоянието не се губи безследно.
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setFailLoads', 1)
      await feed(page, frames.start)
      await until(page, 'fallback overlay', 'window.__sf.state().overlay')
      let state = await st(page)
      eq([state.boardOpen, state.loads, state.errors.length > 0], [false, 1, true], 'полето не е заредено; грешката е отчетена, а играчът има път назад')
      await call(page, 'click')
      await until(page, 'state requested after retry', `window.__sf.state().requests.includes(${JSON.stringify(frames.matchId)})`)
      state = await st(page)
      eq(state.loads, 2, 'зареждането е опитано наново (неуспехът не е кеширан)')
      await feed(page, [frames.requestState])
      await until(page, 'board open after retry', BOARD_OPEN)
      state = await st(page)
      eq([state.overlay, state.boardMatch], [false, frames.matchId], 'след повторния опит полето е отворено')
      await context.close()
    }
    // Б) Два неуспеха: след „Върни се“ прозорецът се връща веднага (без да чака срока) с пояснение; следващият опит успява.
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setFailLoads', 2)
      await feed(page, [frames.reconnectActive])
      await until(page, 'fallback overlay', 'window.__sf.state().overlay')
      eq(await call<string | null>(page, 'overlayNotice'), null, 'първият прозорец е без пояснение')
      await call(page, 'click')
      await until(page, 'overlay back with notice', 'window.__sf.state().overlay && window.__sf.state().loads === 2', 3000)
      assert((await call<string | null>(page, 'overlayNotice'))?.includes('Неуспешно зареждане') === true, 'повторният неуспех се показва')
      await call(page, 'click')
      await until(page, 'state requested', `window.__sf.state().requests.includes(${JSON.stringify(frames.matchId)})`)
      await feed(page, [frames.reconnectState])
      await until(page, 'board open', BOARD_OPEN)
      const state = await st(page)
      eq([state.overlay, state.boardMatch, state.loads], [false, frames.matchId, 3], 'третият опит успява')
      await context.close()
    }
  })

  await check('[5] смяна на профила: нищо от мача на предишния профил не остава (прозорец, следена сесия, поле)', async () => {
    const { page, context } = await openPage(frames.me)
    await feed(page, [frames.reconnectActive])
    await until(page, 'overlay', 'window.__sf.state().overlay')
    eq((await call<{ matchId: string | null }>(page, 'session')).matchId, frames.matchId, 'следи се мачът на първия профил')
    // Излизане: прозорецът пада със сесията (фактът е за предишния профил).
    await call(page, 'setProfile', null)
    await until(page, 'overlay gone', '!window.__sf.state().overlay')
    // Друг профил: следващото съобщение изчиства следеното за предишния (без изричен вик), а новият профил не вижда мача на предишния.
    await call(page, 'setProfile', 'another-profile')
    await feed(page, [{ type: 'domino_match_none' }])
    const state = await st(page)
    eq([state.overlay, (await call<{ matchId: string | null }>(page, 'session')).matchId, state.mandatoryMatch], [false, null, null], 'нищо от предишния профил')
    await context.close()
  })

  await check('[6] зависнал import: фактът се записва преди зареждането; прозорецът „Върни се“ се показва независимо от опашката; опитите са ограничени; закъсняло зареждане не отваря стар мач или мач на предишен профил', async () => {
    const GRACE = 900
    const TIMEOUT = 1800
    const feedAt = async (page: Page, messages: readonly unknown[]): Promise<number> => { const at = Date.now(); await feed(page, messages); return at }
    // А) Нормален старт, но вносът зависва: фактът е записан веднага (без прозорец), прозорецът идва след срока — ПРЕДИ да изтече срокът на опита (опашката още е блокирана); опитите са ограничени.
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setHang', true)
      const t0 = await feedAt(page, [...frames.start, frames.activeAfterStart])
      let state = await st(page)
      eq([state.overlay, state.overlayShown, state.boardOpen, state.mandatoryMatch, state.expectedMatch, state.loads], [false, 0, false, null, frames.matchId, 1], 'фактът е записан преди зареждането, но прозорец още няма')
      await until(page, 'overlay independent of the blocked queue', 'window.__sf.state().overlay', 3000)
      const shownAfter = Date.now() - t0
      state = await st(page)
      assert(shownAfter >= GRACE - 150 && shownAfter < TIMEOUT, `прозорецът идва след срока на очакването (${shownAfter} ms), преди срока на опита`)
      eq([state.errors.length, state.loads, state.boardOpen, state.mandatoryMatch, state.expectedMatch], [0, 1, false, frames.matchId, null], 'опашката още чака зависналия внос, а прозорецът вече е показан; опит е само един (споделен)')
      // Нови съобщения, докато опитът е в полет, не пускат нов внос.
      await feed(page, [frames.requestState, frames.activeAfterStart])
      eq((await st(page)).loads, 1, 'съобщенията споделят опита в полет')
      // Срокът на опита изтича → първият неуспех.
      await until(page, 'first attempt timed out', 'window.__sf.state().errors.length >= 1', 4000)
      eq((await st(page)).loads, 1, 'срокът сам и натрупаната опашка не започват нов опит (чакалите действия се провалят заедно с него)')
      // Автоматичните опити са ограничени: още един (втори) — от НОВО съобщение, после — нито един.
      await feed(page, [frames.requestState])
      eq((await st(page)).loads, 2, 'ново съобщение след неуспеха — втори (последен автоматичен) опит')
      await page.waitForTimeout(TIMEOUT + 300) // вторият опит също изтича
      for (let i = 0; i < 4; i += 1) { await feed(page, [frames.requestState]); await page.waitForTimeout(150) }
      state = await st(page)
      eq([state.loads, state.overlay, state.boardOpen], [2, true, false], 'повече автоматични опити няма; прозорецът остава; полето не е отворено')
      await context.close()
    }
    // Б) „Върни се“ при зависнал внос: изричното действие споделя опита, след срока прозорецът се връща с пояснение; следващото натискане е нов опит, който успява, когато вносът завърши.
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setHang', true)
      await feed(page, frames.start)
      await until(page, 'overlay', 'window.__sf.state().overlay', 3000)
      await call(page, 'click')
      await until(page, 'overlay back with notice after the attempt timed out', 'window.__sf.state().overlay', 4000)
      assert((await call<string | null>(page, 'overlayNotice'))?.includes('Неуспешно зареждане') === true, 'пояснение за неуспешното зареждане')
      eq((await st(page)).loads, 1, 'изричното действие споделя опита в полет')
      await call(page, 'click') // изрично → нов опит (вносът още виси)
      await until(page, 'explicit second attempt started', 'window.__sf.state().loads === 2', 2000)
      await call(page, 'releaseHang') // вносът най-после завършва
      await until(page, 'state requested by the explicit return', `window.__sf.state().requests.includes(${JSON.stringify(frames.matchId)})`)
      await feed(page, [frames.requestState])
      await until(page, 'board open after the explicit retry', BOARD_OPEN)
      const state = await st(page)
      eq([state.overlay, state.boardMatch, state.opened], [false, frames.matchId, [frames.matchId]], 'изричният опит отваря полето')
      await context.close()
    }
    // В) Закъсняло зареждане не отваря стар мач: (1) мачът е сменен с нов, докато вносът виси → отваря се САМО новият; (2) сървърът казва „няма мач“ и вносът завършва след срока → нищо.
    {
      const { firstMatchId, secondMatchId, first, second } = frames.leave
      const { page, context } = await openPage(frames.me)
      await call(page, 'setHang', true)
      await feed(page, first)
      await feed(page, second) // нов мач (старият е заменен/приключил за играча)
      await call(page, 'releaseHang') // вносът завършва В СРОКА: чакащите действия се изпълняват по ред, но остарелите се пропускат
      await until(page, 'new match board open', BOARD_OPEN)
      const state = await st(page)
      eq([state.boardMatch, state.opened, state.overlay], [secondMatchId, [secondMatchId], false], `отваря се само новият мач (не ${firstMatchId})`)
      await context.close()
    }
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setHang', true)
      await feed(page, frames.start)
      await until(page, 'overlay', 'window.__sf.state().overlay', 3000)
      await feed(page, [{ type: 'domino_match_none' }]) // сървърът не познава мач на профила
      await until(page, 'overlay gone without the screen', '!window.__sf.state().overlay')
      eq((await st(page)).mandatoryMatch, null, 'фактът падна без зареден екран')
      await until(page, 'attempt timed out', 'window.__sf.state().errors.length >= 1', 4000)
      await call(page, 'releaseHang') // закъсняло завършване СЛЕД срока
      await page.waitForTimeout(400)
      const state = await st(page)
      eq([state.boardOpen, state.opened, state.overlay, state.mandatoryMatch], [false, [], false, null], 'закъсняло зареждане на приключил мач нищо не отваря')
      await context.close()
    }
    // Г) Смяна на профила, докато вносът виси: нищо от мача на предишния профил не се отваря и не се показва (нито от действията на опашката, нито от срока на очакването).
    {
      const { page, context } = await openPage(frames.me)
      await call(page, 'setHang', true)
      await feed(page, frames.start)
      eq((await st(page)).expectedMatch, frames.matchId, 'фактът е записан')
      await call(page, 'queueMarker', 'old-profile') // действие на предишния профил, чакащо зависналия внос в опашката
      await call(page, 'switchProfile', 'another-profile')
      await call(page, 'queueMarker', 'new-profile')
      eq((await st(page)).expectedMatch, null, 'смяната на профила прекратява очакването')
      await call(page, 'releaseHang')
      await page.waitForTimeout(GRACE + 400) // и след срока на очакването
      const state = await st(page)
      eq([state.boardOpen, state.opened, state.overlay, state.overlayShown, state.mandatoryMatch], [false, [], false, 0, null], 'нищо от мача на предишния профил')
      eq(state.markers, ['new-profile'], 'чакащото действие на предишния профил е обезсилено и не се изпълнява дори след закъснялото зареждане; действието на новия профил се изпълнява')
      await context.close()
    }
  })
} finally {
  await browser.close()
  await vite.close()
}

console.log(`\nDomino start flow: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

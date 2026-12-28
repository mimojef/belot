/**
 * checkDominoWinnerWindow — прозорецът „Победа!“ на Домино (28.12.2026): „Вие победихте в играта!“ + „Спечелихте [иконка] X жълтици“ (златист ред с общата иконка за жълтици); сумата е САМО реално изплатената
 * от сървъра (след комисионата); кампанийните единици остават; финансовата логика не е пипана. РЕАЛНИЯТ екран на мача върху изгледи от РЕАЛНИЯ двигател; без сървър и без мрежа. Оснастка: dominoStage7gHarness.
 *
 *  [1] Победител — кратък прозорец (непоказан резултат, `domino_results`): „Вие победихте в играта!“, „Спечелихте 8 000 жълтици“; без „Мачът е приключил“ и „Краен резултат“
 *  [2] Редът е златист (цветът на златото на екрана) и носи общата иконка за жълтици (`/assets/lobby/icon-coin.png`, реално заредена); сумата е с разделител на хилядите
 *  [3] Победител — на самото поле (финално състояние със `prizeAmount`): същият текст и ред, таблото с точките остава; без „Наградата е отразена по сметката ти.“
 *  [4] Без сума от сървъра (безплатен мач, null, липсва, невалидна: 0, отрицателна, дробна, текст) → само „Вие победихте в играта!“, без ред за награда и без изфабрикувана сума
 *  [5] Загубил: никакъв ред за награда (дори ако съобщението носи сума), текстът за загуба е непроменен
 *  [6] Кампанийни единици: редът „+N единици“ остава и стои след наградата
 *  [7] Побира се: телефони 320–412 px, телефон в пейзаж и десктоп — редът е изцяло в картата, без хоризонтално преливане, и за големи суми (1 234 567)
 *  [8] Reconnect: повторено/поискано/възстановено финално състояние запазва сумата; състояние без сума не я изтрива; друг мач не наследява чужда сума
 *
 * Пускане (от корена): npm run check:domino-winner-window
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { buildScenarios, NAMES, type ScenarioMessage } from './dominoBoardScenarios'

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

const PHONE = { deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const
const VIEWPORTS: Record<string, { viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile?: boolean; hasTouch?: boolean }> = {
  'phone-320': { viewport: { width: 320, height: 568 }, ...PHONE },
  'phone-360': { viewport: { width: 360, height: 642 }, ...PHONE },
  'phone-390': { viewport: { width: 390, height: 844 }, ...PHONE },
  'phone-412': { viewport: { width: 412, height: 915 }, ...PHONE },
  'phone-landscape': { viewport: { width: 844, height: 390 }, ...PHONE },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openPage(options: { name?: string; viewer?: string; now: number; credit?: boolean }): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[options.name ?? 'phone-390']! })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoStage7gHarness.html?me=${options.viewer ?? 'ann'}${options.credit === true ? '&credit=1' : ''}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const d = (window as unknown as { __dm: { setProfiles: (entries: unknown) => void; setNow: (value: number) => void } }).__dm
    d.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    d.setNow(now)
  }, { names: NAMES, now: options.now })
  return { page, context, errors }
}
const send = (page: Page, method: 'applyState' | 'applyResults', payload: unknown): Promise<void> =>
  page.evaluate(({ method, payload }) => { (window as unknown as { __dm: Record<string, (value: unknown) => void> }).__dm[method]!(payload) }, { method, payload })
const answerCredit = (page: Page, matchId: string, value: unknown): Promise<void> =>
  page.evaluate(({ matchId, value }) => { (window as unknown as { __dm: { applyCampaignCredit: (id: string, credit: unknown) => void } }).__dm.applyCampaignCredit(matchId, value) }, { matchId, value })
const count = (page: Page, selector: string): Promise<number> => page.locator(selector).count()
const text = (page: Page, selector: string): Promise<string> => page.locator(selector).first().innerText()
const FINISH = '[data-dm-modal="finish"]'
const PRIZE = `${FINISH} [data-dm-prize]`

const wireResult = (matchId: string, winner: string, extra: Record<string, unknown> = {}) => ({ matchId, winnerProfileId: winner, reason: 'target' as const, winnerControlledByBot: false, finishedAt: Date.now(), finalScore: 40, resultDue: true, ...extra })
function finishedWith(message: ScenarioMessage, extra: Record<string, unknown>, cause: 'update' | 'request' | 'recovered' = 'update', revisionShift = 0): ScenarioMessage {
  const copy = JSON.parse(JSON.stringify(message)) as ScenarioMessage & Record<string, unknown>
  copy.cause = cause
  copy.revision += revisionShift
  copy.prevRevision += revisionShift
  if (cause !== 'update') copy.resync = true
  return Object.assign(copy, extra)
}
const credit = (unitsAmount: number) => ({ campaignId: 'camp-1', campaignName: 'Тикви', unitNameSingular: 'тиква', unitNamePlural: 'тикви', unitIconUrl: null, unitsAmount })

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino winner window check\n')

  const scenarios = buildScenarios()
  const finished = scenarios.find((scenario) => scenario.name === 'match-finished')!
  const matchId = finished.message.matchId
  const winnerOfFinished = (finished.message.view as { result: { winnerId: string } }).result.winnerId
  const now = finished.now

  await check('[1] победител (непоказан резултат): „Вие победихте в играта!“ + „Спечелихте 8 000 жълтици“; без „Мачът е приключил“ и „Краен резултат“', async () => {
    const { page, context, errors } = await openPage({ now })
    await send(page, 'applyResults', { type: 'domino_results', results: [wireResult('rW', 'ann', { prizeAmount: 8000 })] })
    await page.waitForSelector(FINISH)
    const body = await text(page, FINISH)
    assert(body.includes('Победа!') && body.includes('Вие победихте в играта!'), body)
    assert(body.includes('Спечелихте') && /8[\s ]000/.test(body) && body.includes('жълтици'), body)
    assert(!body.includes('Мачът е приключил') && !body.includes('Краен резултат'), `the old wording is gone: ${body}`)
    assert((await count(page, PRIZE)) === 1 && (await page.locator(PRIZE).first().getAttribute('data-dm-prize')) === '8000', 'one prize line carrying the real amount')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })

  await check('[2] редът е златист и носи общата иконка за жълтици (реално заредена); сумата е с разделител на хилядите', async () => {
    const { page, context } = await openPage({ now })
    await send(page, 'applyResults', { type: 'domino_results', results: [wireResult('rG', 'ann', { prizeAmount: 22400 })] })
    await page.waitForSelector(PRIZE)
    await page.locator(`${PRIZE} img`).first().evaluate((img) => (img as HTMLImageElement).decode().catch(() => undefined))
    const info = await page.evaluate(() => {
      const prize = document.querySelector('[data-dm-prize]') as HTMLElement
      const amount = prize.querySelector('.dmx-prize-amount') as HTMLElement
      const img = prize.querySelector('img') as HTMLImageElement
      const style = getComputedStyle(amount)
      const rect = img.getBoundingClientRect()
      return { color: style.color, src: img.getAttribute('src'), natural: img.naturalWidth, width: rect.width, height: rect.height, border: getComputedStyle(prize).borderTopColor, text: amount.textContent ?? '' }
    })
    assert(info.color === 'rgb(244, 201, 91)', `the amount is gold, got ${info.color}`)
    assert(info.src === '/assets/lobby/icon-coin.png', `the shared coin icon, got ${info.src}`)
    assert(info.natural > 0 && info.width >= 18 && info.height >= 18, `the coin icon is loaded and visible: ${JSON.stringify({ n: info.natural, w: info.width, h: info.height })}`)
    assert(/22[\s ]400/.test(info.text) && info.text.includes('жълтици'), `the amount: "${info.text}"`)
    assert(info.border.startsWith('rgba(244, 201, 91'), `the frame is gold, got ${info.border}`)
    await context.close()
  })

  await check('[3] победител на самото поле (финално състояние със prizeAmount): същият текст и ред, таблото остава; без „Наградата е отразена по сметката ти.“', async () => {
    const { page, context } = await openPage({ now, viewer: winnerOfFinished })
    await send(page, 'applyState', finishedWith(finished.message, { prizeAmount: 22400 }))
    await page.waitForSelector(FINISH)
    const body = await text(page, FINISH)
    assert(body.includes('Победа!') && body.includes('Вие победихте в играта!') && /22[\s ]400/.test(body) && body.includes('Спечелихте'), body)
    assert(!body.includes('Наградата е отразена по сметката ти.'), body)
    assert((await count(page, `${FINISH} .dmx-table`)) === 1 && body.includes('Към лобито'), 'the standings table and the button remain')
    assert((await page.locator(PRIZE).first().getAttribute('data-dm-prize')) === '22400', 'the real amount')
    await context.close()
  })

  await check('[4] без сума от сървъра (null, липсва, 0, отрицателна, дробна, текст) → само „Вие победихте в играта!“, без ред за награда', async () => {
    for (const value of [null, undefined, 0, -5, 12.5, '8000', Number.NaN]) {
      const { page, context } = await openPage({ now })
      await send(page, 'applyResults', { type: 'domino_results', results: [wireResult('rN', 'ann', value === undefined ? {} : { prizeAmount: value })] })
      await page.waitForSelector(FINISH)
      const body = await text(page, FINISH)
      assert(body.includes('Вие победихте в играта!') && !body.includes('Спечелихте') && (await count(page, PRIZE)) === 0, `${String(value)}: ${body}`)
      await context.close()
    }
    const live = await openPage({ now, viewer: winnerOfFinished })
    await send(live.page, 'applyState', finishedWith(finished.message, {}))
    await live.page.waitForSelector(FINISH)
    assert((await count(live.page, PRIZE)) === 0 && (await text(live.page, FINISH)).includes('Вие победихте в играта!'), 'a finished state without the amount shows no prize')
    await live.context.close()
  })

  await check('[5] загубил: никакъв ред за награда (дори ако съобщението носи сума); текстът за загуба е непроменен', async () => {
    const { page, context } = await openPage({ now })
    await send(page, 'applyResults', { type: 'domino_results', results: [wireResult('rL', 'bob', { prizeAmount: 8000, finalScore: 33 })] })
    await page.waitForSelector(FINISH)
    const body = await text(page, FINISH)
    assert(body.includes('Загуба') && body.includes('Победител: Борис') && body.includes('Краен резултат: 33'), body)
    assert(!body.includes('Спечелихте') && (await count(page, PRIZE)) === 0, `no prize for the loser: ${body}`)
    await context.close()
    const loserId = Object.keys(NAMES).find((id) => id !== winnerOfFinished)!
    const live = await openPage({ now, viewer: loserId })
    await send(live.page, 'applyState', finishedWith(finished.message, { prizeAmount: 22400 }))
    await live.page.waitForSelector(FINISH)
    const liveBody = await text(live.page, FINISH)
    assert(liveBody.includes('Загуба') && !liveBody.includes('Спечелихте') && (await count(live.page, PRIZE)) === 0, liveBody)
    await live.context.close()
  })

  await check('[6] кампанийни единици: редът „+N единици“ остава и стои след наградата', async () => {
    const { page, context } = await openPage({ now, viewer: winnerOfFinished, credit: true })
    await send(page, 'applyState', finishedWith(finished.message, { prizeAmount: 8000 }))
    await page.waitForSelector(PRIZE)
    await answerCredit(page, matchId, credit(3))
    await page.waitForSelector(`${FINISH} [data-dm-campaign-unit-line]`)
    const order = await page.evaluate(() => {
      const prize = document.querySelector('[data-dm-modal="finish"] [data-dm-prize]')!
      const campaign = document.querySelector('[data-dm-modal="finish"] [data-dm-campaign-unit-line]')!
      return { campaignAfterPrize: Boolean(prize.compareDocumentPosition(campaign) & Node.DOCUMENT_POSITION_FOLLOWING), campaign: campaign.textContent ?? '' }
    })
    assert(order.campaignAfterPrize && order.campaign.includes('+3 тикви'), JSON.stringify(order))
    await context.close()
  })

  await check('[7] побира се: телефони 320–412 px, пейзаж и десктоп — редът е в картата, без хоризонтално преливане, и за голяма сума', async () => {
    for (const name of Object.keys(VIEWPORTS)) {
      for (const amount of [8000, 1_234_567]) {
        const { page, context } = await openPage({ name, now })
        await send(page, 'applyResults', { type: 'domino_results', results: [wireResult('rF', 'ann', { prizeAmount: amount })] })
        await page.waitForSelector(PRIZE)
        const fit = await page.evaluate(() => {
          const card = document.querySelector('[data-dm-modal="finish"] .dmx-card') as HTMLElement
          const prize = document.querySelector('[data-dm-prize]') as HTMLElement
          const amountEl = prize.querySelector('.dmx-prize-amount') as HTMLElement
          const c = card.getBoundingClientRect()
          const p = prize.getBoundingClientRect()
          const a = amountEl.getBoundingClientRect()
          return { cardScroll: card.scrollWidth - card.clientWidth, inCard: p.left >= c.left - 0.5 && p.right <= c.right + 0.5, amountInPrize: a.left >= p.left - 0.5 && a.right <= p.right + 0.5, amountH: a.height, vw: window.innerWidth, cardRight: c.right, docScroll: document.documentElement.scrollWidth - window.innerWidth }
        })
        assert(fit.cardScroll <= 1 && fit.inCard && fit.amountInPrize && fit.cardRight <= fit.vw + 0.5 && fit.docScroll <= 1, `${name} ${amount}: ${JSON.stringify(fit)}`)
        await context.close()
      }
    }
  })

  await check('[8] reconnect: повторено/поискано/възстановено финално състояние запазва сумата; състояние без сума не я изтрива; друг мач не наследява чужда сума', async () => {
    const { page, context } = await openPage({ now, viewer: winnerOfFinished })
    await send(page, 'applyState', finishedWith(finished.message, { prizeAmount: 22400 }))
    await page.waitForSelector(PRIZE)
    for (const [cause, extra] of [['update', { prizeAmount: 22400 }], ['request', { prizeAmount: 22400 }], ['recovered', {}], ['request', {}]] as const) {
      await send(page, 'applyState', finishedWith(finished.message, extra, cause, 1))
      assert((await page.locator(PRIZE).first().getAttribute('data-dm-prize')) === '22400', `${cause}${Object.keys(extra).length === 0 ? ' without the amount' : ''}: the amount stays`)
    }
    await context.close()
    // Нов екран, отворен директно върху финално състояние без сума: няма ред (нищо наследено).
    const fresh = await openPage({ now, viewer: winnerOfFinished })
    await send(fresh.page, 'applyState', finishedWith(finished.message, {}, 'request'))
    await fresh.page.waitForSelector(FINISH)
    assert((await count(fresh.page, PRIZE)) === 0, 'a screen opened on a state without the amount shows none')
    await fresh.context.close()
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

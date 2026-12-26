/**
 * checkDominoCampaignCreditClientStage9B — Етап 9Б (допълнение) на Домино: спечелените кампанийни единици в прозореца „Победа!“/„Загуба“ — РЕАЛНИЯТ екран на мача върху изгледи от РЕАЛНИЯ двигател;
 * без сървър и без мрежа (всяка заявка към сървъра се записва; „сървърът“ е тестът). Оснастка: scripts/fixtures/dominoStage7gHarness (с `?credit=1`).
 *
 *  [1] победа: заявка веднъж за мача; без ред, докато няма отговор; отговорът добавя „+N единици“ (мн./ед. число, иконка) към „Победа!“, без да променя останалото
 *  [2] невалидно/чуждо: отговор за друг мач, null и невалидни стойности (0, отрицателно, дробно) не показват нищо
 *  [3] ограничени повторни опити: втора заявка след ~1,5 s; след получена награда повече заявки няма
 *  [4] загуба: редът се показва и при загуба (правило „Всички участници“), „Победител: …“ остава
 *  [5] непоказан резултат след повторно влизане (кратък прозорец): заявка за същия мач и ред в него
 *  [6] „Към лобито“: таймерът спира (без нови заявки), закъснял отговор не чупи нищо
 *  [7] без заявката в оснасткáта (досегашният път): няма заявка и няма ред
 *  [8] свързване (статично): main.ts праща общото съобщение с gameKind „domino“ и предава отговора на екрана; клиентският и сървърният протокол познават „domino“
 *
 * Пускане (от корена): npx tsx scripts/checkDominoCampaignCreditClientStage9B.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildScenarios, messageFor, NAMES, type Scenario, type ScenarioMessage } from './dominoBoardScenarios'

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

type Credit = { campaignId: string; campaignName: string; unitNameSingular: string; unitNamePlural: string; unitIconUrl: string | null; unitsAmount: number }
const credit = (unitsAmount: number, extra: Partial<Credit> = {}): Credit => ({ campaignId: 'camp-1', campaignName: 'Тикви', unitNameSingular: 'тиква', unitNamePlural: 'тикви', unitIconUrl: null, unitsAmount, ...extra })

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openPage(options: { viewer?: string; now?: number; credit?: boolean } = {}): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...MOBILE })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoStage7gHarness.html?me=${options.viewer ?? 'ann'}${options.credit === false ? '' : '&credit=1'}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const d = (window as unknown as { __dm: { setProfiles: (entries: unknown) => void; setNow: (value: number) => void } }).__dm
    d.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    d.setNow(now)
  }, { names: NAMES, now: options.now ?? Date.now() })
  return { page, context, errors }
}
const send = (page: Page, method: 'applyState' | 'applyResults', payload: unknown): Promise<void> =>
  page.evaluate(({ method, payload }) => { (window as unknown as { __dm: Record<string, (value: unknown) => void> }).__dm[method]!(payload) }, { method, payload })
const answer = (page: Page, matchId: string, value: unknown): Promise<void> =>
  page.evaluate(({ matchId, value }) => { (window as unknown as { __dm: { applyCampaignCredit: (id: string, credit: unknown) => void } }).__dm.applyCampaignCredit(matchId, value) }, { matchId, value })
const creditRequests = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as unknown as { __dm: { creditRequests: string[] } }).__dm.creditRequests])
const closes = (page: Page): Promise<Array<{ reason: string; matchId: string }>> => page.evaluate(() => (window as unknown as { __dm: { closes: Array<{ reason: string; matchId: string }> } }).__dm.closes.map((entry) => ({ ...entry })))
const count = (page: Page, selector: string): Promise<number> => page.locator(selector).count()
const text = (page: Page, selector: string): Promise<string> => page.locator(selector).first().innerText()
const lineSelector = '[data-dm-modal="finish"] [data-dm-campaign-unit-line]'

function asUpdate(message: ScenarioMessage): ScenarioMessage {
  const copy = JSON.parse(JSON.stringify(message)) as ScenarioMessage
  copy.cause = 'update'
  return copy
}
const dueResult = (matchId: string, winner: string, finalScore: number | null) => ({ matchId, winnerProfileId: winner, reason: 'target' as const, winnerControlledByBot: false, finishedAt: Date.now(), finalScore, resultDue: true })

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino stage 9B (campaign units in the match-end window) browser check\n')

  const scenarios = buildScenarios()
  const finished: Scenario = scenarios.find((scenario) => scenario.name === 'match-finished')!
  const matchId = finished.message.matchId

  await check('[1] победа: заявка веднъж за мача; без ред до отговора; отговорът добавя „+N единици“ (мн./ед. число, иконка), останалото не се променя', async () => {
    const { page, context, errors } = await openPage({ now: finished.now })
    await send(page, 'applyState', asUpdate(finished.message))
    await page.waitForSelector('[data-dm-modal="finish"]')
    eq(await creditRequests(page), [matchId], 'exactly one request, for this match')
    eq(await count(page, lineSelector), 0, 'no line before the answer')
    const before = await text(page, '[data-dm-modal="finish"]')
    assert(before.includes('Победа!') && before.includes('Наградата е отразена по сметката ти.'), before)
    await answer(page, matchId, credit(3))
    await page.waitForSelector(lineSelector)
    eq(await page.locator(lineSelector).first().getAttribute('data-dm-campaign-unit-line'), '3', 'the line carries the amount')
    assert((await text(page, lineSelector)).includes('+3 тикви'), `plural: ${await text(page, lineSelector)}`)
    const after = await text(page, '[data-dm-modal="finish"]')
    assert(after.includes('Победа!') && after.includes('Наградата е отразена по сметката ти.') && after.includes('Към лобито'), 'the rest of the window is unchanged')
    // Единствено число и иконка (при повторно прерисуване със същите данни — един ред).
    await answer(page, matchId, credit(1, { unitIconUrl: '/icons/pumpkin.png' }))
    await page.waitForSelector(`${lineSelector}[data-dm-campaign-unit-line="1"]`)
    assert((await text(page, lineSelector)).includes('+1 тиква'), 'singular')
    eq(await count(page, '[data-dm-modal="finish"] [data-dm-campaign-unit-line] img'), 1, 'the unit icon is shown')
    eq(await count(page, lineSelector), 1, 'one line only')
    eq(errors, [], 'no page errors')
    await context.close()
  })

  await check('[2] невалидно/чуждо: друг мач, null и невалидни стойности не показват нищо', async () => {
    const { page, context, errors } = await openPage({ now: finished.now })
    await send(page, 'applyState', asUpdate(finished.message))
    await page.waitForSelector('[data-dm-modal="finish"]')
    await answer(page, 'another-match', credit(5))
    await answer(page, matchId, null)
    for (const bad of [0, -2, 1.5]) await answer(page, matchId, credit(bad))
    await page.waitForTimeout(150)
    eq(await count(page, lineSelector), 0, 'nothing is shown')
    eq(errors, [], 'no page errors')
    await context.close()
  })

  await check('[3] ограничени повторни опити: втора заявка след ~1,5 s; след получена награда повече заявки няма', async () => {
    const { page, context } = await openPage({ now: finished.now })
    await send(page, 'applyState', asUpdate(finished.message))
    await page.waitForSelector('[data-dm-modal="finish"]')
    eq((await creditRequests(page)).length, 1, 'one request at the start')
    await page.waitForFunction(() => (window as unknown as { __dm: { creditRequests: string[] } }).__dm.creditRequests.length >= 2, undefined, { timeout: 4000 })
    eq(await creditRequests(page), [matchId, matchId], 'the retry asks for the same match')
    await answer(page, matchId, credit(2))
    await page.waitForSelector(lineSelector)
    await page.waitForTimeout(3600) // повече от следващия интервал (3 s): таймерът е спрян
    eq((await creditRequests(page)).length, 2, 'no further requests after the reward arrived')
    await context.close()
  })

  await check('[4] загуба: редът се показва и при загуба („Всички участници“); „Победител: …“ остава', async () => {
    const message = asUpdate(messageFor(finished.table, 'bob'))
    const { page, context } = await openPage({ viewer: 'bob', now: finished.now })
    await send(page, 'applyState', message)
    await page.waitForSelector('[data-dm-modal="finish"]')
    eq(await creditRequests(page), [matchId], 'a request for the loser too')
    await answer(page, matchId, credit(2))
    await page.waitForSelector(lineSelector)
    const body = await text(page, '[data-dm-modal="finish"]')
    assert(body.includes('Загуба') && body.includes('Победител: Анна') && body.includes('+2 тикви') && !body.includes('Победа!'), body)
    await context.close()
  })

  await check('[5] непоказан резултат след повторно влизане (кратък прозорец): заявка за същия мач и ред в него', async () => {
    const { page, context } = await openPage({ now: finished.now })
    await send(page, 'applyResults', { type: 'domino_results', results: [dueResult('r-stand', 'ann', 40)] })
    await page.waitForSelector('[data-dm-modal="finish"]')
    eq(await creditRequests(page), ['r-stand'], 'the request goes out for the stored result')
    await answer(page, 'r-stand', credit(4, { unitNamePlural: 'тикви' }))
    await page.waitForSelector(lineSelector)
    assert((await text(page, lineSelector)).includes('+4 тикви'), 'the line is in the short window')
    await context.close()
  })

  await check('[6] „Към лобито“: таймерът спира (без нови заявки), закъснял отговор не чупи нищо', async () => {
    const { page, context, errors } = await openPage({ now: finished.now })
    await send(page, 'applyState', asUpdate(finished.message))
    await page.waitForSelector('[data-dm-finish]')
    eq((await creditRequests(page)).length, 1)
    await page.click('[data-dm-finish]')
    eq((await closes(page)).map((entry) => entry.reason), ['finished'], 'closed as finished')
    await page.waitForTimeout(1900) // над първия интервал (1,5 s)
    eq((await creditRequests(page)).length, 1, 'the retry timer was cleared with the screen')
    await answer(page, matchId, credit(3))
    await page.waitForTimeout(100)
    eq(await count(page, lineSelector), 0, 'a late answer is ignored')
    eq(errors, [], 'no page errors')
    await context.close()
  })

  await check('[7] без заявката в оснасткáта (досегашният път): няма заявка и няма ред', async () => {
    const { page, context, errors } = await openPage({ now: finished.now, credit: false })
    await send(page, 'applyState', asUpdate(finished.message))
    await page.waitForSelector('[data-dm-modal="finish"]')
    eq(await creditRequests(page), [], 'no request without the dependency')
    await answer(page, matchId, credit(3))
    await page.waitForTimeout(100)
    eq(await count(page, lineSelector), 0, 'no line')
    eq(errors, [], 'no page errors')
    await context.close()
  })

  await check('[8] свързване (статично): общото съобщение с gameKind „domino“; отговорът отива към екрана; протоколите познават „domino“', async () => {
    const read = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
    const main = read('src/main.ts')
    assert(/client\.requestCampaignMatchCredit\('domino', matchId\)/.test(main), 'main.ts requests the credit for a Domino match')
    assert(/message\.type === 'campaign_match_credit_result'\) dominoMatchScreenRef\?\.applyCampaignCredit\(message\.roomId, message\.credit\)/.test(main), 'main.ts hands the answer to the screen (without swallowing it)')
    const network = read('src/app/network/createGameServerClient.ts')
    assert((network.match(/'belot' \| 'ludo' \| 'svara' \| 'domino'/g) ?? []).length === 3, 'the client protocol knows the Domino game kind (message type + two signatures)')
    const server = read('server/src/protocol/parseClientMessage.ts')
    assert(/parsed\.gameKind === 'domino'/.test(server) && /gameKind: 'belot' \| 'ludo' \| 'svara' \| 'domino'/.test(read('server/src/protocol/messageTypes.ts')), 'the server protocol accepts it')
    const index = read('server/src/index.ts')
    assert(/campaignGameSourceTypeOfGameKind\(message\.gameKind\)/.test(index) && /gameKind === 'domino' \? 'domino_win'/.test(read('server/src/campaigns/campaignCreditStore.ts')), 'the handler maps the game kind to the domino_win ledger kind through the shared mapping')
    const screen = read('src/app/games/domino/board/createDominoMatchScreen.ts')
    assert(/campaignLineHtml\(v\.matchId\)/.test(screen) && /campaignLineHtml\(result\.matchId\)/.test(screen), 'both result windows render the line')
    assert(/clearCampaignCreditTimer\(\)\s*\n\s*campaignCreditState = null/.test(screen), 'destroy() stops the timer and forgets the match')
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino stage 9B campaign credit (client): ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

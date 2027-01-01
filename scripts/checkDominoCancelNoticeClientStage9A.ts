/**
 * checkDominoCancelNoticeClientStage9A — Етап 9А на Домино: ТРАЙНОТО известие за анулиран мач в клиента — РЕАЛНИЯТ екран на мача и РЕАЛНИЯТ помощник за задължително връщане в реален браузър (Vite + Playwright)
 * върху състояние от РЕАЛНИЯ двигател; без сървър (всичко изпратено/извикано се записва, „сървърът“ е тестът). Оснастката е на 7Г (`scripts/fixtures/dominoStage7gHarness`).
 *
 *  [1] отворено поле: известието със сума от сървъра → „Мачът е анулиран“ с реално върнатата сума; прозорецът за връщане отпада; балансът се опреснява; „Към лобито“ потвърждава известието към сървъра (веднъж)
 *  [2] безплатен мач: без сума („безплатен“)
 *  [3] изводът от „не е намерен“ остава резервен: общият прозорец се допълва със сумата, когато сървърът потвърди (един прозорец, не два); при заподозрян липсващ мач се иска известие от сървъра
 *  [4] без отворено поле (повторно влизане, друго устройство): кратък прозорец; опашка един по един; дубликати и вече потвърдени не се показват; потвърждава се всяко; резултатите — преди известията
 *  [5] прозорецът „Върни се в играта“ за анулирания мач отпада и мачът не се отваря
 *  [6] свързване (статично): main.ts праща потвърждението и заявката, предава известията на екрана; мрежовият слой знае съобщенията
 *
 * Пускане (от корена): npx tsx scripts/checkDominoCancelNoticeClientStage9A.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { messageFor, NAMES, type ScenarioMessage } from './dominoBoardScenarios'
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

type Dm = {
  closes: Array<{ reason: string; matchId: string }>
  requests: string[]
  settled: Array<string | null>
  cancelAcks: string[]
  walletRefreshes: () => number
  resultsRequests: () => number
  cancelRequests: () => number
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''

async function openPage(options: { viewer?: string; now?: number } = {}): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...MOBILE })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoStage7gHarness.html?me=${options.viewer ?? 'ann'}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const d = (window as unknown as { __dm: { setProfiles: (entries: unknown) => void; setNow: (value: number) => void } }).__dm
    d.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    d.setNow(now)
  }, { names: NAMES, now: options.now ?? Date.now() })
  return { page, context, errors }
}
const send = (page: Page, method: 'applyState' | 'applyActiveMatch' | 'applyMatchGone' | 'applyResults' | 'applyCancellations', payload: unknown): Promise<void> =>
  page.evaluate(({ method, payload }) => { (window as unknown as { __dm: Record<string, (value: unknown) => void> }).__dm[method]!(payload) }, { method, payload })
const dm = <T>(page: Page, read: (d: Dm) => T): Promise<T> => page.evaluate((source) => (new Function('d', `return (${source})(d)`))((window as unknown as { __dm: Dm }).__dm), read.toString()) as Promise<T>
const count = (page: Page, selector: string): Promise<number> => page.locator(selector).count()
const text = (page: Page, selector: string): Promise<string> => page.locator(selector).first().innerText()
const formatted = (page: Page, value: number): Promise<string> => page.evaluate((amount) => new Intl.NumberFormat('bg-BG', { useGrouping: 'always' }).format(amount), value)

type Sequence = { matchId: string; round1: ScenarioMessage; now: number }
/** Един мач на реалния двигател, заснет с ходещ играч (рунд в ход). */
function buildSequence(): Sequence {
  for (let seed = 1; seed < 400; seed += 1) {
    const table = new Table(2, seed, { matchId: `n9-seq-${seed}`, turnSeconds: 30, targetScore: 90 })
    try {
      messageFor(table, 'ann')
      if (!table.until((s) => humanOnTurn(s) && s.round.currentPlayerId === 'ann' && s.round.chain.tiles.length >= 2)) continue
      const round1 = messageFor(table, 'ann')
      const now = table.state.timing !== null ? table.state.timing.startedAt + 4000 : table.state.updatedAt
      return { matchId: table.state.matchId, round1, now }
    } catch { /* следващият seed */ }
  }
  throw new Error('no seed gives a running match')
}
const notice = (matchId: string, refunded: boolean, amount: number) => ({ matchId, cancelledAt: 1_800_000_000_000, refunded, amount })
const batch = (...items: Array<ReturnType<typeof notice>>) => ({ type: 'domino_cancellations', cancellations: items })
const dueResult = (matchId: string, winner: string, finalScore: number | null) => ({ matchId, winnerProfileId: winner, reason: 'target' as const, winnerControlledByBot: false, finishedAt: Date.now(), finalScore, resultDue: true })

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino stage 9A (durable cancellation notice) client browser check\n')
  const seq = buildSequence()

  await check('[1] отворено поле: известие със сума → „Мачът е анулиран“ с реално върнатата сума; прозорецът за връщане отпада; баланс; „Към лобито“ потвърждава (веднъж)', async () => {
    const { page, context, errors } = await openPage({ now: seq.now })
    await send(page, 'applyState', { ...seq.round1, cause: 'request' })
    await page.waitForSelector('[data-dm-hand]')
    const walletBefore = await dm(page, (d) => d.walletRefreshes())
    await send(page, 'applyCancellations', batch(notice(seq.matchId, true, 5000)))
    await page.waitForSelector('[data-dm-modal="annulled"]')
    const body = await text(page, '[data-dm-modal="annulled"]')
    const amount = await formatted(page, 5000)
    assert(body.includes('Мачът е анулиран') && body.includes('Входът ти е върнат') && body.includes(amount), `${body} / ${amount}`)
    eq(await text(page, '[data-dm-refund-amount]'), amount, 'the exact refunded amount from the server')
    assert((await dm(page, (d) => d.walletRefreshes())) > walletBefore, 'the balance refresh starts at once')
    eq((await dm(page, (d) => d.settled)).includes(seq.matchId), true, 'settled for the cancelled match')
    eq(await dm(page, (d) => d.cancelAcks.length), 0, 'not acknowledged before the player closes the window')
    await send(page, 'applyCancellations', batch(notice(seq.matchId, true, 5000)))
    eq(await count(page, '[data-dm-modal="annulled"]'), 1, 'a repeated delivery does not duplicate the window')
    await page.click('[data-dm-annulled-close]')
    eq(await dm(page, (d) => d.cancelAcks), [seq.matchId], 'acknowledged exactly once, by match')
    eq((await dm(page, (d) => d.closes)).map((entry) => `${entry.reason}:${entry.matchId}`), [`closed:${seq.matchId}`], 'closes to the lobby')
    eq(await count(page, '[data-domino-match]'), 0, 'board removed')
    await send(page, 'applyCancellations', batch(notice(seq.matchId, true, 5000)))
    eq(await count(page, '[data-dm-modal="annulled"]'), 0, 'an acknowledged notice is not shown again')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
  })

  await check('[2] безплатен мач: известие без сума', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyState', { ...seq.round1, cause: 'request' })
    await page.waitForSelector('[data-dm-hand]')
    await send(page, 'applyCancellations', batch(notice(seq.matchId, false, 0)))
    await page.waitForSelector('[data-dm-modal="annulled"]')
    const body = await text(page, '[data-dm-modal="annulled"]')
    assert(body.includes('безплатен') && !body.includes('върнат по сметката'), body)
    eq(await count(page, '[data-dm-refund-amount]'), 0, 'no amount element')
    await context.close()
  })

  await check('[3] изводът от „не е намерен“ е резервен: заявява се известие от сървъра; общият прозорец се допълва със сумата (един прозорец)', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyState', { ...seq.round1, cause: 'request' })
    await page.waitForSelector('[data-dm-hand]')
    await send(page, 'applyMatchGone', { matchId: seq.matchId, code: 'match_not_found' })
    eq([await dm(page, (d) => d.resultsRequests()), await dm(page, (d) => d.cancelRequests())], [1, 1], 'both the results and the server notice are requested')
    await send(page, 'applyResults', { type: 'domino_results', results: [] })
    await page.waitForSelector('[data-dm-modal="annulled"]')
    assert((await text(page, '[data-dm-modal="annulled"]')).includes('Ако е имало вход'), 'the generic fallback text first')
    await send(page, 'applyCancellations', batch(notice(seq.matchId, true, 8000)))
    eq(await count(page, '[data-dm-modal="annulled"]'), 1, 'one window, upgraded in place')
    eq(await text(page, '[data-dm-refund-amount]'), await formatted(page, 8000), 'now with the real amount')
    await page.click('[data-dm-annulled-close]')
    eq(await dm(page, (d) => d.cancelAcks), [seq.matchId], 'the server notice is acknowledged')
    await context.close()
    // Изводът без известие на сървъра (резервният път) не потвърждава нищо.
    const bare = await openPage({ now: seq.now })
    await send(bare.page, 'applyState', { ...seq.round1, cause: 'request' })
    await bare.page.waitForSelector('[data-dm-hand]')
    await send(bare.page, 'applyMatchGone', { matchId: seq.matchId, code: 'match_not_found' })
    await send(bare.page, 'applyResults', { type: 'domino_results', results: [] })
    await bare.page.waitForSelector('[data-dm-modal="annulled"]')
    await bare.page.click('[data-dm-annulled-close]')
    eq(await dm(bare.page, (d) => d.cancelAcks), [], 'nothing to acknowledge without a server notice')
    await bare.context.close()
  })

  await check('[4] без отворено поле: кратък прозорец; опашка един по един; дубликати и потвърдени не се показват; всяко се потвърждава; резултатите са преди известията', async () => {
    const { page, context, errors } = await openPage({ now: seq.now })
    const walletBefore = await dm(page, (d) => d.walletRefreshes())
    await send(page, 'applyCancellations', batch(notice('m-a', true, 5000), notice('m-b', false, 0), notice('m-a', true, 5000)))
    await page.waitForSelector('[data-dm-modal="annulled"]')
    assert((await dm(page, (d) => d.walletRefreshes())) > walletBefore, 'the balance refresh starts')
    eq(await count(page, '[data-dm-modal="annulled"]'), 1, 'one window at a time')
    assert((await text(page, '[data-dm-modal="annulled"]')).includes(await formatted(page, 5000)), 'the first notice is shown first')
    eq(await count(page, '[data-dm-annulled-close]'), 0, 'standalone: its own close button (no board to return to)')
    await page.click('[data-dm-cancel-close]')
    eq(await dm(page, (d) => d.cancelAcks), ['m-a'])
    await page.waitForSelector('[data-dm-modal="annulled"]')
    assert((await text(page, '[data-dm-modal="annulled"]')).includes('безплатен'), 'the second notice follows')
    await send(page, 'applyCancellations', batch(notice('m-a', true, 5000))) // повторно доставяне на потвърдено
    eq(await count(page, '[data-dm-modal="annulled"]'), 1, 'still only the second one')
    await page.click('[data-dm-cancel-close]')
    eq(await dm(page, (d) => d.cancelAcks), ['m-a', 'm-b'], 'each notice is acknowledged by match')
    eq(await count(page, '[data-domino-match]'), 0, 'nothing left on the screen')
    eq((await dm(page, (d) => d.closes)).map((entry) => entry.reason), ['closed', 'closed'], 'no navigation (the player is not in a match)')
    assert(errors.length === 0, errors.join(' | '))
    await context.close()
    // Резултатите — преди известията.
    const mixed = await openPage({ now: seq.now })
    await send(mixed.page, 'applyCancellations', batch(notice('m-c', true, 5000)))
    await mixed.page.waitForSelector('[data-dm-modal="annulled"]')
    await send(mixed.page, 'applyResults', { type: 'domino_results', results: [dueResult('m-r', 'bob', 61)] })
    await mixed.page.click('[data-dm-cancel-close]')
    await mixed.page.waitForSelector('[data-dm-modal="finish"]')
    assert((await text(mixed.page, '[data-dm-modal="finish"]')).includes('Загуба'), 'the queued result follows the closed notice')
    await mixed.context.close()
    const resultsFirst = await openPage({ now: seq.now })
    await send(resultsFirst.page, 'applyResults', { type: 'domino_results', results: [dueResult('m-r2', 'bob', 61)] })
    await resultsFirst.page.waitForSelector('[data-dm-modal="finish"]')
    await send(resultsFirst.page, 'applyCancellations', batch(notice('m-d', true, 5000)))
    eq(await count(resultsFirst.page, '[data-dm-modal="annulled"]'), 0, 'the notice waits behind the shown result')
    await resultsFirst.page.click('[data-dm-finish]')
    await resultsFirst.page.waitForSelector('[data-dm-modal="annulled"]')
    await resultsFirst.context.close()
  })

  await check('[5] прозорецът „Върни се в играта“ за анулирания мач отпада и мачът не се отваря', async () => {
    const { page, context } = await openPage({ now: seq.now })
    await send(page, 'applyActiveMatch', { type: 'domino_active_match', matchId: seq.matchId, botControlled: false, phase: 'round-active' })
    await send(page, 'applyCancellations', batch(notice(seq.matchId, true, 5000)))
    await page.waitForSelector('[data-dm-modal="annulled"]')
    assert((await dm(page, (d) => d.settled)).includes(seq.matchId), 'the mandatory-return window was settled by the cancellation')
    // Закъснял „активен мач“ или състояние за същия мач не го отваря наново (затворен е).
    await page.click('[data-dm-cancel-close]')
    await send(page, 'applyState', { ...seq.round1, cause: 'request' })
    eq(await count(page, '[data-dm-hand]'), 0, 'the cancelled match does not reopen on a late state')
    await context.close()
  })

  await check('[6] свързване (статично): main.ts праща потвърждението и заявката и предава известията на екрана; мрежовият слой знае съобщенията; прозорецът е един и същ с досегашния', async () => {
    const main = readFileSync(join(process.cwd(), 'src/main.ts'), 'utf8')
    assert(main.includes('acknowledgeCancellation: (matchId) => { if (client.isConnected()) client.acknowledgeDominoCancellation(matchId) }'), 'main.ts acknowledges the notice')
    assert(main.includes('requestCancellations: () => { if (client.isConnected()) client.requestDominoCancellations() }'), 'main.ts requests the notices')
    assert(/onCancellations: \(message\) => \{[\s\S]{0,420}void withDominoMatchScreen\(\(screen\) => screen\.applyCancellations\(message\)\)/.test(main), 'main.ts hands the notices to the screen')
    const client = readFileSync(join(process.cwd(), 'src/app/network/createGameServerClient.ts'), 'utf8')
    for (const needle of ["'domino_cancellations'", "'domino_cancellation_acknowledged'", "type: 'request_domino_cancellations'", "type: 'acknowledge_domino_cancellation'"]) assert(client.includes(needle), `network layer: ${needle}`)
    const reconnect = readFileSync(join(process.cwd(), 'src/app/network/reconnect/dominoReconnect.ts'), 'utf8')
    assert(reconnect.includes("case 'domino_cancellations':") && reconnect.includes('deps.onCancellations'), 'the reconnect adapter forwards the notice and stops following the cancelled match')
    const screen = readFileSync(join(process.cwd(), 'src/app/games/domino/board/createDominoMatchScreen.ts'), 'utf8')
    assert(!/refunded\s*\?[^:]*\*|amount\s*[*+/-]\s*\d/.test(screen.slice(screen.indexOf('function cancellationHtml'), screen.indexOf('function cancellationHtml') + 900)), 'the client computes nothing: the amount is the server value')
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino stage 9A client: ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

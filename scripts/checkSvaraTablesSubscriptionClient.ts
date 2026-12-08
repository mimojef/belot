/**
 * checkSvaraTablesSubscriptionClient.ts — Етап 6Б6Б: жизненият цикъл на
 * абонамента за лобито на „Свара“ в клиента. РЕАЛНИЯТ createLobbyFlowController
 * + DOM (Vite + Playwright), без backend: WS съобщенията минават през
 * controller.handleServerMessage (същият път като main.ts), навигацията — през
 * popstate (Назад/Напред), страницата на Свара се монтира реално.
 *
 *  [1] Стар сървър (без connected.svaraWaitingTablesCount): пълният списък
 *      веднъж на връзка, никога брояч — и след навигация.
 *  [2] Нов сървър: първоначално свързване в лобито → само брояч; значката от
 *      svara_waiting_tables_count (и от списъка).
 *  [3] Навигация лоби → Свара → лоби: пълен списък при монтиране; брояч едва
 *      след отложеното освобождаване (не веднага).
 *  [4] Бързо излизане и връщане / принудителен remount → без отписване.
 *  [5] svara_table_left на страницата → пълен списък, без брояч.
 *  [6] Автоматично отваряне на започнал собствен мач от лобито → пълен списък.
 *  [7] Reconnect: прекъсване по време на отложеното освобождаване → без
 *      закъсняло отписване; нова връзка в лобито → брояч; на страницата → списък.
 *  [8] Нов сървър → стар сървър (обновяване/връщане на версия) → старото поведение.
 *  [9] Без достъп → никакъв абонамент.
 *  [10] Възстановен достъп (опреснена сесия): точно една нова заявка в текущия
 *       режим; без преход — нищо; смяна на профила; стар сървър — списъкът.
 *
 * Пускане (от корена): npx tsx scripts/checkSvaraTablesSubscriptionClient.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) }
  catch (err) { failed++; console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }
const freePort = () => new Promise<number>((resolve, reject) => {
  const srv = createNetServer(); srv.once('error', reject)
  srv.listen(0, '127.0.0.1', () => { const a = srv.address(); if (a === null || typeof a === 'string') return reject(new Error('port')); srv.close(() => resolve(a.port)) })
})
const RELEASE_MS = 2000 // SVARA_TABLES_LIST_RELEASE_DELAY_MS
const FULL = 'onSvaraTablesOpen'
const COUNT = 'onSvaraWaitingTablesCountSubscribe'

let vite: ViteDevServer | null = null
let browser: Browser | null = null
try {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  const open = async (query: string): Promise<{ page: Page; errors: string[] }> => {
    const context = await browser!.newContext({ baseURL: `http://127.0.0.1:${port}`, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 })
    await context.addInitScript({ content: 'window.__name = (f) => f' })
    await context.route('**/api/games/svara/access', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      ok: true, access: 'granted', creationOptions: { entryPercent: 1, entries: [{ entryFee: 5000, startingChips: 500, entryChips: 5, prizeByCapacity: { 2: 8000, 3: 12000, 4: 16000 } }] },
    }) }))
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    await page.goto(`/scripts/fixtures/svaraMainLobbyHarness.html?${query}`)
    await page.waitForSelector('[data-lobby-guest-ludo-private="1"]')
    return { page, errors }
  }
  const calls = (page: Page) => page.evaluate(() => [...(window as any).__svaraMainLobby.calls] as string[])
  const tally = async (page: Page) => { const c = await calls(page); return { full: c.filter((x) => x === FULL).length, count: c.filter((x) => x === COUNT).length } }
  const h = (page: Page, fn: string, ...args: unknown[]) => page.evaluate(([f, a]) => (window as any).__svaraMainLobby[f as string](...(a as unknown[])), [fn, args] as const)
  const badge = (page: Page) => page.evaluate(() => {
    const row = document.querySelector('[data-lobby-svara-private-row="1"]')
    const pill = row ? [...row.querySelectorAll('span[aria-hidden="true"]')].find((s) => /^\d+\+?$/.test(s.textContent?.trim() ?? '')) : null
    return pill?.textContent?.trim() ?? null
  })
  const toSvara = async (page: Page) => {
    await h(page, 'go', '/games/svara')
    await page.waitForSelector('[data-svara-lobby-mount="1"] [data-svara-lifecycle-tab="waiting"]', { timeout: 10_000 })
  }
  const toLobby = async (page: Page) => {
    await h(page, 'go', '/')
    await page.waitForSelector('[data-lobby-svara-private="1"]', { timeout: 10_000 })
  }

  console.log('\n[1] Стар сървър')
  {
    const { page, errors } = await open('access=1&role=player')
    await check('свързване в лобито → пълният списък веднъж, без брояч', async () => {
      const t = await tally(page); assert(t.full === 1 && t.count === 0, JSON.stringify(t))
    })
    await check('лоби → Свара → лоби → без отписване и без брояч (досегашното поведение)', async () => {
      await toSvara(page); await toLobby(page); await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page); assert(t.count === 0 && t.full >= 2, JSON.stringify(t))
    })
    await check('значката — от svara_tables_list', async () => {
      await h(page, 'sendTables', ['lobby', 'lobby', 'in-progress']); await page.waitForTimeout(150)
      assert(await badge(page) === '2', String(await badge(page)))
    })
    await check('няма JS грешки', async () => { assert(errors.length === 0, errors.join('; ')) })
    await page.context().close()
  }

  console.log('\n[2]–[5] Нов сървър')
  {
    const { page, errors } = await open('access=1&role=player&caps=1')
    await check('[2] свързване в лобито → само броячът, без пълния списък', async () => {
      const t = await tally(page); assert(t.full === 0 && t.count === 1, JSON.stringify(t))
    })
    await check('[2] значката от svara_waiting_tables_count: 3 → 1 → без значка; списъкът също я обновява', async () => {
      await h(page, 'sendCount', 3); await page.waitForTimeout(150); const a = await badge(page)
      await h(page, 'sendCount', 1); await page.waitForTimeout(150); const b = await badge(page)
      await h(page, 'sendCount', 0); await page.waitForTimeout(150); const c = await badge(page)
      await h(page, 'sendTables', ['lobby', 'lobby']); await page.waitForTimeout(150); const d = await badge(page)
      assert(a === '3' && b === '1' && c === null && d === '2', JSON.stringify({ a, b, c, d }))
    })
    await check('[3] лоби → Свара: пълен списък при монтиране, без нов брояч', async () => {
      const before = await tally(page)
      await toSvara(page)
      const t = await tally(page); assert(t.full === before.full + 1 && t.count === before.count, JSON.stringify({ before, t }))
    })
    await check('[3] Свара → лоби: не веднага; брояч точно веднъж след освобождаването', async () => {
      const before = await tally(page)
      await toLobby(page); await page.waitForTimeout(400)
      const early = await tally(page)
      await page.waitForTimeout(RELEASE_MS)
      const late = await tally(page)
      assert(early.count === before.count && late.count === before.count + 1 && late.full === before.full, JSON.stringify({ before, early, late }))
      await page.waitForTimeout(RELEASE_MS)
      assert((await tally(page)).count === late.count, 'second release')
    })
    await check('[4] бързо: Свара → лоби → Свара (< освобождаването) → без отписване', async () => {
      await toSvara(page)
      const before = await tally(page)
      await toLobby(page); await page.waitForTimeout(300); await toSvara(page)
      await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(t.count === before.count && t.full === before.full + 1 && await h(page, 'screen') === 'svara', JSON.stringify({ before, t }))
    })
    await check('[4] многократно бързо излизане/влизане → най-много един брояч, и то само ако накрая сме в лобито', async () => {
      const before = await tally(page)
      for (let i = 0; i < 4; i++) { await toLobby(page); await page.waitForTimeout(150); await toSvara(page); await page.waitForTimeout(150) }
      await page.waitForTimeout(RELEASE_MS + 600)
      const mid = await tally(page)
      assert(mid.count === before.count, JSON.stringify({ before, mid }))
      await toLobby(page); await page.waitForTimeout(RELEASE_MS + 600)
      const end = await tally(page)
      assert(end.count === before.count + 1, JSON.stringify({ before, end }))
      await toSvara(page)
    })
    await check('[4] принудителен remount (собствен мач → игровата рамка) → без отписване', async () => {
      const before = await tally(page)
      await h(page, 'sendOwnTable', 'own-1', 'in-progress')
      await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(t.count === before.count && await h(page, 'screen') === 'svara', JSON.stringify({ before, t }))
    })
    await check('[5] svara_table_left на страницата → пълен списък, без брояч', async () => {
      const before = await tally(page)
      await h(page, 'sendTableLeft', 'own-1')
      await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(t.full >= before.full + 1 && t.count === before.count, JSON.stringify({ before, t }))
    })
    await check('[6] собствен мач започва, докато сме в лобито → автоматично отваряне, пълен списък, без брояч', async () => {
      await toLobby(page); await page.waitForTimeout(RELEASE_MS + 600)
      const before = await tally(page)
      await h(page, 'sendOwnTable', 'own-2', 'in-progress')
      await page.waitForSelector('[data-svara-lobby-mount="1"]', { timeout: 10_000 })
      await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(await h(page, 'screen') === 'svara' && t.full >= before.full + 1 && t.count === before.count, JSON.stringify({ before, t }))
      await h(page, 'sendTableLeft', 'own-2')
    })
    await check('[7] прекъсване по време на отложеното освобождаване → без закъсняло отписване по новата връзка', async () => {
      await toLobby(page)
      const before = await tally(page)
      await h(page, 'disconnect')
      await page.waitForTimeout(RELEASE_MS + 600)
      assert((await tally(page)).count === before.count, 'count sent after disconnect')
      await h(page, 'connect', 'client-2', true)
      const t = await tally(page)
      assert(t.count === before.count + 1 && t.full === before.full, JSON.stringify({ before, t }))
    })
    await check('[7] нова връзка на страницата на Свара → пълният списък наново, без брояч', async () => {
      await toSvara(page)
      const before = await tally(page)
      await h(page, 'disconnect'); await h(page, 'connect', 'client-3', true)
      await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(t.full === before.full + 1 && t.count === before.count, JSON.stringify({ before, t }))
    })
    await check('[8] нов → стар сървър: пълният списък; после навигация → никога брояч', async () => {
      await toLobby(page)
      await h(page, 'disconnect'); await h(page, 'connect', 'client-4', false)
      const before = await tally(page)
      await toSvara(page); await toLobby(page); await page.waitForTimeout(RELEASE_MS + 600)
      const t = await tally(page)
      assert(t.count === before.count && t.full >= before.full + 1, JSON.stringify({ before, t }))
    })
    await check('[8] стар → нов сървър (същият таб): брояч по новата връзка', async () => {
      const before = await tally(page)
      await h(page, 'disconnect'); await h(page, 'connect', 'client-5', true)
      const t = await tally(page)
      assert(t.count === before.count + 1 && t.full === before.full, JSON.stringify({ before, t }))
    })
    await check('няма JS грешки', async () => { assert(errors.length === 0, errors.join('; ')) })
    await page.context().close()
  }

  console.log('\n[9] Без достъп')
  {
    const { page } = await open('access=0&role=player&caps=1')
    await check('нов сървър без достъп → нито списък, нито брояч', async () => {
      await page.waitForTimeout(RELEASE_MS + 300)
      const t = await tally(page); assert(t.full === 0 && t.count === 0, JSON.stringify(t))
    })
    await page.context().close()
  }

  console.log('\n[10] Възстановен достъп (опреснена сесия)')
  {
    const { page, errors } = await open('access=1&role=player&caps=1')
    const delta = async (fn: () => Promise<void>) => { const a = await tally(page); await fn(); await page.waitForTimeout(200); const b = await tally(page); return { full: b.full - a.full, count: b.count - a.count } }
    await check('брояч: отнет → без заявки; върнат → точно една нова заявка за брояча', async () => {
      const off = await delta(() => h(page, 'setAccess', false))
      const on = await delta(() => h(page, 'setAccess', true))
      assert(off.full === 0 && off.count === 0 && on.full === 0 && on.count === 1, JSON.stringify({ off, on }))
    })
    await check('без преход (повторно „има достъп“/рендер) → без нови заявки', async () => {
      const d = await delta(async () => { await h(page, 'setAccess', true); await h(page, 'setAccess', true) })
      assert(d.full === 0 && d.count === 0, JSON.stringify(d))
    })
    await check('страницата на Свара (пълен списък): отнет → върнат → точно една нова заявка за списъка, без брояч', async () => {
      await toSvara(page)
      const d = await delta(async () => { await h(page, 'setAccess', false); await h(page, 'setAccess', true) })
      assert(d.full === 1 && d.count === 0, JSON.stringify(d))
      await toLobby(page); await page.waitForTimeout(RELEASE_MS + 600)
    })
    await check('смяна на профила (нова връзка без достъп) → нищо; достъп → точно един абонамент (без дублиране)', async () => {
      await h(page, 'disconnect'); await h(page, 'setAccess', false)
      const none = await delta(() => h(page, 'connect', 'client-profile-2', true))
      const on = await delta(() => h(page, 'setAccess', true))
      assert(none.full === 0 && none.count === 0 && on.full === 0 && on.count === 1, JSON.stringify({ none, on }))
    })
    await check('стар сървър: отнет → върнат → пълният списък наново, никога брояч', async () => {
      await h(page, 'disconnect'); await h(page, 'connect', 'client-old', false)
      const d = await delta(async () => { await h(page, 'setAccess', false); await h(page, 'setAccess', true) })
      assert(d.full === 1 && d.count === 0, JSON.stringify(d))
    })
    await check('няма JS грешки', async () => { assert(errors.length === 0, errors.join('; ')) })
    await page.context().close()
  }
  console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
  if (failed > 0) process.exitCode = 1
} finally {
  await browser?.close()
  await vite?.close()
}

/**
 * checkReloadPolicyRaceE2E.ts — S2А (net-recovery): състезание между табове в РЕАЛЕН браузър.
 *
 * Истинските ReloadGate + политика + lease + loop guard (scripts/fixtures/reloadPolicyTabHarness) в няколко таба на един
 * Chromium контекст (общ localStorage и общи Web Locks; sessionStorage е по таб). Навигацията е заменена със запис —
 * така „reload“ не разрушава страниците и може да се брои. Заявките към gate-а се пускат от Node едновременно
 * (`Promise.all` → `page.evaluate`), без разчитане, че четенето/писането на localStorage е атомарно.
 *
 *  [RA] T-RP3 2 таба + Web Locks: 30 състезания → в НИТО едно не са се навигирали два таба; победеният свали „насрочен reload“ и е отложен
 *  [RB] T-RP3 3 таба + Web Locks: 20 състезания → точно един reload
 *  [RC] T-RP3 2 таба БЕЗ Web Locks (претенция + повторно четене): 30 състезания → точно един reload
 *  [RD] T-RP2 loop guard оцелява реален reload на таба (sessionStorage); 4-тият автоматичен reload за 10 мин е спрян; user_confirmed не е спрян и не се брои
 *  [RE] T-RP1 реален фокусиран composer (document.activeElement) отлага reload; след blur — reload; Белот/Свара-подобен контекст не е в този fixture
 *  [RF] T-RP5 user_confirmed минава при зает lease и изчерпан loop guard (реален браузър)
 *  [RG] без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkReloadPolicyRaceE2E.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createServer as createViteServer } from 'vite'

let passed = 0
let failed = 0
async function check(label: string, run: () => Promise<void>): Promise<void> {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const root = process.cwd()
console.log('\ncheckReloadPolicyRaceE2E\n')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)) })
  })
}

const vitePort = await freePort()
const vite = await createViteServer({ root, server: { host: '127.0.0.1', port: vitePort, strictPort: true }, logLevel: 'error' })
await vite.listen()
const origin = `http://127.0.0.1:${vitePort}`
const browser = await chromium.launch({ headless: true })
const errors: string[] = []

type Tab = { page: Page; id: string }
async function openTabs(context: BrowserContext, count: number, query = ''): Promise<Tab[]> {
  const tabs: Tab[] = []
  for (let i = 0; i < count; i++) {
    const page = await context.newPage()
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()) })
    const id = `t${i}`
    await page.goto(`${origin}/scripts/fixtures/reloadPolicyTabHarness.html?id=${id}${query}`)
    await page.waitForFunction('typeof window.__rp === "object"', null, { timeout: 30_000 })
    tabs.push({ page, id })
  }
  return tabs
}
const rp = <T>(tab: Tab, expression: string): Promise<T> => tab.page.evaluate(`(() => { const r = window.__rp; return ${expression} })()`) as Promise<T>
const totalNavigations = async (tabs: Tab[]): Promise<number> => (await Promise.all(tabs.map((tab) => rp<number>(tab, 'r.navigations()')))).reduce((sum, n) => sum + n, 0)

/** Едно състезание: всички табове получават „reload“ решение едновременно. */
async function race(tabs: Tab[], via = 'stale'): Promise<{ navigations: number; aborted: number; outcomes: string[]; deferredForLease: number }> {
  await Promise.all(tabs.map((tab) => rp(tab, 'r.fresh()')))
  const outcomes = await Promise.all(tabs.map((tab) => rp<string>(tab, `r.request(${JSON.stringify(via)})`)))
  await sleep(900) // 300 ms пауза + изчистване на кеша + потвърждение под заключване
  const navigations = await totalNavigations(tabs)
  const aborted = (await Promise.all(tabs.map((tab) => rp<number>(tab, 'r.aborted()')))).reduce((sum, n) => sum + n, 0)
  const pendings = await Promise.all(tabs.map((tab) => rp<{ deferredFor: string } | null>(tab, 'r.pending()')))
  return { navigations, aborted, outcomes, deferredForLease: pendings.filter((p) => p?.deferredFor === 'lease').length }
}

try {
  await check('[RA] T-RP3 2 таба + Web Locks: 30 едновременни състезания → точно един reload; победеният е отложен и е свалил „насрочен reload“', async () => {
    const context = await browser.newContext()
    const tabs = await openTabs(context, 2)
    assert.equal(await rp<boolean>(tabs[0]!, 'r.hasLocks()'), true, 'Chromium има Web Locks')
    let bothClaimed = 0
    for (let round = 1; round <= 30; round++) {
      const result = await race(tabs)
      assert.equal(result.navigations, 1, `състезание ${round}: навигации=${result.navigations}, решения=${result.outcomes.join()}`)
      if (result.outcomes.every((o) => o === 'reload')) {
        bothClaimed++
        assert.equal(result.aborted, 1, `състезание ${round}: и двата са решили „reload“ → победеният е отказан в последния момент`)
      }
      assert.equal(result.deferredForLease, 1, `състезание ${round}: другият е отложен заради lease`)
    }
    console.log(`        (от 30 състезания в ${bothClaimed} и двата таба са вземали претенция едновременно → потвърждението под заключване е избрало един)`)
    await context.close()
  })

  await check('[RB] T-RP3 3 таба + Web Locks: 20 състезания → точно един reload', async () => {
    const context = await browser.newContext()
    const tabs = await openTabs(context, 3)
    for (let round = 1; round <= 20; round++) {
      const result = await race(tabs)
      assert.equal(result.navigations, 1, `състезание ${round}: навигации=${result.navigations}, решения=${result.outcomes.join()}`)
    }
    await context.close()
  })

  await check('[RC] T-RP3 2 таба БЕЗ Web Locks (претенция + повторно четене + пауза): 30 състезания → точно един reload', async () => {
    const context = await browser.newContext()
    const tabs = await openTabs(context, 2, '&locks=0')
    for (let round = 1; round <= 30; round++) {
      const result = await race(tabs)
      assert.equal(result.navigations, 1, `състезание ${round}: навигации=${result.navigations}, решения=${result.outcomes.join()}`)
    }
    await context.close()
  })

  await check('[RD] T-RP2 loop guard оцелява реален reload на таба; 4-тият автоматичен reload за 10 мин е спрян; user_confirmed не е спрян и не се брои', async () => {
    const context = await browser.newContext()
    const [tab] = await openTabs(context, 1, '&keep=1')
    await rp(tab!, 'r.fresh()')
    for (let n = 1; n <= 3; n++) {
      await rp(tab!, "localStorage.removeItem('pika.net.reload.lease')") // lease (1/мин) не е предмет на този тест
      await rp(tab!, 'r.rebuild()')
      assert.equal(await rp<string>(tab!, "r.request('stale')"), 'reload', `reload ${n}`)
      await sleep(700)
      assert.equal(await rp<number>(tab!, 'r.navigations()'), 1, `навигация ${n}`)
      assert.equal(JSON.parse((await rp<string>(tab!, 'r.loopLog()'))).length, n, `loop guard брои задействаните: ${n}`)
    }
    await tab!.page.reload() // истински reload: sessionStorage оцелява
    await tab!.page.waitForFunction('typeof window.__rp === "object"', null, { timeout: 30_000 })
    assert.equal(JSON.parse((await rp<string>(tab!, 'r.loopLog()'))).length, 3, 'броячът е оцелял след реалния reload')
    await rp(tab!, "localStorage.removeItem('pika.net.reload.lease')")
    assert.equal(await rp<string>(tab!, "r.request('ws')"), 'suppressed', '4-тият автоматичен reload за 10 мин е спрян')
    await sleep(700); assert.equal(await rp<number>(tab!, 'r.navigations()'), 0)
    assert.equal(await rp<string | null>(tab!, 'r.pending() && r.pending().via'), null, 'спрените не се опашкат')
    assert.equal(await rp<string>(tab!, "r.request('user_confirmed')"), 'reload', 'изричното потвърждение не е спряно'); await sleep(700)
    assert.equal(await rp<number>(tab!, 'r.navigations()'), 1)
    assert.equal(JSON.parse((await rp<string>(tab!, 'r.loopLog()'))).length, 3, 'user_confirmed не се брои')
    assert.match((await rp<string[]>(tab!, 'r.navigationUrls()'))[0]!, /via=user_confirmed/)
    await context.close()
  })

  await check('[RE] T-RP1 реален фокусиран composer (activeElement) отлага reload; след blur — reload', async () => {
    const context = await browser.newContext()
    const [tab] = await openTabs(context, 1)
    await rp(tab!, 'r.fresh()')
    await tab!.page.locator('#composer').focus()
    assert.equal(await rp<string>(tab!, "r.request('health')"), 'deferred', 'фокусиран composer → отложено')
    await sleep(600); assert.equal(await rp<number>(tab!, 'r.navigations()'), 0)
    assert.equal(await rp<string>(tab!, 'r.pending().deferredFor'), 'dirty')
    await tab!.page.locator('#composer').evaluate((el) => (el as HTMLInputElement).blur())
    assert.equal(await rp<string>(tab!, "r.request('health')"), 'reload', 'без фокус — не е dirty')
    await sleep(700); assert.equal(await rp<number>(tab!, 'r.navigations()'), 1)
    await context.close()
  })

  await check('[RF] T-RP5 user_confirmed минава при зает lease (друг таб) и изчерпан loop guard', async () => {
    const context = await browser.newContext()
    const tabs = await openTabs(context, 2)
    await Promise.all(tabs.map((tab) => rp(tab, 'r.fresh()')))
    assert.equal(await rp<string>(tabs[0]!, "r.request('stale')"), 'reload'); await sleep(700)
    assert.equal(await rp<number>(tabs[0]!, 'r.navigations()'), 1)
    assert.equal(await rp<string>(tabs[1]!, "r.request('stale')"), 'deferred', 'другият таб е презаредил <60 s')
    await rp(tabs[1]!, "sessionStorage.setItem('pika.net.reload.log', JSON.stringify([Date.now() - 1000, Date.now() - 2000, Date.now() - 3000]))")
    assert.equal(await rp<string>(tabs[1]!, "r.request('stale')"), 'suppressed', 'и loop guard е изчерпан')
    assert.equal(await rp<string>(tabs[1]!, "r.request('user_confirmed')"), 'reload'); await sleep(700)
    assert.equal(await rp<number>(tabs[1]!, 'r.navigations()'), 1)
    await context.close()
  })

  await check('[RG] без JS грешки', async () => { assert.equal(errors.length, 0, errors.join(' | ')) })
} finally {
  await browser.close().catch(() => undefined)
  await vite.close().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

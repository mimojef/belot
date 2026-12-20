/**
 * checkPwaSafeE2E.ts — S2В (net-recovery, флаг `pwaSafe`): PWA обновяване в РЕАЛЕН браузър с ИСТИНСКИ Service Worker.
 *
 * Истинските initPwa (src/pwa.ts) + vite-plugin-pwa `registerSW` + workbox-window + Service Worker с протокола SKIP_WAITING,
 * ReloadGate + политика + контролер + координатор (scripts/fixtures/pwaSafeHarness) в няколко таба на един Chromium контекст
 * (общ Service Worker; sessionStorage е по таб). Навигацията НЕ е подменена — броят се истинските reload-и (`pw.boots`).
 * Сървър: Vite (модулите) + междинен слой, който сервира /sw.js с превключваема версия (нови байтове → истинско обновяване).
 *
 *  [PE1] D10 (досегашното): библиотеката без обратен извик презарежда ВСЕКИ таб със `waiting` — вкл. таб в игра (възпроизведено)
 *  [PE2] флагът ИЗКЛ. с onNeedReload: същото като PE1 (изключване = досегашното поведение)
 *  [PE3] флагът ВКЛ.: таб A (чисто лоби) се обновява веднъж; таб B (игра) НЕ се презарежда; отлага се; край на играта + скрит → точно един reload
 *  [PE4] флагът ВКЛ.: таб с фокусиран composer (истински фокус) не се презарежда; след blur + скрит — reload
 *  [PE5] натрупани `controlling` слушатели (две `waiting` преди прилагане): библиотеката вика onNeedReload два пъти → ЕДИН reload
 *  [PE6] цикъл от обновявания (4 версии подред на един таб): 3 reload-а, 4-тият е спрян от loop guard; страницата остава
 *  [PE7] chunk_failure: reload веднъж; повторен след reload → спрян; в игра → отложен; офлайн → игнориран; handler без preventDefault
 *  [PE8] без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkPwaSafeE2E.ts
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createServer as createViteServer } from 'vite'

let passed = 0
let failed = 0
async function check(label: string, run: () => Promise<void>): Promise<void> {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1800) : String(error)}`) }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const root = process.cwd()
console.log('\ncheckPwaSafeE2E\n')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as net.AddressInfo; server.close(() => resolve(port)) })
  })
}

// vite-plugin-pwa `registerSW` — истинският файл на библиотеката, с попълнените от приставката заместители
const registerSource = readFileSync(join(root, 'node_modules', 'vite-plugin-pwa', 'dist', 'client', 'build', 'register.js'), 'utf8')
  .replace('"__SW_AUTO_UPDATE__"', '"false"').replace('"__SW_SELF_DESTROYING__"', '"false"')
  .replaceAll('"__SW__"', '"/sw.js"').replace('"__SCOPE__"', '"/"').replace('"__TYPE__"', '"classic"')
assert.ok(!registerSource.includes('__SW'), 'всички заместители са попълнени')

let swVersion = 'v1'
const swSource = (): string => `// version: ${swVersion}\nself.addEventListener('install', () => {})\nself.addEventListener('message', (event) => { if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting() })\n`

const vitePort = await freePort()
const vite = await createViteServer({
  configFile: false, root, logLevel: 'error',
  server: { host: '127.0.0.1', port: vitePort, strictPort: true, hmr: false },
  optimizeDeps: { include: ['workbox-window'] },
  plugins: [{
    name: 'pw-e2e', enforce: 'pre',
    resolveId(id) { return id === 'virtual:pwa-register' ? '\0virtual:pwa-register' : undefined },
    load(id) { return id === '\0virtual:pwa-register' ? registerSource : undefined },
    configureServer(server) {
      server.middlewares.use('/sw.js', (_request, response) => {
        response.setHeader('Content-Type', 'text/javascript'); response.setHeader('Cache-Control', 'no-store'); response.setHeader('Service-Worker-Allowed', '/')
        response.end(swSource())
      })
    },
  }],
})
await vite.listen()
const origin = `http://127.0.0.1:${vitePort}`
const browser = await chromium.launch({ headless: true })
const errors: string[] = []

/** Чете от страницата; при навигация в момента на четенето повтаря (контекстът е разрушен). */
async function inPage<T>(page: Page, fn: () => T | Promise<T>, tries = 40): Promise<T> {
  let last: unknown
  for (let i = 0; i < tries; i++) {
    try { return await page.evaluate(fn) } catch (error) { last = error; await sleep(100) }
  }
  throw last
}
const boots = (page: Page): Promise<number> => inPage(page, () => Number(sessionStorage.getItem('pw.boots')))
const log = (page: Page): Promise<string[]> => inPage(page, () => JSON.parse(sessionStorage.getItem('pw.log') ?? '[]') as string[])
async function waitFor(label: string, condition: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try { if (await condition()) return } catch { /* навигация */ }
    await sleep(100)
  }
  throw new Error(`изтече времето: ${label}`)
}
const waitBoots = (page: Page, expected: number, timeoutMs = 15_000) => waitFor(`boots=${expected}`, async () => (await boots(page)) >= expected, timeoutMs)
const count = (entries: string[], needle: string): number => entries.filter((entry) => entry.endsWith(`:${needle}`)).length

type Win = { __pw: { update: () => Promise<void>; attempt: () => void; message: () => void; set: (patch: Record<string, unknown>) => void; hide: () => void; show: () => void; chunkFail: () => boolean; pending: () => { via: string; deferredFor: string | null } | null; controlled: () => boolean; hasWaiting: () => Promise<boolean>; focusComposer: () => void; blurComposer: () => void; gateScheduled: () => boolean; events: () => string[] } }

async function openTab(context: BrowserContext, id: string, query = ''): Promise<Page> {
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(`${id}: ${error.message}`))
  page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(`${id}: ${message.text()}`) })
  await page.goto(`${origin}/scripts/fixtures/pwaSafeHarness.html?id=${id}${query}`)
  await page.waitForFunction('typeof window.__pw === "object"', null, { timeout: 30_000 })
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  if (!(await page.evaluate(() => (window as unknown as Win).__pw.controlled()))) {
    await page.reload() // първото зареждане още не е контролирано (няма clients.claim — както в приложението)
    await page.waitForFunction('typeof window.__pw === "object"', null, { timeout: 30_000 })
    await waitFor('контролирана страница', () => inPage(page, () => (window as unknown as Win).__pw.controlled()))
  }
  return page
}

/** Нова версия на Service Worker-а → всички отворени табове получават `waiting` (onNeedRefresh). */
async function publishUpdate(version: string, via: Page, tabs: Page[]): Promise<void> {
  // журналът оцелява при reload → броим НОВИТЕ needRefresh (чакащото прилагане се задава именно от него)
  const before = new Map<Page, number>()
  for (const tab of tabs) before.set(tab, count(await log(tab), 'needRefresh'))
  swVersion = version
  await inPage(via, () => (window as unknown as Win).__pw.update())
  for (const tab of tabs) await waitFor(`needRefresh в ${version}`, async () => count(await log(tab), 'needRefresh') > (before.get(tab) ?? 0))
}

async function twoTabs(queryA: string, queryB: string): Promise<{ context: BrowserContext; a: Page; b: Page; baseA: number; baseB: number }> {
  swVersion = 'v1'
  const context = await browser.newContext()
  const a = await openTab(context, 'A', queryA)
  const b = await openTab(context, 'B', queryB)
  return { context, a, b, baseA: await boots(a), baseB: await boots(b) }
}

// ─── PE1: D10 в реален браузър ────────────────────────────────────────────────
await check('[PE1] D10 възпроизведен: без обратен извик vite-plugin-pwa презарежда и таб В ИГРА, щом друг таб приложи update-а', async () => {
  const { context, a, b, baseA, baseB } = await twoTabs('&flag=0&legacyInit=1', '&flag=0&legacyInit=1')
  try {
    await inPage(b, () => (window as unknown as Win).__pw.set({ ctx: 'belot' })) // таб B „в игра“
    await publishUpdate('v2', a, [a, b])
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitBoots(a, baseA + 1); await waitBoots(b, baseB + 1)
    assert.equal(await boots(b), baseB + 1, 'таб B (в игра) е презареден от чуждото прилагане — това е дефектът D10')
  } finally { await context.close() }
})

// ─── PE2: флагът изключен ───────────────────────────────────────────────────────
await check('[PE2] флагът ИЗКЛ. (с onNeedReload): точно досегашното — всеки таб със `waiting` се презарежда (legacy_reload)', async () => {
  const { context, a, b, baseA, baseB } = await twoTabs('&flag=0', '&flag=0')
  try {
    await inPage(b, () => (window as unknown as Win).__pw.set({ ctx: 'belot' }))
    await publishUpdate('v2', a, [a, b])
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitBoots(a, baseA + 1); await waitBoots(b, baseB + 1)
    const entries = await log(b)
    assert.ok(count(entries, 'legacy_reload') >= 1, `таб B: legacy_reload (${entries.join(',')})`)
    assert.equal(count(entries, 'reload:pwa_update') + count(entries, 'deferred:pwa_update'), 0, 'гейтът не е питан при изключен флаг')
  } finally { await context.close() }
})

// ─── PE3: флагът включен — основният сценарий ───────────────────────────────────────
await check('[PE3] флагът ВКЛ.: A (чисто лоби) се обновява веднъж; B (игра) НЕ се презарежда, отлага; край на играта + скрит → точно един reload; няма двойни', async () => {
  const { context, a, b, baseA, baseB } = await twoTabs('', '')
  try {
    await inPage(b, () => (window as unknown as Win).__pw.set({ ctx: 'belot' }))
    await publishUpdate('v2', a, [a, b])
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitBoots(a, baseA + 1)
    await waitFor('B отложи', async () => count(await log(b), 'deferred:pwa_update') >= 1)
    await sleep(3_000)
    assert.equal(await boots(b), baseB, 'таб B (игра) НЕ е презареден')
    const pending = await inPage(b, () => (window as unknown as Win).__pw.pending())
    assert.equal(pending?.via, 'pwa_update'); assert.equal(pending?.deferredFor, 'dirty')
    // играта свърши, но страницата е видима → пак не се дърпа под потребителя
    await inPage(b, () => (window as unknown as Win).__pw.set({ ctx: 'lobby' }))
    await sleep(1_000); assert.equal(await boots(b), baseB, 'видима чиста страница: чака чист момент (скрита)')
    await inPage(b, () => (window as unknown as Win).__pw.hide())
    await waitBoots(b, baseB + 1)
    await sleep(2_000)
    assert.equal(await boots(b), baseB + 1, 'точно един reload на B'); assert.equal(await boots(a), baseA + 1, 'точно един reload на A')
    const entriesA = await log(a); assert.equal(count(entriesA, 'reload:pwa_update'), 1)
    // и двата са на новата версия: контролиращият SW е един и същ
    assert.equal(await inPage(a, () => (window as unknown as Win).__pw.controlled()), true); assert.equal(await inPage(b, () => (window as unknown as Win).__pw.controlled()), true)
  } finally { await context.close() }
})

// ─── PE4: фокусиран composer ──────────────────────────────────────────────────────────
await check('[PE4] флагът ВКЛ.: истински фокусиран composer (document.activeElement) в B → без reload; след blur + скрит → reload; A се обновява', async () => {
  const { context, a, b, baseA, baseB } = await twoTabs('', '')
  try {
    await inPage(b, () => (window as unknown as Win).__pw.focusComposer())
    await publishUpdate('v2', a, [a, b])
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitBoots(a, baseA + 1)
    await waitFor('B отложи', async () => count(await log(b), 'deferred:pwa_update') >= 1)
    await sleep(2_000); assert.equal(await boots(b), baseB, 'B пише → без reload')
    await inPage(b, () => (window as unknown as Win).__pw.hide()); await sleep(800)
    // скритата страница не е „пишеща“ (фокусът в скрит таб не е писане) — чист момент → reload
    await waitBoots(b, baseB + 1)
    assert.equal(await boots(b), baseB + 1)
  } finally { await context.close() }
})

// ─── PE5: натрупани слушатели ─────────────────────────────────────────────────────────
await check('[PE5] две `waiting` преди прилагане → библиотеката вика onNeedReload два пъти → ЕДИН reload (гейтът отхвърля втория)', async () => {
  swVersion = 'v1'
  const context = await browser.newContext()
  try {
    const a = await openTab(context, 'A', '')
    const baseA = await boots(a)
    await publishUpdate('v2', a, [a])
    swVersion = 'v3'
    await inPage(a, () => (window as unknown as Win).__pw.update())
    await waitFor('второ needRefresh', async () => count(await log(a), 'needRefresh') >= 2)
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitBoots(a, baseA + 1)
    const entries = await log(a)
    assert.equal(count(entries, 'reload:pwa_update'), 1, `един reload (${entries.join(',')})`)
    assert.ok(count(entries, 'already_pending:pwa_update') >= 1, 'вторият `controlling` слушател е отхвърлен, не удвоява reload-а')
    await sleep(2_000); assert.equal(await boots(a), baseA + 1, 'няма втори reload')
  } finally { await context.close() }
})

// ─── PE6: цикъл от обновявания ────────────────────────────────────────────────────────
await check('[PE6] цикъл от обновявания (v2…v5 подред на един таб): 3 reload-а за 10 мин, 4-тият е спрян от loop guard — страницата остава', async () => {
  swVersion = 'v1'
  const context = await browser.newContext()
  try {
    const a = await openTab(context, 'A', '')
    const base = await boots(a)
    for (let i = 2; i <= 4; i++) {
      await publishUpdate(`v${i}`, a, [a])
      await inPage(a, () => (window as unknown as Win).__pw.attempt())
      await waitBoots(a, base + (i - 1))
      await waitFor('контролирана след reload', () => inPage(a, () => (window as unknown as Win).__pw.controlled()))
    }
    assert.equal(await boots(a), base + 3, 'три автоматични reload-а')
    // четвърто обновяване: приложено (SW е сменен), но reload-ът е спрян
    await publishUpdate('v5', a, [a])
    await inPage(a, () => (window as unknown as Win).__pw.attempt())
    await waitFor('suppressed', async () => count(await log(a), 'suppressed:pwa_update') >= 1)
    await sleep(2_000)
    assert.equal(await boots(a), base + 3, 'четвъртият reload е спрян — страницата не се върти')
    assert.equal(await inPage(a, () => (window as unknown as Win).__pw.gateScheduled()), false)
  } finally { await context.close() }
})

// ─── PE7: недостъпен chunk ──────────────────────────────────────────────────────────────
await check('[PE7] vite:preloadError: един reload; повторен след reload → спрян (1/10 мин); в игра → отложен; офлайн → игнориран; без preventDefault', async () => {
  swVersion = 'v1'
  const context = await browser.newContext()
  try {
    const a = await openTab(context, 'A', '')
    const b = await openTab(context, 'B', '')
    const baseA = await boots(a); const baseB = await boots(b)
    // B в игра: отлага се
    await inPage(b, () => (window as unknown as Win).__pw.set({ ctx: 'belot' }))
    assert.equal(await inPage(b, () => (window as unknown as Win).__pw.chunkFail()), true, 'handler-ът не вика preventDefault (dispatchEvent → true)')
    await waitFor('B отложи chunk', async () => count(await log(b), 'deferred:chunk_failure') >= 1)
    await sleep(1_500); assert.equal(await boots(b), baseB, 'играта не се презарежда заради chunk')
    // A (чисто): reload веднъж
    assert.equal(await inPage(a, () => (window as unknown as Win).__pw.chunkFail()), true)
    await waitBoots(a, baseA + 1)
    await waitFor('контролирана', () => inPage(a, () => (window as unknown as Win).__pw.controlled()))
    // след reload същият chunk пак липсва (счупен deploy) → без втори reload
    await inPage(a, () => (window as unknown as Win).__pw.chunkFail())
    await waitFor('suppressed chunk', async () => count(await log(a), 'suppressed:chunk_failure') >= 1)
    await sleep(2_000); assert.equal(await boots(a), baseA + 1, 'повторен chunk_failure след reload не върти страницата')
    // офлайн: не доказва остарял build
    const offlineTab = await openTab(context, 'C', '')
    const baseC = await boots(offlineTab)
    await context.setOffline(true)
    await inPage(offlineTab, () => (window as unknown as Win).__pw.chunkFail())
    await waitFor('офлайн игнориран', async () => count(await log(offlineTab), 'offline_ignored:chunk_failure') >= 1)
    await sleep(1_500); assert.equal(await boots(offlineTab), baseC)
    await context.setOffline(false)
  } finally { await context.close() }
})

await check('[PE8] без JS грешки в нито един таб', async () => {
  assert.deepEqual(errors, [])
})

await browser.close()
await vite.close()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * checkSvaraRecoveryGapsReal.ts — празнини във възстановяването на активен мач на Свара
 * (реален Chromium, реален компилиран клиент, изолиран backend и база — svaraRealIntegrationHarness).
 *
 * Допълва checkSvaraReconnectRecoveryReal (полуотворен socket, офлайн/онлайн, фонов режим, край по време
 * на възстановяването на същата страница). Тук: какво вижда играчът, когато новата връзка идва от НОВА
 * страница (презареждане, възстановен таб/PWA), замразяване/събуждане на таба и висящо свързване.
 *
 *  [P1] таб замразен (CDP Page.setWebLifecycleState) при полуотворен socket → събуждане → възстановяване без reload
 *       + диагностика `[svara-recovery]` (причина за прекъсването, нов socket, възстановяване)
 *  [P2] мачът приключва по време на прекъсването; презареждане на /games/svara → резултатът на този мач
 *  [P3] резултатът е изрично затворен („Към лобито“) → презареждане → без стар резултат
 *  [P4] обикновен вход в лобито (нов контекст без маркер) след приключил мач → без резултат
 *  [P5] мачът приключва по време на прекъсването; връзката идва от нов таб в лобито (нов sessionStorage;
 *       PWA/възстановена сесия) → резултатът на ТОЗИ мач (по маркера на браузъра)
 *  [P6] (само с --flags: svaraCtx + supervisor) висящо свързване (път без отговор) по време на мач → пътят се
 *       възстановява → връзката се подновява сама (watchdog на supervisor-а), без reload
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraRecoveryGapsReal.ts [--skip-build] [--probe] [--flags] [--only=P1,P5]
 *   Изолираният backend ограничава регистрациите (HTTP 400 след ~10 акаунта) → две групи: `--only=P1,P2,P3,P4,P5` и `--only=P7,P8,P9`;
 *   с `--flags`: `--only=P6` и `--only=P1,P7,P9`.
 *   [P7] връщане от фонов режим при полуотворен socket; [P8] /health не отговаря при жива WS 70 s; [P9] offline→online + фонов режим в същия мач.
 *   --probe: само печата наблюденията (без да пада).   --flags: net флаговете svaraCtx/supervisor/wakeAct = 100.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const probe = process.argv.includes('--probe')
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length).split(',') ?? null
const wanted = (id: string) => only === null || only.includes(id)

console.log(`\ncheckSvaraRecoveryGapsReal${probe ? ' (probe)' : ''}\n`)
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Обвивка на WebSocket в страницата: „мъртвият“ socket остава OPEN, но нищо не стига в нито една посока.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
if (!globalThis.__w) {
const W = { sockets: [], dead: new Set(), held: [], swallowed: 0, closes: [] };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { if (W.dead.has(socket)) { W.swallowed++; return; } realSend(data); };
  const realClose = socket.close.bind(socket);
  socket.close = (code, reason) => { W.closes.push({ code, reason }); return realClose(code, reason); };
  const listen = socket.addEventListener.bind(socket);
  socket.addEventListener = (type, listener, options) => listen(type, type !== 'message' ? listener : (event) => {
    const deliver = (ev) => typeof listener === 'function' ? listener.call(socket, ev) : listener.handleEvent(ev);
    if (W.dead.has(socket)) { W.held.push(() => deliver(event)); return; }
    deliver(event);
  }, options);
  return socket;
} });
globalThis.__halfOpen = () => { let n = 0; for (const s of W.sockets) if (s.readyState === 1 && !W.dead.has(s)) { W.dead.add(s); n++; } return n; };
globalThis.__liveOpen = () => W.sockets.filter((s) => s.readyState === 1 && !W.dead.has(s)).length;
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1 && !W.dead.has(x)); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
}
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

if (process.argv.includes('--flags')) process.env.E2E_NET_FLAGS = JSON.stringify({ supervisor: 100, svaraCtx: 100, wakeObserve: 100, wakeAct: 100 })
const withFlags = process.argv.includes('--flags')
const isolated = await createIsolatedSvaraRoot(root)
// Само в изолираното копие: 10 мин за ход (иначе ходът изтича по време на измерванията).
const deadlinesJs = join(isolated.serverDir, 'dist/games/svara/runtime/svaraDeadlines.js')
const deadlinesSource = await readFile(deadlinesJs, 'utf8')
const TURN_FN = /(export function svaraTurnMs\(state\) \{\s*)return [^;]+;/
assert(TURN_FN.test(deadlinesSource), 'svaraTurnMs not found in isolated copy')
await writeFile(deadlinesJs, deadlinesSource.replace(TURN_FN, '$1return 600_000;'))

const backend = await startIsolatedSvaraBackend(isolated)
// „Черна дупка“: порт, който приема връзки и никога не отговаря (висящо свързване — смяна Wi-Fi ↔ мобилна мрежа).
const blackhole: TcpServer = createTcpServer((socket) => { socket.on('error', () => {}) })
await new Promise<void>((done) => blackhole.listen(0, '127.0.0.1', done))
const blackholePort = (blackhole.address() as { port: number }).port
let pathDead = false
const gateway = await startSvaraGateway(join(root, 'dist'), () => pathDead ? blackholePort : backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { id: string; cookie: string; context: BrowserContext; page: Page; errors: string[]; logs: string[] }
async function newContext(cookie: string): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 420, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  return context
}
function watch(p: Peer, page: Page) {
  page.on('pageerror', (e) => p.errors.push(e.message))
  page.on('console', (m) => { const t = m.text(); if (/svara|unresponsive|\[game-server\]/i.test(t)) p.logs.push(t) })
}
async function peer(tag: string): Promise<Peer> {
  const email = `svara-gaps-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraReconnect1!', displayName: `SG${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  const context = await newContext(cookie)
  const page = await context.newPage()
  const p: Peer = { id: body.session.profile.profileId, cookie, context, page, errors: [], logs: [] }
  watch(p, page)
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-svara-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  return p
}

const stored = (matchId: string) => db((d) => {
  const row = d.prepare('SELECT revision, match_status, snapshot_json FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; match_status: string; snapshot_json: string }
  const state = JSON.parse(row.snapshot_json).state
  return { revision: row.revision, phase: row.match_status, winnerId: state.winnerId as string | null }
})
const ev = <T>(p: Peer, expr: string, page: Page = p.page) => page.evaluate(expr) as Promise<T>
const overlay = (p: Peer, page: Page = p.page) => ev<boolean>(p, `!!document.querySelector('[data-offline-overlay="1"]')`, page)
const clientRev = async (p: Peer, page: Page = p.page) => Number(/rev (\d+)/.exec(await ev<string>(p, `document.querySelector('[data-svara-diagnostics]')?.textContent ?? ''`, page))?.[1] ?? NaN)
const socketsCreated = (p: Peer, page: Page = p.page) => ev<number>(p, '__w.sockets.length', page)
const liveOpen = (p: Peer, page: Page = p.page) => ev<number>(p, '__liveOpen()', page)
async function synced(p: Peer, matchId: string, timeoutMs = 15_000, page: Page = p.page) {
  await wait('client revision = database revision, no disconnect screen', async () =>
    !(await overlay(p, page)) && await clientRev(p, page) === stored(matchId).revision && await liveOpen(p, page) === 1, timeoutMs)
}
async function view(p: Peer, page: Page = p.page) {
  return page.evaluate(() => ({
    url: location.pathname,
    matchEnd: document.querySelector('[data-svara-match-end]')?.getAttribute('data-svara-match-end') ?? null,
    lobbyList: !!document.querySelector('[data-svara-lobby="1"]'),
    table: !!document.querySelector('[data-svara-diagnostics]'),
    overlay: !!document.querySelector('[data-offline-overlay="1"]'),
    hint: sessionStorage.getItem('pika.svaraActiveGame'),
  }))
}

/** Мач с двама играчи през реалния интерфейс (всеки сценарий — нов мач). */
async function startMatch(tag: string) {
  const A = await peer(`${tag}a`), B = await peer(`${tag}b`)
  await A.page.click('[data-svara-create-open]')
  await A.page.click('[data-svara-create-form] button[type="submit"]')
  await A.page.waitForSelector('[data-svara-table-leave]')
  const matchId = db((d) => (d.prepare("SELECT match_id AS m FROM svara_match_snapshots WHERE match_status = 'lobby' ORDER BY created_at DESC LIMIT 1").get() as { m: string }).m)
  await B.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click()
  for (const p of [A, B]) await p.page.waitForSelector('[data-svara-diagnostics]')
  await wait('match in progress after real dealing', () => stored(matchId).phase === 'in-progress', 10_000)
  await pause(6_000)
  for (const p of [A, B]) await synced(p, matchId)
  return { A, B, matchId }
}
async function finishWhileAOutage(A: Peer, B: Peer, matchId: string) {
  await ev(A, '__halfOpen()')
  await A.context.setOffline(true)
  await wait('A is in reconnect', async () => await overlay(A) && await liveOpen(A) === 0, 4_000)
  await ev(B, `__sendLive(${JSON.stringify({ type: 'leave_svara_table', matchId, requestId: randomUUID() })})`)
  await wait('match finished in the database', () => stored(matchId).phase === 'finished', 20_000)
  assert.equal(stored(matchId).winnerId, A.id)
}
const note = (text: string) => console.log(`         ${text}`)
const expect = (condition: unknown, message: string) => { if (probe) { if (!condition) console.log(`         probe ✗ ${message}`) } else assert(condition, message) }
const closePeers = async (...peers: Peer[]) => { for (const p of peers) await p.context.close().catch(() => {}) }

try {
  if (wanted('P1')) await check('[P1] замразен таб (CDP) при полуотворен socket → събуждане → възстановяване без презареждане', async () => {
    const { A, B, matchId } = await startMatch('p1')
    try {
      await ev(A, `window.__e2eMarker = 'm-1'`)
      const session = await A.context.newCDPSession(A.page)
      const before = await socketsCreated(A)
      await ev(A, '__halfOpen()')
      await session.send('Page.setWebLifecycleState', { state: 'frozen' })
      await pause(20_000)
      // докато е замразен: ходът минава през B (трафик, който мъртвият socket не доставя)
      await session.send('Page.setWebLifecycleState', { state: 'active' })
      await wait('dead socket replaced after thaw', async () => await socketsCreated(A) > before, 20_000)
      await synced(A, matchId, 20_000)
      expect(await ev<string | null>(A, 'window.__e2eMarker ?? null') === 'm-1', 'page was reloaded')
      note(`нови socket-и след събуждане: ${(await socketsCreated(A)) - before}`)
      const diag = A.logs.filter((line) => line.includes('[svara-recovery]'))
      note(`диагностика: ${diag.map((line) => line.replace('[svara-recovery] ', '')).join(' | ')}`)
      expect(diag.some((line) => line.includes('"evt":"outage_begin"') && line.includes('"cause":"abandon"')), 'no outage_begin(abandon) diagnostic')
      expect(diag.some((line) => line.includes('"evt":"socket_open"')), 'no socket_open diagnostic')
      expect(diag.some((line) => line.includes('"evt":"resolved"')), 'no resolved diagnostic')
    } finally { await closePeers(A, B) }
  })

  if (wanted('P2')) await check('[P2] мачът приключва по време на прекъсването; презареждане → резултатът на този мач', async () => {
    const { A, B, matchId } = await startMatch('p2')
    try {
      await finishWhileAOutage(A, B, matchId)
      await A.context.setOffline(false)
      await A.page.reload({ waitUntil: 'domcontentloaded' })
      await pause(4_000)
      const v = await view(A)
      note(`след презареждане: ${JSON.stringify(v)}`)
      expect(v.matchEnd === 'winner', `result of the finished match was not shown (matchEnd=${v.matchEnd}, lobbyList=${v.lobbyList})`)
    } finally { await closePeers(A, B) }
  })

  if (wanted('P3')) await check('[P3] резултатът е изрично затворен → презареждане → без стар резултат', async () => {
    const { A, B, matchId } = await startMatch('p3')
    try {
      await finishWhileAOutage(A, B, matchId)
      await A.context.setOffline(false)
      await wait('result shown on the same page', async () => await ev<boolean>(A, `!!document.querySelector('[data-svara-match-end="winner"]')`), 15_000)
      await A.page.click('[data-svara-result-exit]')
      await wait('lobby after explicit exit', async () => (await view(A)).matchEnd === null, 8_000)
      await A.page.reload({ waitUntil: 'domcontentloaded' })
      await pause(4_000)
      const v = await view(A)
      note(`след презареждане: ${JSON.stringify(v)}`)
      assert.equal(v.matchEnd, null, 'closed result was reopened')
    } finally { await closePeers(A, B) }
  })

  if (wanted('P4')) await check('[P4] обикновен вход в лобито (нов контекст без маркер) след приключил мач → без стар резултат', async () => {
    const { A, B, matchId } = await startMatch('p4')
    try {
      await ev(B, `__sendLive(${JSON.stringify({ type: 'leave_svara_table', matchId, requestId: randomUUID() })})`)
      await wait('match finished in the database', () => stored(matchId).phase === 'finished', 20_000)
      await pause(2_000)
      const context = await newContext(A.cookie)
      const page = await context.newPage()
      await page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
      await pause(4_000)
      const v = await view(A, page)
      note(`нов контекст /lobby: ${JSON.stringify(v)}`)
      assert.equal(v.matchEnd, null, 'an old finished match was opened on ordinary entry to the lobby')
      await context.close()
    } finally { await closePeers(A, B) }
  })

  if (wanted('P5')) await check('[P5] мачът приключва по време на прекъсването; връзката идва от нов таб (без sessionStorage) → резултатът на този мач', async () => {
    const { A, B, matchId } = await startMatch('p5')
    try {
      await finishWhileAOutage(A, B, matchId)
      await A.context.setOffline(false)
      const page2 = await A.context.newPage()
      watch(A, page2)
      await page2.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
      await pause(4_000)
      const v = await view(A, page2)
      note(`нов таб в същия браузър: ${JSON.stringify(v)}`)
      expect(v.matchEnd === 'winner', `result of the finished match was not shown (matchEnd=${v.matchEnd}, url=${v.url})`)
    } finally { await closePeers(A, B) }
  })

  if (wanted('P7')) await check('[P7] връщане от фонов режим при полуотворен socket → проверка и замяна (без презареждане)', async () => {
    const { A, B, matchId } = await startMatch('p7')
    try {
      await ev(A, "window.__e2eMarker = 'm-7'")
      const before = await socketsCreated(A)
      await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))`)
      await ev(A, '__halfOpen()')
      await pause(6_500)
      await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange'))`)
      try { await wait('replaced after returning to foreground', async () => await socketsCreated(A) > before, 15_000) }
      finally { note('затваряния от клиента: ' + JSON.stringify(await ev(A, '__w.closes')) + ' | ' + A.logs.filter((l) => /svara-recovery|unresponsive/.test(l)).join(' | ')) }
      await synced(A, matchId, 20_000)
      expect(await ev<string | null>(A, 'window.__e2eMarker ?? null') === 'm-7', 'page was reloaded')
    } finally { await closePeers(A, B) }
  })

  if (wanted('P8')) await check('[P8] /health не отговаря, WS е жива 70 s → връзката не се сменя и няма екран', async () => {
    const { A, B, matchId } = await startMatch('p8')
    try {
      await A.context.route(`${origin}/health`, (route) => route.abort())
      const before = await socketsCreated(A)
      try { await pause(70_000) } finally { note('затваряния от клиента: ' + JSON.stringify(await ev(A, '__w.closes')) + ' | ' + A.logs.filter((l) => /svara-recovery|unresponsive/.test(l)).join(' | ')) }
      assert.equal(await socketsCreated(A), before, 'healthy socket replaced because of /health')
      assert.equal(await overlay(A), false, 'disconnect screen shown for a healthy socket')
      await synced(A, matchId)
    } finally { await closePeers(A, B) }
  })

  if (wanted('P9')) await check('[P9] offline→online, после връщане от фонов режим при полуотворен socket в същия мач', async () => {
    const { A, B, matchId } = await startMatch('p9')
    try {
      await ev(A, "window.__e2eMarker = 'm-9'")
      let before = await socketsCreated(A)
      await ev(A, '__halfOpen()')
      await A.context.setOffline(true)
      await wait('disconnect screen shown and dead socket abandoned', async () => await overlay(A) && await liveOpen(A) === 0, 3_000)
      await pause(3_000)
      await A.context.setOffline(false)
      await wait('reconnected after online', async () => await socketsCreated(A) > before, 10_000)
      await synced(A, matchId)
      note('след [C]: затваряния ' + JSON.stringify(await ev(A, '__w.closes')) + ' | ' + A.logs.filter((l) => /svara-recovery/.test(l)).slice(-6).join(' | '))
      before = await socketsCreated(A)
      await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))`)
      await ev(A, '__halfOpen()')
      await pause(6_500)
      await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange'))`)
      try { await wait('replaced after returning to foreground', async () => await socketsCreated(A) > before, 15_000) }
      finally { note('след [E]: затваряния ' + JSON.stringify(await ev(A, '__w.closes')) + ' | ' + A.logs.filter((l) => /svara-recovery|unresponsive/.test(l)).slice(-8).join(' | ')) }
      await synced(A, matchId, 20_000)
    } finally { await closePeers(A, B) }
  })

  if (wanted('P6') && !withFlags) console.log('         [P6] пропуснат: изисква --flags (svaraCtx + supervisor)')
  if (wanted('P6') && withFlags) await check('[P6] висящо свързване (път без отговор) по време на мач → пътят се възстановява → връзката се подновява сама', async () => {
    const { A, B, matchId } = await startMatch('p6')
    try {
      await ev(A, "window.__e2eMarker = 'm-6'")
      const before = await socketsCreated(A)
      pathDead = true
      await ev(A, '__halfOpen()')
      await wait('A is reconnecting through the dead path', async () => await socketsCreated(A) > before && await liveOpen(A) === 0, 30_000)
      await pause(25_000)
      note('socket-и по време на дупката: ' + ((await socketsCreated(A)) - before) + ' (watchdog 9 s → прекъсва и опитва наново)')
      expect((await socketsCreated(A)) - before >= 2, 'the hanging socket was never aborted/retried')
      pathDead = false
      const restoredAt = Date.now()
      try { await synced(A, matchId, 45_000) } finally { note('възстановяване след ' + Math.round((Date.now() - restoredAt) / 100) / 10 + ' s след връщането на пътя') }
      expect(await ev<string | null>(A, 'window.__e2eMarker ?? null') === 'm-6', 'page was reloaded')
    } finally { pathDead = false; await closePeers(A, B) }
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  blackhole.close()
  await backend.stop().catch((error) => console.error('backend stop:', error))
  await isolated.cleanup().catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

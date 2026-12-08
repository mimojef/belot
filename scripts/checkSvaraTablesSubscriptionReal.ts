/**
 * Етап 6Б6Б — абонаментът за лобито на „Свара“ с РЕАЛЕН backend/WS/SQLite и
 * реален build на клиента в Chromium (main.ts → createGameServerClient →
 * сървъра). Записват се изпратените и получените WS кадри на браузъра.
 *
 *  [1] Основно лоби: само subscribe_svara_waiting_tables_count (без пълния
 *      списък); значката следва svara_waiting_tables_count.
 *  [2] Навигация в приложението към /games/svara: пълният списък; нова маса
 *      се вижда в списъка.
 *  [3] Обратно към лобито: броячът едва след отложеното освобождаване; после
 *      промяна → брояч (не списък), значката се обновява.
 *  [4] Бързо излизане и връщане → без отписване.
 *  [5] Презареждане на /games/svara → само пълният списък; на / → само брояч.
 *  [6] Втори таб (същата сесия): новата връзка — брояч; старата е изместена.
 *
 *   --skip-build   без tsc/vite build
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const RELEASE_MS = 2000
type Frame = Record<string, any>
type Peer = { name: string; id: string; context: BrowserContext; page: Page; sent: Frame[]; received: Frame[]; faults: string[] }

console.log('Svara lobby subscription modes — real backend/WS/SQLite/Chromium (Етап 6Б6Б)')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const isolated = await createIsolatedSvaraRoot(root)
let backend: Awaited<ReturnType<typeof startIsolatedSvaraBackend>> | undefined
let gateway: Awaited<ReturnType<typeof startSvaraGateway>> | undefined
let origin = ''
const contexts: BrowserContext[] = []
let passed = 0
const ok = (name: string) => { passed++; console.log(`  ✓ ${name}`) }
const db = <T>(fn: (value: DatabaseSync) => T) => { const value = new DatabaseSync(isolated.dbFile); try { return fn(value) } finally { value.close() } }

async function register(): Promise<{ cookie: string; id: string }> {
  db((d) => d.exec('DELETE FROM registration_rate_limit_events'))
  const email = `svara-sub-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend!.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraSub1!x', displayName: `SB${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  return { cookie: response.headers.getSetCookie()[0]!.split(';')[0]!, id: body.session.profile.profileId }
}
async function newContext(cookie: string): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 420, height: 900 }, isMobile: true, hasTouch: true })
  const separator = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript('globalThis.__name = (target) => target; globalThis.__svaraSockets = []; const Native = WebSocket; globalThis.WebSocket = new Proxy(Native, { construct(target, args) { const s = new target(...args); globalThis.__svaraSockets.push(s); return s } });')
  contexts.push(context)
  return context
}
async function addPage(name: string, id: string, context: BrowserContext): Promise<Peer> {
  const page = await context.newPage(), peer: Peer = { name, id, context, page, sent: [], received: [], faults: [] }
  page.on('pageerror', (e) => peer.faults.push(e.message))
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => { try { peer.sent.push(JSON.parse(String(payload))) } catch { /* */ } })
    socket.on('framereceived', ({ payload }) => { try { peer.received.push(JSON.parse(String(payload))) } catch { /* */ } })
  })
  return peer
}
const path = (p: Peer) => new URL(p.page.url()).pathname
async function open(p: Peer, url: string) {
  const offset = p.received.length
  await p.page.goto(`${origin}${url}`, { waitUntil: 'domcontentloaded' })
  await wait(`${p.name} connected`, () => p.received.slice(offset).some((f) => f.type === 'connected'), 15_000)
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await pause(800)
}
async function navigateInApp(p: Peer, url: string) {
  await p.page.evaluate((target) => { history.pushState({}, '', target); dispatchEvent(new PopStateEvent('popstate')) }, url)
  await wait(`${p.name} in-app ${url}`, () => path(p) === url, 5_000)
}
const sentTypes = (p: Peer, from = 0) => p.sent.slice(from).map((f) => f.type as string).filter((t) => t === 'request_svara_tables_list' || t === 'subscribe_svara_waiting_tables_count')
const received = (p: Peer, type: string, from = 0) => p.received.slice(from).filter((f) => f.type === type)
const badge = (p: Peer) => p.page.evaluate(() => {
  const row = document.querySelector('[data-lobby-svara-private-row="1"]')
  const pill = row ? [...row.querySelectorAll('span[aria-hidden="true"]')].find((s) => /^\d+\+?$/.test(s.textContent?.trim() ?? '')) : null
  return pill?.textContent?.trim() ?? null
})
// Създателят — отделен браузър (неговите заявки минават през същия сървър).
async function request(p: Peer, message: Record<string, unknown>): Promise<Frame> {
  const requestId = randomUUID(), offset = p.received.length
  await p.page.evaluate((frame) => {
    const sockets = (globalThis as unknown as { __svaraSockets: WebSocket[] }).__svaraSockets.filter((s) => s.readyState === WebSocket.OPEN)
    sockets[sockets.length - 1]!.send(JSON.stringify(frame))
  }, { ...message, requestId })
  await wait(`${p.name} ${String(message.type)} reply`, () => p.received.slice(offset).some((f) => f.requestId === requestId), 8_000)
  const reply = p.received.slice(offset).find((f) => f.requestId === requestId)!
  assert.notEqual(reply.type, 'svara_lobby_error', `${p.name} ${String(message.type)}: ${reply.code}`)
  return reply
}
const createTable = async (p: Peer) => (await request(p, { type: 'create_svara_table', capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual' })).table.matchId as string
const leaveTable = (p: Peer, matchId: string) => request(p, { type: 'leave_svara_table', matchId })

try {
  backend = await startIsolatedSvaraBackend(isolated, {})
  gateway = await startSvaraGateway(join(root, 'dist'), () => backend?.port ?? null)
  origin = `http://${host}:${gateway.port}`
  db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
  const ua = await register(), ub = await register(), uc = await register()
  const a = await addPage('a', ua.id, await newContext(ua.cookie))
  const b = await addPage('b', ub.id, await newContext(ub.cookie))
  const c = await addPage('c', uc.id, await newContext(uc.cookie))
  await open(b, '/games/svara')
  await open(c, '/games/svara')

  // [1]
  {
    await open(a, '/')
    await wait('[1] count', () => received(a, 'svara_waiting_tables_count').length > 0, 8_000)
    assert.deepEqual(sentTypes(a), ['subscribe_svara_waiting_tables_count'])
    assert.equal(received(a, 'svara_tables_list').length, 0)
    assert.equal(await badge(a), null)
    const offset = a.received.length
    const m1 = await createTable(b)
    await wait('[1] count 1', () => received(a, 'svara_waiting_tables_count', offset).some((f) => f.count === 1), 8_000)
    await wait('[1] badge 1', async () => await badge(a) === '1', 5_000)
    assert.equal(received(a, 'svara_tables_list', offset).length, 0)
    ok('[1] основно лоби: само брояч (без пълния списък); значката = 1 след нова маса')

    // [2]
    const sentAt = a.sent.length, recvAt = a.received.length
    await navigateInApp(a, '/games/svara')
    await wait('[2] list', () => received(a, 'svara_tables_list', recvAt).length > 0, 10_000)
    assert.deepEqual(sentTypes(a, sentAt).slice(0, 1), ['request_svara_tables_list'])
    const m2 = await createTable(c)
    await wait('[2] list with 2 waiting', () => received(a, 'svara_tables_list', recvAt).some((f) => f.tables.filter((t: any) => t.phase === 'lobby').length === 2), 8_000)
    assert.equal(received(a, 'svara_waiting_tables_count', recvAt).length, 0)
    ok('[2] навигация към /games/svara: пълният списък; новата маса пристига в списъка, без брояч')

    // [3]
    const s3 = a.sent.length, r3 = a.received.length
    await navigateInApp(a, '/')
    await pause(500)
    assert.deepEqual(sentTypes(a, s3), [], 'no immediate unsubscribe')
    await wait('[3] release', () => sentTypes(a, s3).length > 0, RELEASE_MS + 3_000)
    assert.deepEqual(sentTypes(a, s3), ['subscribe_svara_waiting_tables_count'])
    await wait('[3] count 2', () => received(a, 'svara_waiting_tables_count', r3).some((f) => f.count === 2), 5_000)
    const r3b = a.received.length
    await leaveTable(c, m2)
    await wait('[3] count 1', () => received(a, 'svara_waiting_tables_count', r3b).some((f) => f.count === 1), 8_000)
    await wait('[3] badge 1', async () => await badge(a) === '1', 5_000)
    await pause(300)
    assert.equal(received(a, 'svara_tables_list', r3b).length, 0, 'no list after release')
    ok('[3] обратно в лобито: брояч след освобождаването (не веднага); после само брояч, значката се обновява')

    // [4]
    await navigateInApp(a, '/games/svara')
    await wait('[4] list', () => received(a, 'svara_tables_list', r3b).length > 0, 10_000)
    const s4 = a.sent.length
    await navigateInApp(a, '/'); await pause(400); await navigateInApp(a, '/games/svara')
    await pause(RELEASE_MS + 1_000)
    assert.ok(!sentTypes(a, s4).includes('subscribe_svara_waiting_tables_count'), JSON.stringify(sentTypes(a, s4)))
    const r4 = a.received.length
    const m3 = await createTable(c)
    await wait('[4] still full', () => received(a, 'svara_tables_list', r4).length > 0, 8_000)
    ok('[4] бързо излизане и връщане → без отписване; списъкът продължава')

    // [5]
    const s5 = a.sent.length
    await open(a, '/games/svara')
    await wait('[5] list after reload', () => sentTypes(a, s5).length > 0, 8_000)
    await pause(RELEASE_MS + 500)
    assert.deepEqual(sentTypes(a, s5), ['request_svara_tables_list'], JSON.stringify(sentTypes(a, s5)))
    const s5b = a.sent.length
    await open(a, '/')
    await wait('[5] count after reload', () => sentTypes(a, s5b).length > 0, 8_000)
    await pause(RELEASE_MS + 500)
    assert.deepEqual(sentTypes(a, s5b), ['subscribe_svara_waiting_tables_count'], JSON.stringify(sentTypes(a, s5b)))
    await wait('[5] badge 2', async () => await badge(a) === '2', 5_000)
    ok('[5] презареждане: /games/svara → само пълен списък; / → само брояч, значката е вярна')

    // [6] втори таб на същата сесия
    const a2 = await addPage('a2', ua.id, a.context)
    await open(a2, '/')
    await wait('[6] a2 count', () => received(a2, 'svara_waiting_tables_count').some((f) => f.count === 2), 8_000)
    await wait('[6] a displaced', () => a.received.some((f) => f.type === 'session_displaced'), 8_000)
    const r6 = a2.received.length
    await leaveTable(c, m3)
    await wait('[6] a2 count 1', () => received(a2, 'svara_waiting_tables_count', r6).some((f) => f.count === 1), 8_000)
    ok('[6] втори таб: новата връзка — брояч; старата е изместена')

    await leaveTable(b, m1)
    for (const p of [a, a2, b, c]) assert.deepEqual(p.faults, [], `${p.name}: ${p.faults.join('; ')}`)
    ok('без JS грешки')
  }
  console.log(`\nSvara lobby subscription (real browser): ${passed} passed, 0 failed`)
} catch (cause) {
  console.error('  ✗', cause)
  console.log(`\nSvara lobby subscription (real browser): ${passed} passed, 1 failed`)
  process.exitCode = 1
} finally {
  for (const context of contexts) await context.close().catch(() => {})
  await browser.close().catch(() => {})
  await gateway?.close().catch(() => {})
  await backend?.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
}

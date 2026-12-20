/**
 * checkConnectionSupervisorE2E.ts — S2Б (net-recovery): ConnectionSupervisor в реалното приложение (Chromium + изолиран бекенд +
 * продукционен bundle). Между gateway-а и бекенда стои TCP прокси, което управлява ИСТИНСКОТО WebSocket свързване:
 * `hang` (рукостискането никога не отговаря → браузърът остава в CONNECTING), `delay` (бавна, но работеща връзка) и
 * `blackhole` (вече отворена връзка замлъква — сокетът остава OPEN, както при заспало устройство или смяна Wi-Fi ↔ мобилна мрежа).
 * Флаговете се включват през ИСТИНСКИЯ файл `database/diagnostics/net-flags.json`. Броячите се четат от реда `[net-diag]`
 * (телеметрията, cohort 100%), който страницата праща при скриване.
 *
 *  Фаза 0 — флаговете по подразбиране:
 *   [E0] досегашното поведение: висящо CONNECTING не се прекъсва (няма watchdog)
 *  Фаза 1 — supervisor = 100:
 *   [E1] T-SV1  висящо CONNECTING (след срив) → watchdog след ~9 s, един опит наведнъж, нов опит с backoff; връзката се възстановява; без reload; counters.watchdog
 *   [E2] бавна, но работеща връзка (рукостискане 5 s) → без прекъсване; точно един опит; watchdog 0
 *   [E3] T-SV3  офлайн: няма опити (и няма нови сокети); online → опит до ~2 s
 *   [E4] T-SV3  скрита страница: няма опити; видима → опит до ~2 s
 *   [E5] T-SV6  висящо първоначално свързване при зареждане (флагът е „последно известен“) → watchdog, без reload
 *  Фаза 2 — supervisor + wakeAct = 100:
 *   [E6] T-SV5  замлъкнала отворена връзка + смяна на мрежата → ping 3 s + потвърждаващ ping → изоставяне → възстановяване; без reload; liveAbandon/wakeSuspect
 *   [E7] T-SV5  замлъкнала връзка + online/видима страница (събуждане след сън) → същото
 *  Фаза 3 — supervisor + wakeObserve = 100 (без wakeAct):
 *   [E8] T-SV6  същият сценарий само се брои (wakeSuspect), без действие
 *  Фаза 4 — здрава връзка:
 *   [E9]        wakeAct при ЗДРАВА връзка (скорошен трафик/отговор на ping) → нищо не се прекъсва
 *   [E10]       без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkConnectionSupervisorE2E.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const ONLY = process.env.SUPERVISOR_E2E_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckConnectionSupervisorE2E\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// ─── TCP прокси gateway → бекенд, което управлява само WebSocket рукостискането ──────────────────
type Pair = { client: net.Socket; upstream: net.Socket; isWs: boolean; dead: boolean }
function startProxy(targetPort: number) {
  const stats = { wsAttempts: 0 }
  const control = { mode: 'pass' as 'pass' | 'hang' | 'delay', delayMs: 0 }
  const pairs = new Set<Pair>()
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client); client.once('close', () => sockets.delete(client)); client.on('error', () => {})
    // Връзката към бекенда се отваря ЛЕНИВО (при първото предавано парче): висящото рукостискане не бива да държи празна
    // TCP връзка към бекенда — той я затваря след няколко секунди и това би „помогнало“ на браузъра да се откаже.
    let upstream: net.Socket | null = null
    const pair: Pair = { client, upstream: null as unknown as net.Socket, isWs: false, dead: false }
    pairs.add(pair)
    let hung = false
    let hold: Buffer[] | null = null
    const open = (): net.Socket => {
      if (upstream !== null) return upstream
      const created = net.connect(targetPort, '127.0.0.1')
      upstream = created; pair.upstream = created; sockets.add(created)
      created.once('close', () => { sockets.delete(created); client.destroy() }); created.on('error', () => client.destroy())
      created.on('data', (chunk) => { if (!pair.dead) client.write(chunk) })
      return created
    }
    client.on('data', (chunk) => {
      if (pair.dead || hung) return
      if (!pair.isWs && chunk.toString('latin1', 0, 8).startsWith('GET /ws')) {
        stats.wsAttempts += 1
        if (control.mode === 'hang') { hung = true; return } // рукостискането никога не стига до бекенда
        pair.isWs = true
        if (control.mode === 'delay') {
          hold = [chunk]
          setTimeout(() => { for (const part of hold ?? []) open().write(part); hold = null }, control.delayMs)
          return
        }
      }
      if (hold !== null) { hold.push(chunk); return }
      open().write(chunk)
    })
    client.once('close', () => { pairs.delete(pair); upstream?.destroy() })
  })
  return new Promise<{ port: number; stats: typeof stats; control: typeof control; blackhole: () => number; closeAll: () => void; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: (server.address() as net.AddressInfo).port, stats, control,
      /** Всички текущи WebSocket връзки замлъкват (нищо не се предава в нито една посока), без да се затварят. */
      blackhole: () => { let n = 0; for (const pair of pairs) if (pair.isWs) { pair.dead = true; n += 1 } return n },
      /** Затваря всички WebSocket връзки (като рестарт/срив на сървъра). */
      closeAll: () => { for (const pair of pairs) if (pair.isWs) { pair.client.destroy(); pair.upstream?.destroy() } },
      close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((done) => server.close(() => done())) },
    }))
  })
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], received: [], log: [], doc: Math.random().toString(36).slice(2), maxLive: 0 }; globalThis.__w = W; const t0 = Date.now();
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  W.maxLive = Math.max(W.maxLive, W.sockets.filter((s) => s.readyState <= 1).length);
  const idx = W.sockets.length - 1; W.log.push([Date.now() - t0, 'new', idx]);
  socket.addEventListener('close', (e) => W.log.push([Date.now() - t0, 'close', idx, e.code]));
  socket.addEventListener('open', () => W.log.push([Date.now() - t0, 'open', idx]));
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (f.type === 'net_flags' || f.type === 'connected') W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__setHidden = (hidden) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') }); document.dispatchEvent(new Event('visibilitychange')); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const diagnosticsDir = (dir: string) => join(dir, 'database', 'diagnostics')
const isolated = await createIsolatedSvaraRoot(root)
await mkdir(diagnosticsDir(isolated.serverDir), { recursive: true })
const flagsFile = join(diagnosticsDir(isolated.serverDir), 'net-flags.json')
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
// Прокситo е ПРЕД gateway-а (страницата ползва порта му): gateway-ът не може да държи висящо рукостискане (затваря го след няколко секунди).
const gateway = await startSvaraGateway(join(root, 'dist'), backend.port)
const proxy = await startProxy(gateway.port)
const origin = `http://${host}:${proxy.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { tag: string; context: BrowserContext; page: Page; errors: string[]; reloads: string[] }
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const OVERLAY = '[data-offline-overlay="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const viaOf = (url: string) => new URL(url).searchParams.get('via')

async function peer(tag: string): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `supervisor-${tag}-${randomUUID()}@example.test`, password: 'Supervisor1!', displayName: `SV${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, context, page, errors: [], reloads: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) p.reloads.push(req.url()) })
  await gotoLobby(p)
  return p
}
async function gotoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await p.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  await wait(`${p.tag} live socket`, async () => await liveSockets(p) >= 1 && await ev<boolean>(p, '__w.sockets.some((s) => s.readyState === 1)'), 20_000)
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const socketsTotal = (p: Peer) => ev<number>(p, '__w.sockets.length')
const liveSockets = (p: Peer) => ev<number>(p, '__w.sockets.filter((s) => s.readyState <= 1).length')
const isOpen = (p: Peer) => ev<boolean>(p, '__w.sockets.at(-1)?.readyState === 1')
const isConnecting = (p: Peer) => ev<boolean>(p, '__w.sockets.at(-1)?.readyState === 0')
const docOf = (p: Peer) => ev<string>(p, '__w.doc')
const hasFlag = (p: Peer, name: string, value: number) => ev<boolean>(p, `__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`)
const connectedFrames = (p: Peer) => ev<number>(p, `__w.received.filter((f) => f.type === 'connected').length`)
/** Броячите на страницата: тя ги праща при скриване (cohort 100%) — реда `[net-diag]` в лога на бекенда. */
async function counters(p: Peer): Promise<Record<string, number>> {
  const before = netDiagLines().length
  await ev(p, '__setHidden(true)')
  await wait('резюме на страницата', async () => netDiagLines().length > before, 10_000)
  return netDiagLines().at(-1)!.c ?? {}
}
function netDiagLines(): Array<{ c?: Record<string, number>; f?: string[] }> {
  return backend.output().split('\n').filter((l) => l.startsWith('[net-diag] ') && !l.includes('"suppressed"'))
    .map((l) => { try { return JSON.parse(l.slice('[net-diag] '.length)) } catch { return null } }).filter((x): x is NonNullable<typeof x> => x !== null)
}
async function ready(p: Peer, flagName: string, value: number): Promise<void> { await wait(`флаг ${flagName} при ${p.tag}`, async () => await hasFlag(p, flagName, value), 20_000) }
const closeAllAttempts = () => proxy.closeAll()

try {
  const peers: Peer[] = []
  const mk = async (tag: string) => { const p = await peer(tag); peers.push(p); return p }
  const release = async (p: Peer) => { proxy.control.mode = 'pass'; await p.context.close().catch(() => undefined) }

  // ═══ Фаза 0: флаговете по подразбиране (няма файл) ═══════════════════════════
  await check('[E0] по подразбиране: висящо CONNECTING не се прекъсва (няма watchdog); нищо от S2Б не действа', async () => {
    const p = await mk('e0')
    try {
    proxy.control.mode = 'hang'
    const attemptsBefore = proxy.stats.wsAttempts
    closeAllAttempts()
    await wait('опит, който виси', async () => proxy.stats.wsAttempts > attemptsBefore && await isConnecting(p), 15_000)
    const total = await socketsTotal(p)
    await settle(12_000) // над 9 s: ако имаше watchdog, сокетът щеше да е прекъснат
    assert.equal(await isConnecting(p), true, 'без watchdog висящият сокет остава CONNECTING')
    assert.equal(await socketsTotal(p), total, 'и не се прави нов опит (един висящ сокет)')
    } finally { await release(p) }
  })

  // ═══ Фаза 1: supervisor = 100 ═════════════════════════════════════════════════
  await setFlags({ supervisor: 100, telemetry: 100, firstConnectNoReload: 100 })
  await settle(1_500)

  await check('[E1] T-SV1 висящо CONNECTING след срив → watchdog след ~9 s, един опит наведнъж, нов опит с backoff; възстановява се без reload', async () => {
    const p = await mk('e1'); await ready(p, 'supervisor', 100)
    await ev(p, 'window.__marker = "same-document"')
    const doc = await docOf(p)
    proxy.control.mode = 'hang'
    const attemptsBefore = proxy.stats.wsAttempts, socketsBefore = await socketsTotal(p)
    const dropAt = Date.now()
    closeAllAttempts()
    await wait('първият опит (висящ)', async () => proxy.stats.wsAttempts === attemptsBefore + 1 && await isConnecting(p), 15_000)
    const firstAt = Date.now()
    await settle(6_500)
    assert.equal(proxy.stats.wsAttempts, attemptsBefore + 1, 'докато тече опит (под 9 s) няма втори — един опит наведнъж')
    assert.equal(await isConnecting(p), true)
    // след ~9 s watchdog-ът прекъсва; следващият опит е по backoff (не мигновен)
    await wait('watchdog прекъсва висящия сокет', async () => (await ev<number>(p, '__w.sockets.filter((s) => s.readyState === 0).length')) === 0 || proxy.stats.wsAttempts > attemptsBefore + 1, 8_000)
    const abortedAfter = Date.now() - firstAt
    assert.ok(abortedAfter >= 8_000 && abortedAfter <= 11_500, `watchdog ≈9 s след началото на опита: ${abortedAfter} ms`)
    proxy.control.mode = 'pass' // следващият опит минава
    await wait('възстановено', async () => await isOpen(p) && (await connectedFrames(p)) >= 2, 30_000)
    assert.equal(p.reloads.length, 0, 'без reload'); assert.equal(await docOf(p), doc); assert.equal(await ev<string>(p, 'window.__marker'), 'same-document')
    assert.equal(await ev<number>(p, '__w.maxLive'), 1, 'никога два живи сокета (един опит наведнъж)')
    const attempts = proxy.stats.wsAttempts - attemptsBefore, created = (await socketsTotal(p)) - socketsBefore
    assert.equal(created, attempts, `всеки започнат сокет е един опит към сървъра (${created} ≈ ${attempts}) — няма паралелни опити`)
    assert.ok(Date.now() - dropAt < 40_000)
    assert.equal(await liveSockets(p), 1)
    const c = await counters(p)
    assert.ok((c.watchdog ?? 0) >= 1, `брояч watchdog: ${JSON.stringify(c)}`)
    await release(p)
  })

  await check('[E2] бавна, но работеща връзка (рукостискане 5 s) → без прекъсване; точно един опит; watchdog 0', async () => {
    const p = await mk('e2'); await ready(p, 'supervisor', 100)
    proxy.control.mode = 'delay'; proxy.control.delayMs = 5_000
    const attemptsBefore = proxy.stats.wsAttempts
    closeAllAttempts()
    await wait('възстановено въпреки бавното рукостискане', async () => await isOpen(p) && (await connectedFrames(p)) >= 2, 40_000)
    assert.equal(proxy.stats.wsAttempts - attemptsBefore, 1, 'един опит — не е прекъснат като „висящ“')
    assert.equal(p.reloads.length, 0)
    const c = await counters(p)
    assert.equal(c.watchdog ?? 0, 0, `watchdog не е задействан: ${JSON.stringify(c)}`)
    await release(p)
  })

  await check('[E3] T-SV3 офлайн: няма опити (няма нови сокети); при online — опит до ~2 s и възстановяване', async () => {
    const p = await mk('e3'); await ready(p, 'supervisor', 100)
    await p.context.setOffline(true)
    closeAllAttempts()
    await wait('прекъсване', async () => (await liveSockets(p)) === 0, 10_000)
    const total = await socketsTotal(p)
    await settle(10_000)
    assert.equal(await socketsTotal(p), total, 'докато е офлайн — нито един нов опит (без polling/стормове)')
    await p.context.setOffline(false)
    const backOnline = Date.now()
    await wait('опит след online', async () => (await socketsTotal(p)) > total, 5_000)
    assert.ok(Date.now() - backOnline <= 3_500, `опитът е бърз (≤~2 s разпръскване): ${Date.now() - backOnline}`)
    await wait('възстановено', async () => await isOpen(p), 20_000)
    assert.equal(p.reloads.length, 0)
    await release(p)
  })

  await check('[E4] T-SV3 скрита страница: няма опити; видима → опит до ~2 s', async () => {
    const p = await mk('e4'); await ready(p, 'supervisor', 100)
    await ev(p, '__setHidden(true)')
    closeAllAttempts()
    await wait('прекъсване', async () => (await liveSockets(p)) === 0, 10_000)
    const total = await socketsTotal(p)
    await settle(8_000)
    assert.equal(await socketsTotal(p), total, 'скрита страница — без опити')
    await ev(p, '__setHidden(false)')
    const visibleAt = Date.now()
    await wait('опит след видима страница', async () => (await socketsTotal(p)) > total, 5_000)
    assert.ok(Date.now() - visibleAt <= 3_500, `бърз опит при връщане: ${Date.now() - visibleAt}`)
    await wait('възстановено', async () => await isOpen(p), 20_000)
    assert.equal(p.reloads.length, 0)
    await release(p)
  })

  await check('[E5] T-SV6 висящо първоначално свързване при зареждане (флагът е „последно известен“) → watchdog, без reload', async () => {
    const p = await mk('e5'); await ready(p, 'supervisor', 100); await ready(p, 'firstConnectNoReload', 100)
    await settle(1_000) // записва се „последно известното“ състояние
    proxy.control.mode = 'hang'
    const attemptsBefore = proxy.stats.wsAttempts
    const reloadsBefore = p.reloads.length
    await p.page.reload({ waitUntil: 'domcontentloaded' }) // нова страница: рукостискането на сокета виси от самото начало
    await p.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    await wait('висящ първи опит', async () => proxy.stats.wsAttempts > attemptsBefore && await isConnecting(p), 20_000)
    const startedAt = Date.now()
    await ev(p, 'window.__marker = "boot-doc"')
    await wait('watchdog прекъсва висящото първоначално свързване', async () => proxy.stats.wsAttempts > attemptsBefore + 1 || !(await isConnecting(p)), 20_000)
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed >= 7_500 && elapsed <= 14_000, `≈9 s: ${elapsed}`)
    proxy.control.mode = 'pass'
    await wait('свързано без reload', async () => await isOpen(p) && (await connectedFrames(p)) >= 1, 40_000)
    assert.equal(p.reloads.length, reloadsBefore, 'без reload (via=ws/health)'); assert.equal(await ev<string>(p, 'window.__marker'), 'boot-doc', 'същият документ')
    await wait('екранът е махнат', async () => (await p.page.locator(OVERLAY).count()) === 0, 15_000)
    await release(p)
  })

  // ═══ Фаза 2: supervisor + wakeAct ═════════════════════════════════════════════
  await setFlags({ supervisor: 100, wakeAct: 100, wakeObserve: 100, telemetry: 100 })
  await settle(1_500)

  const silentThenSignal = async (p: Peer, signal: string): Promise<{ doc: string; socketsBefore: number }> => {
    await ev(p, 'window.__marker = "alive-doc"')
    const doc = await docOf(p)
    const socketsBefore = await socketsTotal(p)
    assert.equal(proxy.blackhole() >= 1, true, 'връзката замлъква (замразена опашка), сокетът остава OPEN')
    await settle(3_000) // тишина ≥2 s (праг на проверката)
    assert.equal(await isOpen(p), true, 'браузърът още смята сокета за отворен')
    await ev(p, signal)
    return { doc, socketsBefore }
  }

  await check('[E6] T-SV5 замлъкнала отворена връзка + смяна на мрежата (Wi-Fi ↔ мобилна) → ping 3 s → изоставяне → възстановяване; без reload', async () => {
    const p = await mk('e6'); await ready(p, 'wakeAct', 100)
    const { doc, socketsBefore } = await silentThenSignal(p, `navigator.connection ? navigator.connection.dispatchEvent(new Event('change')) : window.dispatchEvent(new Event('online'))`)
    const t0 = Date.now()
    await wait('нов сокет (изоставен е замлъкналият)', async () => (await socketsTotal(p)) > socketsBefore && await isOpen(p), 30_000)
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 6_000, `не по-рано от два пропуснати срока на ping-а (потвърждаващ опит, 2×3 s): ${elapsed}`); assert.ok(elapsed <= 16_000, `възстановяване до ~(0,25 + 3 + 3 + backoff) s: ${elapsed}`)
    assert.equal(p.reloads.length, 0); assert.equal(await docOf(p), doc); assert.equal(await ev<string>(p, 'window.__marker'), 'alive-doc')
    assert.equal(await liveSockets(p), 1, 'старият замлъкнал сокет е изоставен — един жив сокет')
    const c = await counters(p)
    assert.ok((c.wakeSuspect ?? 0) >= 1 && (c.liveAbandon ?? 0) >= 1, `броячи: ${JSON.stringify(c)}`)
    await release(p)
  })

  await check('[E7] T-SV5 замлъкнала връзка + събуждане след сън (скрита → видима страница) → същото възстановяване', async () => {
    const p = await mk('e7'); await ready(p, 'wakeAct', 100)
    await ev(p, '__setHidden(true)')
    const { doc, socketsBefore } = await silentThenSignal(p, '__setHidden(false)') // „заспало устройство“ се буди
    await wait('нов сокет', async () => (await socketsTotal(p)) > socketsBefore && await isOpen(p), 30_000)
    assert.equal(p.reloads.length, 0); assert.equal(await docOf(p), doc)
    assert.equal(await liveSockets(p), 1, 'старият замлъкнал сокет е изоставен')
    // (броячите не се четат тук: първото скриване на страницата вече изпрати резюмето — ≤1 на 10 мин; те са проверени в [E6])
    await release(p)
  })

  // ═══ Фаза 3: wakeObserve без wakeAct ══════════════════════════════════════════
  await setFlags({ supervisor: 100, wakeObserve: 100, telemetry: 100 })
  await settle(1_500)

  await check('[E8] T-SV6 wakeObserve: същият сценарий само се брои (wakeSuspect), без действие — сокетът остава', async () => {
    const p = await mk('e8'); await ready(p, 'wakeObserve', 100)
    const { socketsBefore } = await silentThenSignal(p, `navigator.connection ? navigator.connection.dispatchEvent(new Event('change')) : window.dispatchEvent(new Event('online'))`)
    await settle(8_000)
    assert.equal(await socketsTotal(p), socketsBefore, 'без действие: няма нов сокет'); assert.equal(await isOpen(p), true, 'замлъкналият сокет не е пипан')
    const c = await counters(p)
    assert.ok((c.wakeSuspect ?? 0) >= 1, `wakeSuspect се брои: ${JSON.stringify(c)}`); assert.equal(c.liveAbandon ?? 0, 0, 'без изоставяне')
    await release(p)
  })

  // ═══ Фаза 4: здрава връзка ═══════════════════════════════════════════════════
  await setFlags({ supervisor: 100, wakeAct: 100, wakeObserve: 100, telemetry: 100 })
  await settle(1_500)

  await check('[E9] wakeAct при ЗДРАВА връзка: събуждане/смяна на мрежата/забавен таймер не прекъсват; ping получава отговор', async () => {
    const p = await mk('e9'); await ready(p, 'wakeAct', 100)
    await ev(p, 'window.__marker = "healthy"')
    const socketsBefore = await socketsTotal(p)
    await settle(2_500) // тишина ≥2 s, но сървърът е жив → ping получава pong
    await ev(p, `(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); if (navigator.connection) navigator.connection.dispatchEvent(new Event('change')); document.dispatchEvent(new Event('visibilitychange')) })()`)
    await settle(6_000)
    assert.equal(await socketsTotal(p), socketsBefore, 'здравата връзка не е прекъсната'); assert.equal(await isOpen(p), true)
    assert.equal(p.reloads.length, 0); assert.equal(await ev<string>(p, 'window.__marker'), 'healthy')
    const c = await counters(p)
    assert.equal(c.liveAbandon ?? 0, 0, `без изоставяне: ${JSON.stringify(c)}`)
    await release(p)
  })

  await check('[E10] без JS грешки', async () => {
    for (const p of peers) assert.equal(p.errors.length, 0, `${p.tag}: ${p.errors.join(' | ')}`)
  })
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await proxy.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
void viaOf
process.exit(failed === 0 ? 0 : 1)

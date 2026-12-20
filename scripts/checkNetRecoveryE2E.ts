/**
 * checkNetRecoveryE2E.ts — S1Φ (net-recovery): реален браузър + реален (изолиран) бекенд.
 *
 * Изолирано копие на сървъра + празна SQLite база (никога реалната), реален Vite dev server с истинския
 * src/main.ts, реален Chromium (scripts/giftBackTestHarness.ts).
 *
 *  Част Б — транспорт (fixture с ИСТИНСКИЯ createGameServerClient + TransportControl, реален WebSocket;
 *           TCP прокси пред бекенда: „виси“ / „забавя първата връзка“ / „пропуска“):
 *   [B1] T-TC1/2/4/6/8: висящо свързване → Retry се коалесира (<2 s); след 2 s `online` → abort + нов сокет;
 *        закъснелият close на стария не променя състоянието; abortConnecting при OPEN е no-op
 *   [B2] T-TC3: abort точно около момента, в който сървърът приема връзката (7 забавяния × реален race) →
 *        един жив сокет, един `connected`, нито един „призрачен“ сокет към бекенда
 *
 *  Част Ф — флагове, аварийно изключване, телеметрия, reload (истинското приложение):
 *   [F1] без файл: `connected` без netFlags; ендпоинтът за телеметрия е изключен (403)
 *   [F2] kill switch: net-diag.off + флаг → 403; след изтриване — приема (проверка най-много веднъж на 30 s)
 *   [F3] T-NF2/3: файл → `net_flags` до отворена страница; нова страница → `connected.netFlags`; редът [net-flags]
 *   [F4] T-NF8: повреден файл → fail-closed (празни флагове) без прекъсване на WS и без reload; възстановяване
 *   [F5] телеметрия: скриване → ЕДИН beacon, ред [net-diag] без лични данни; второ скриване в 10 мин → нищо
 *   [F6] аварийно изключване (празен файл) → флагове {} при всички; ендпоинтът → 403
 *   [F7] T-TL4/6/7/8: оразмерен/повреден/непозволен body, метод, лимит на заявките
 *   [F10] аварийно изключване при АКТИВЕН Белот мач и по време на reconnect: един сокет, без reload/екран, мачът продължава
 *   [F8] T-RG1 (реално): рестарт на бекенда → точно един reload via=restart с новите полета; файлът оцелява рестарт
 *   [F9] без JS грешки; WS не е прекъсван от смяната на флаговете
 *
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkNetRecoveryE2E.ts
 */
import net from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page, WebSocketRoute } from 'playwright'
import { assert, check, finishAndExit, sleep, startGiftBackHarness, type OpenedPage, type TestProfile } from './giftBackTestHarness'
import { parseNetDiagSummary } from '../server/src/diagnostics/netDiagSummary'

console.log('\ncheckNetRecoveryE2E\n')

const DESKTOP = { width: 1280, height: 800 }
const LOBBY_READY = '[data-lobby-private-rooms-card="1"]'
const SUMMARY_PATH = '/api/net-diag/summary'

const h = await startGiftBackHarness()
let exitCode = 0

async function waitUntil(label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, stepMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`timeout (${timeoutMs} ms): ${label}`)
}

// ─── TCP прокси пред бекенда ────────────────────────────────────────────────
type ProxyMode = 'pass' | 'hang' | 'delay-first'
function startProxy(targetPort: number) {
  const stats = { accepted: 0, upstreamOpened: 0, upstreamActive: 0, hungClosed: 0 }
  let mode: ProxyMode = 'pass'
  let delayMs = 0
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    stats.accepted += 1
    const index = stats.accepted
    sockets.add(client)
    client.on('error', () => {})
    client.once('close', () => sockets.delete(client))
    if (mode === 'hang') {
      client.on('data', () => {})
      client.once('close', () => { stats.hungClosed += 1 })
      return
    }
    // Без pause(): иначе FIN-ът на абортнатата връзка не се забелязва. Данните до свързването с бекенда се буферират.
    const early: Buffer[] = []
    let upstream: net.Socket | null = null
    let ready = false
    client.on('data', (chunk) => { if (ready && upstream !== null) upstream.write(chunk); else early.push(chunk) })
    const connectUpstream = (): void => {
      if (client.destroyed) return // браузърът вече е затворил връзката — бекендът никога не я вижда
      const up = net.connect(targetPort, '127.0.0.1')
      upstream = up
      let counted = false
      up.on('error', () => client.destroy())
      up.once('connect', () => {
        counted = true
        stats.upstreamOpened += 1
        stats.upstreamActive += 1
        ready = true
        for (const chunk of early) up.write(chunk)
        early.length = 0
        up.on('data', (chunk) => { client.write(chunk) })
      })
      up.once('close', () => { if (counted) stats.upstreamActive -= 1; client.destroy() })
      client.once('close', () => up.destroy())
    }
    if (mode === 'delay-first' && index === 1) {
      const timer = setTimeout(connectUpstream, delayMs)
      client.once('close', () => clearTimeout(timer))
    } else connectUpstream()
  })
  return new Promise<{
    port: number
    stats: typeof stats
    setMode: (next: ProxyMode, delay?: number) => void
    reset: () => void
    close: () => Promise<void>
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        stats,
        setMode(next, delay = 0) { mode = next; delayMs = delay },
        reset() { stats.accepted = 0; stats.upstreamOpened = 0; stats.hungClosed = 0 },
        close: () => new Promise((done) => { for (const s of sockets) s.destroy(); server.close(() => done()) }),
      })
    })
  })
}

type NetEvent = { at: number; type: string; detail?: string }
type NetHandle = {
  events: NetEvent[]
  info: () => { state: string; epoch: number; startedAt: number | null }
  connect: () => void
  abort: (reason?: string) => boolean
  reconnectNow: (reason: string) => string
  cancelledBackoffs: () => number
}
const evalNet = <T>(page: Page, body: string): Promise<T> => page.evaluate(`(() => { const n = window.__net; ${body} })()`) as Promise<T>
const countEvents = (page: Page, type: string, detail?: string): Promise<number> =>
  evalNet<number>(page, `return n.events.filter((e) => e.type === ${JSON.stringify(type)}${detail === undefined ? '' : ` && e.detail === ${JSON.stringify(detail)}`}).length`)

async function newCookieContext(profile: TestProfile) {
  const context = await h.browser.newContext({ viewport: DESKTOP })
  await context.addCookies([{ name: 'belot_session', value: profile.cookie, url: h.backendOrigin }])
  await context.addInitScript(`try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`)
  return context
}

type Frame = { at: number; type: string; data: any }
const parseFrame = (m: string | Buffer): Frame | null => {
  try { const data = JSON.parse(typeof m === 'string' ? m : m.toString('utf8')); return { at: Date.now(), type: String(data?.type ?? ''), data } } catch { return null }
}
/** Страница, чийто игрови WS минава през route: може да се „пусне“ и върне (реален reconnect) и да се инжектира съобщение. */
async function openRouted(profile: TestProfile) {
  const context = await newCookieContext(profile)
  let blocked = false
  let opened = 0
  let current = null as { page: WebSocketRoute; server: WebSocketRoute } | null
  const received: Frame[] = []
  const sent: Frame[] = []
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    opened += 1
    const server = ws.connectToServer()
    ws.onMessage((m) => { const f = parseFrame(m); if (f) sent.push(f); server.send(m) })
    server.onMessage((m) => { const f = parseFrame(m); if (f) received.push(f); ws.send(m) })
    ws.onClose(() => server.close())
    server.onClose(() => { try { ws.close() } catch { /* вече затворена */ } })
    current = { page: ws, server }
  })
  const page = await context.newPage()
  const errors: string[] = []
  const reloads: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) reloads.push(req.url()) })
  await page.goto(`${h.appOrigin}/lobby`)
  await page.locator(LOBBY_READY).first().waitFor({ state: 'attached', timeout: 25_000 })
  await page.waitForTimeout(800)
  return {
    context, page, received, sent, errors, reloads,
    opened: () => opened,
    inject: (message: unknown) => current?.server.send(JSON.stringify(message)),
    drop() { blocked = true; const c = current; current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) },
    allow() { blocked = false },
  }
}

const flagsDir = join(h.serverDir, 'database', 'diagnostics')
const flagsFile = join(flagsDir, 'net-flags.json')
const offFile = join(flagsDir, 'net-diag.off')
const serverLines = (tag: string): string[] => h.serverOutput().split(/\r?\n/).filter((line) => line.startsWith(tag))
const netFlagsLines = () => serverLines('[net-flags]').map((line) => JSON.parse(line.slice('[net-flags]'.length).trim()) as { rev: number; on?: string[]; invalid?: string })
const netDiagLines = () => serverLines('[net-diag]').map((line) => JSON.parse(line.slice('[net-diag]'.length).trim()) as Record<string, unknown>)
// „connected“ на Vite HMR сокета няма clientId — игровият сървър винаги го праща.
const frames = (p: OpenedPage, type: string) => p.wsReceived.filter((f) => f.type === type && (type !== 'connected' || typeof (f.data as { clientId?: unknown }).clientId === 'string'))
const lastNetFlags = (p: OpenedPage) => frames(p, 'net_flags').at(-1)?.data as { rev: number; flags: Record<string, number> } | undefined

async function postSummary(body: string, extra: { method?: string; path?: string; headers?: Record<string, string> } = {}): Promise<number> {
  const response = await fetch(`${h.backendOrigin}${extra.path ?? SUMMARY_PATH}`, { method: extra.method ?? 'POST', body: (extra.method ?? 'POST') === 'POST' ? body : undefined, headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...(extra.headers ?? {}) } })
  await response.arrayBuffer().catch(() => undefined)
  return response.status
}
const VALID_SUMMARY = { v: 1, at: Math.floor(Date.now() / 1000), build: 'e2e00001', layout: 'd', standalone: 0, vis: { lb: 12, lu: 0, ot: 0 }, f: ['telemetry'], c: { lb_outage: 1 }, h: [1, 0, 0, 0, 0, 0] }

try {
  // ═══ Подготовка: директорията за диагностика трябва да съществува при старта (както на VPS) ═══
  await mkdir(flagsDir, { recursive: true })
  // Случайната маса да се попълва с ботове след 20 s (за F10 — реален Белот мач); рестартът създава и наблюдението на директорията.
  h.db.prepare(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('belot_random_table_wait_seconds', '20') ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`).run()
  await h.restartServer()
  const profileA = await h.register('a')
  const profileB = await h.register('b')

  // ═══ Част Б: транспорт ═══
  const backendPort = Number(new URL(h.backendOrigin).port)
  const proxy = await startProxy(backendPort)
  const fixtureUrl = (query = '') => `${h.appOrigin}/scripts/fixtures/netRecoveryTransportHarness.html?url=${encodeURIComponent(`ws://127.0.0.1:${proxy.port}/ws`)}${query}`
  const fixtureErrors: string[] = []
  async function openFixture() {
    const context = await newCookieContext(profileA)
    const page = await context.newPage()
    page.on('pageerror', (error) => fixtureErrors.push(error.message))
    page.on('console', (message) => {
      // „WebSocket is closed before the connection is established“ е очакваната браузърна бележка при abort на CONNECTING.
      if (message.type() === 'error' && !/WebSocket/i.test(message.text())) fixtureErrors.push(message.text())
    })
    await page.goto(fixtureUrl())
    await page.waitForFunction('typeof window.__net === "object"', null, { timeout: 15_000 })
    return { page, context }
  }

  await check('[B1] T-TC1/2/4/6/8: висящо свързване → Retry се коалесира; `online` след 2 s → abort + нов сокет; стар close не променя състоянието; abort при OPEN е no-op', async () => {
    proxy.reset()
    proxy.setMode('hang')
    const { page, context } = await openFixture()
    try {
      await evalNet<void>(page, 'n.connect()')
      await sleep(300)
      assert((await evalNet<{ state: string }>(page, 'return n.info()')).state === 'connecting', 'висящо свързване')
      // T-TC1: десет клика за ~1 s → нито един abort/нов сокет
      const early: string[] = []
      for (let i = 0; i < 10; i++) { early.push(await evalNet<string>(page, "return n.reconnectNow('user_retry')")); await sleep(80) }
      assert(early.every((r) => r === 'coalesced'), `ранни кликове: ${early.join()}`)
      assert(proxy.stats.accepted === 1 && proxy.stats.hungClosed === 0, `прокси: ${JSON.stringify(proxy.stats)}`)
      // T-TC8: след ≥2 s — реалното събитие `online` → abort на висящия + нов сокет (вече през „пропускане“)
      await sleep(1_300)
      proxy.setMode('pass')
      await evalNet<void>(page, "window.dispatchEvent(new Event('online'))")
      await waitUntil('open', async () => (await countEvents(page, 'open')) === 1 && (await countEvents(page, 'msg', 'connected')) === 1, 8_000)
      assert((await countEvents(page, 'online-result', 'started')) === 1, 'online → started')
      assert(proxy.stats.accepted === 2, `ТОЧНО две TCP връзки: ${JSON.stringify(proxy.stats)}`)
      await waitUntil('висящата връзка е затворена от браузъра', () => proxy.stats.hungClosed === 1, 3_000)
      assert((await evalNet<number>(page, 'return n.info().epoch')) === 2, 'епоха 2')
      assert((await evalNet<number>(page, 'return n.cancelledBackoffs()')) === 1, 'чакащият backoff е отменен веднъж')
      // T-TC4: закъснелият close на абортнатия сокет не е стигнал до приложението
      await sleep(600)
      assert((await countEvents(page, 'close')) === 0, 'стар close не се третира като загуба на връзката')
      assert((await countEvents(page, 'open')) === 1, 'само един open')
      // T-TC6: при OPEN — no-op
      assert((await evalNet<boolean>(page, "return n.abort('x')")) === false, 'abort при OPEN е no-op')
      assert((await evalNet<string>(page, "return n.reconnectNow('user_retry')")) === 'coalesced', 'reconnectNow при OPEN → coalesced')
      await sleep(500)
      assert((await evalNet<{ state: string }>(page, 'return n.info()')).state === 'open' && (await countEvents(page, 'close')) === 0, 'връзката остава жива')
      assert(proxy.stats.upstreamActive === 1, `ТОЧНО една жива връзка към бекенда: ${proxy.stats.upstreamActive}`)
    } finally {
      await context.close()
    }
  })

  await check('[B2] T-TC3: abort около момента на приемане → един жив сокет, един connected, без призрачни връзки (реален race)', async () => {
    const outcomes: string[] = []
    for (const delay of [1_900, 1_980, 2_020, 2_040, 2_060, 2_100, 2_200]) {
      proxy.reset()
      proxy.setMode('delay-first', delay)
      const { page, context } = await openFixture()
      try {
        await evalNet<void>(page, "n.connect(); setTimeout(() => { window.__tcResult = n.reconnectNow('wake') }, 2050)")
        await sleep(2_050 + 1_700)
        const result = await page.evaluate('window.__tcResult') as string
        outcomes.push(`${delay}:${result}`)
        assert(['started', 'coalesced'].includes(result), `резултат ${result}`)
        assert((await evalNet<{ state: string }>(page, 'return n.info()')).state === 'open', `delay=${delay}: не е отворен (${JSON.stringify(proxy.stats)})`)
        assert((await countEvents(page, 'open')) === 1, `delay=${delay}: open ≠ 1`)
        assert((await countEvents(page, 'msg', 'connected')) === 1, `delay=${delay}: connected ≠ 1`)
        assert((await countEvents(page, 'close')) === 0, `delay=${delay}: неочакван close`)
        assert(proxy.stats.upstreamActive === 1, `delay=${delay}: живи връзки към бекенда ${proxy.stats.upstreamActive} (${JSON.stringify(proxy.stats)})`)
      } finally {
        await context.close()
      }
      await waitUntil('живите връзки се изчистват', () => proxy.stats.upstreamActive === 0, 4_000)
    }
    console.log(`  INFO  [B2] резултати (забавяне:резултат): ${outcomes.join(' ')}`)
  })
  await proxy.close()

  // ═══ Част Ф: истинското приложение ═══
  let pageA: OpenedPage | null = null
  let pageB: OpenedPage | null = null
  const errors: string[] = []
  const errorsSources: string[][] = []
  const reloadsOf = new Map<OpenedPage, string[]>()
  const track = (p: OpenedPage, label: string) => {
    const reloads: string[] = []
    reloadsOf.set(p, reloads)
    p.page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`))
    p.page.on('request', (req) => { if (req.url().includes('offlineReload=')) reloads.push(req.url()) })
  }
  const marker = (p: Page) => p.evaluate(`window.__e2eMarker = window.__e2eMarker || 'kept-${Math.random().toString(36).slice(2)}'; window.__e2eMarker`) as Promise<string>
  const beaconRequests: string[] = []

  pageA = await h.openPage(profileA, DESKTOP, '/lobby', LOBBY_READY)
  track(pageA, 'A')
  pageA.page.on('request', (req) => { if (req.url().includes(SUMMARY_PATH)) beaconRequests.push(req.url()) })
  const markerA = await marker(pageA.page)

  await check('[F1] без файл: `connected` без netFlags (rev 0 се пропуска); ендпоинтът за телеметрия е изключен (403)', async () => {
    const connected = frames(pageA!, 'connected')
    assert(connected.length >= 1, 'connected получен')
    assert(!('netFlags' in (connected[0]!.data as object)), `connected.netFlags: ${JSON.stringify((connected[0]!.data as Record<string, unknown>).netFlags)}`)
    assert(frames(pageA!, 'net_flags').length === 0, 'няма net_flags')
    assert((await postSummary(JSON.stringify(VALID_SUMMARY))) === 403, 'телеметрията е изключена при флаг 0')
    assert(serverLines('[net-flags]').length === 0, 'няма [net-flags] ред без файл')
  })

  let rev1 = 0
  await check('[F2] kill switch: net-diag.off при включен флаг → 403', async () => {
    await writeFile(offFile, 'off', 'utf8')
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100, ludoCtx: 30 } }), 'utf8')
    await waitUntil('net_flags до A', () => lastNetFlags(pageA!) !== undefined, 8_000)
    assert((await postSummary(JSON.stringify(VALID_SUMMARY))) === 403, 'при net-diag.off → 403 (първата проверка на файла)')
  })
  const killSwitchCheckedAt = Date.now()

  await check('[F3] T-NF2/3: net_flags до отворена страница (rev, флагове, без други полета); нова страница получава connected.netFlags; ред [net-flags]', async () => {
    const live = lastNetFlags(pageA!)!
    rev1 = live.rev
    assert(Number.isInteger(live.rev) && live.rev > 0, `rev ${live.rev}`)
    assert(JSON.stringify(live.flags) === JSON.stringify({ telemetry: 100, ludoCtx: 30 }) || (live.flags.telemetry === 100 && live.flags.ludoCtx === 30 && Object.keys(live.flags).length === 2), JSON.stringify(live.flags))
    assert(Object.keys(frames(pageA!, 'net_flags')[0]!.data as object).sort().join() === 'flags,rev,type', 'форма на съобщението')
    pageB = await h.openPage(profileB, DESKTOP, '/lobby', LOBBY_READY)
    track(pageB, 'B')
    const connectedB = frames(pageB, 'connected')[0]!.data as { netFlags?: { rev: number; flags: Record<string, number> } }
    assert(connectedB.netFlags?.rev === rev1 && connectedB.netFlags.flags.telemetry === 100 && connectedB.netFlags.flags.ludoCtx === 30, `B connected.netFlags=${JSON.stringify(connectedB.netFlags)} rev1=${rev1} кадри=${pageB.wsReceived.map((f) => f.type).join()} сървър=${JSON.stringify(netFlagsLines())}`)
    const lines = netFlagsLines()
    assert(lines.length >= 1 && lines.at(-1)!.rev === rev1 && lines.at(-1)!.on!.join() === 'ludoCtx,telemetry', JSON.stringify(lines))
    assert(frames(pageA!, 'net_flags').length === 1 && frames(pageB, 'net_flags').length === 0, 'live до A точно веднъж; B няма нужда')
  })
  const markerB = await marker(pageB!.page)

  await check('[F4] T-NF8: повреден файл → fail-closed (празни флагове) за всички, без прекъсване на WS/reload; възстановяване', async () => {
    const before = lastNetFlags(pageA!)!.rev
    await writeFile(flagsFile, '{"v":1,"flags":{"telemetry":', 'utf8')
    await waitUntil('празни флагове при A и B', () => (lastNetFlags(pageA!)?.rev ?? 0) > before && Object.keys(lastNetFlags(pageA!)!.flags).length === 0 && (lastNetFlags(pageB!)?.rev ?? 0) > before, 10_000)
    assert(netFlagsLines().some((line) => line.invalid !== undefined), `[net-flags] без invalid: ${JSON.stringify(netFlagsLines())}`)
    const failed = lastNetFlags(pageA!)!.rev
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100, ludoCtx: 30 } }), 'utf8')
    await waitUntil('флаговете се връщат', () => (lastNetFlags(pageA!)?.rev ?? 0) > failed && lastNetFlags(pageA!)!.flags.telemetry === 100 && lastNetFlags(pageB!)!.flags.telemetry === 100, 10_000)
    assert(frames(pageA!, 'connected').length === 1 && frames(pageB!, 'connected').length === 1, `WS не е преподключван: A=${frames(pageA!, 'connected').length} B=${frames(pageB!, 'connected').length}`)
    assert(await marker(pageA!.page) === markerA && await marker(pageB!.page) === markerB, 'страниците не са презареждани')
  })

  await check('[F2б] kill switch: след изтриване на net-diag.off (проверка на 30 s) → приема (204)', async () => {
    await rm(offFile, { force: true })
    const wait = killSwitchCheckedAt + 31_000 - Date.now()
    if (wait > 0) await sleep(wait)
    const status = await postSummary(JSON.stringify(VALID_SUMMARY))
    assert(status === 204, `без файла → 204, получено ${status}; флаг A=${JSON.stringify(lastNetFlags(pageA!))} off=${existsSync(offFile)}`)
    assert(netDiagLines().length === 1 && netDiagLines()[0]!.build === 'e2e00001', 'ред [net-diag]')
  })

  await check('[F5] телеметрия: скриване → ЕДИН beacon до ендпоинта, ред [net-diag] без лични данни; второ скриване в рамките на 10 мин → нищо', async () => {
    const hide = `(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')) })()`
    const show = `(() => { delete document.visibilityState; delete document.hidden; document.dispatchEvent(new Event('visibilitychange')) })()`
    const beforeLines = netDiagLines().length
    await pageA!.page.evaluate(hide)
    await waitUntil('beacon', () => beaconRequests.length === 1 && netDiagLines().length === beforeLines + 1, 6_000)
    const line = netDiagLines().at(-1)!
    assert(Object.keys(line).sort().join() === 'at,build,c,f,h,layout,standalone,v,vis', `ключове: ${Object.keys(line).join()}`)
    // същото съдържание, подадено наново към сървърния whitelist (с клиентските типове), е валидно
    assert(parseNetDiagSummary({ ...line, at: Math.floor(Date.now() / 1000) }) !== null, `сървърният whitelist: ${JSON.stringify(line)}`)
    // Е3: `ludoCtx` е на 30% (F4) — страницата е в cohort-а му само при bucket < 30 (bucket е случайно число на страница). Преди Е3 проверката
    // изискваше `ludoCtx` безусловно и падаше в ~70% от пусканията; сега очакването следва истинския bucket на страницата.
    const bucket = Number(await pageA!.page.evaluate("localStorage.getItem('pika.net.bucket')"))
    const ludoPercent = lastNetFlags(pageA!)!.flags.ludoCtx ?? 0
    assert(Array.isArray(line.f) && (line.f as string[]).includes('telemetry') && (line.f as string[]).includes('ludoCtx') === bucket < ludoPercent, `флагове в cohort (bucket ${bucket}, ludoCtx ${ludoPercent}%): ${JSON.stringify(line.f)}`)
    assert(typeof line.build === 'string' && ['m', 'd'].includes(line.layout as string), 'build/layout')
    const raw = JSON.stringify(line)
    assert(!/profile|email|cookie|token|127\.0\.0\.1|mozilla|http/i.test(raw.replace(String(profileA.displayName), '')), `лични данни в реда: ${raw}`)
    assert(!raw.includes(profileA.profileId) && !raw.includes(profileA.displayName) && !raw.includes(profileA.cookie), 'няма идентификатори')
    assert(raw.length < 500, `размер ${raw.length}`)
    await pageA!.page.evaluate(show)
    await sleep(300)
    await pageA!.page.evaluate(hide)
    await sleep(1_500)
    await pageA!.page.evaluate(show)
    assert(beaconRequests.length === 1, `втори beacon в 10 мин: ${beaconRequests.length}`)
  })

  await check('[F6] аварийно изключване: празни флагове → всички страници получават {}; ендпоинтът → 403; отново без reload', async () => {
    const before = lastNetFlags(pageA!)!.rev
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: {} }), 'utf8')
    await waitUntil('празни флагове при A и B', () => (lastNetFlags(pageA!)?.rev ?? 0) > before && Object.keys(lastNetFlags(pageA!)!.flags).length === 0 && Object.keys(lastNetFlags(pageB!)!.flags).length === 0, 8_000)
    assert((await postSummary(JSON.stringify(VALID_SUMMARY))) === 403, 'ендпоинтът е изключен веднага (флаг 0)')
    assert(await marker(pageA!.page) === markerA && await marker(pageB!.page) === markerB, 'без reload')
    // изтриване на файла при вече празни флагове: без нов rev (няма реална промяна)
    const rev = lastNetFlags(pageA!)!.rev
    await rm(flagsFile, { force: true })
    await sleep(1_500)
    assert(lastNetFlags(pageA!)!.rev === rev && frames(pageA!, 'net_flags').at(-1)!.data === lastNetFlags(pageA!), 'изтриване при празни флагове не създава нов rev')
  })

  await check('[F7] T-TL4/6/7/8: оразмерен/повреден/непозволен body, метод, непознат път, лимит на заявките', async () => {
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100 } }), 'utf8')
    await waitUntil('telemetry пак е включен', () => lastNetFlags(pageA!)?.flags.telemetry === 100, 8_000)
    assert((await postSummary(JSON.stringify({ ...VALID_SUMMARY, pad: 'x'.repeat(2_000) }))) === 413, 'над 1 KB → 413')
    assert((await postSummary('{не е json')) === 400, 'повреден JSON → 400')
    assert((await postSummary(JSON.stringify({ ...VALID_SUMMARY, profileId: 'p1' }))) === 400, 'непознато поле → 400')
    assert((await postSummary(JSON.stringify({ ...VALID_SUMMARY, c: { rogue: 1 } }))) === 400, 'непознат брояч → 400')
    assert((await postSummary(JSON.stringify({ ...VALID_SUMMARY, f: ['not_a_flag'] }))) === 400, 'непознат флаг → 400')
    assert((await postSummary(JSON.stringify([1, 2]))) === 400, 'масив → 400')
    assert((await postSummary('', { method: 'GET' })) === 405, 'GET → 405')
    assert((await postSummary('', { path: '/api/net-diag/other' })) === 404, 'непознат път → 404')
    assert((await postSummary(JSON.stringify(VALID_SUMMARY), { headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } })) === 400, 'cross-site → 400')
    // лимит: най-много 10/min на IP → скоро идват 429 (преди да се чете тялото)
    const statuses: number[] = []
    for (let i = 0; i < 16; i++) statuses.push(await postSummary(JSON.stringify(VALID_SUMMARY)))
    assert(statuses.includes(429), `няма 429: ${statuses.join()}`)
    assert(statuses.every((s) => s === 204 || s === 429), `неочакван статус: ${statuses.join()}`)
    assert(statuses[0] === 204 || statuses[0] === 429, 'валидното резюме се приема (204) до изчерпване на лимита')
    assert(netDiagLines().length <= 30, 'най-много 30 реда/min')
  })

  await check('[F10] аварийно изключване при АКТИВЕН Белот мач и по време на reconnect: един сокет, без reload/екран/преподключване, мачът продължава; новият `connected` е без включени флагове', async () => {
    const profileC = await h.register('c')
    h.setBalance(profileC.profileId, 50_000_000)
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100, ludoCtx: 30 } }), 'utf8')
    const c = await openRouted(profileC)
    errorsSources.push(c.errors)
    try {
      const gameConnected = () => c.received.filter((f) => f.type === 'connected' && typeof f.data.clientId === 'string')
      await waitUntil('connected с флагове', () => gameConnected().length >= 1 && gameConnected()[0]!.data.netFlags?.flags?.telemetry === 100, 8_000)
      c.inject({ type: 'join_matchmaking', stake: 5000 })
      await waitUntil('match_found', () => c.received.some((f) => f.type === 'match_found'), 70_000, 250)
      await waitUntil('игра (room_snapshot с game)', () => c.received.some((f) => f.type === 'room_snapshot' && f.data.game), 30_000, 250)
      const markerC = await marker(c.page)
      const snapshots = () => c.received.filter((f) => f.type === 'room_snapshot').length
      const sentTypesSince = (from: number) => c.sent.slice(from).map((f) => f.type)
      const lastNetFlagsC = () => c.received.filter((f) => f.type === 'net_flags').at(-1)?.data as { rev: number; flags: Record<string, number> } | undefined
      const uiBroken = () => c.page.evaluate(`!!document.querySelector('[data-offline-overlay="1"], [data-active-room-connection-banner="1"]')`) as Promise<boolean>
      assert(c.opened() === 1 && gameConnected().length === 1, `преди изключването: сокети=${c.opened()} connected=${gameConnected().length}`)

      // 1) аварийно изключване СРЕД мача (връзката е жива)
      const sentFrom1 = c.sent.length
      const snapsBefore1 = snapshots()
      const revBefore = lastNetFlagsC()?.rev ?? 0
      await writeFile(flagsFile, JSON.stringify({ v: 1, flags: {} }), 'utf8')
      await waitUntil('net_flags {} при мача', () => (lastNetFlagsC()?.rev ?? 0) > revBefore && Object.keys(lastNetFlagsC()!.flags).length === 0, 8_000)
      await sleep(8_000)
      assert(c.opened() === 1 && gameConnected().length === 1, `сокети=${c.opened()} connected=${gameConnected().length}`)
      assert(snapshots() > snapsBefore1, 'мачът продължава (идват нови снимки)')
      assert(!sentTypesSince(sentFrom1).some((t) => t === 'resume_room' || t === 'join_matchmaking'), `клиентът не е предприемал възстановяване: ${sentTypesSince(sentFrom1).join()}`)
      assert(c.reloads.length === 0 && await marker(c.page) === markerC && !(await uiBroken()), 'без reload и без екран/лента за връзка')

      // 2) аварийно изключване ПО ВРЕМЕ НА reconnect: връзката пада, файлът се изчиства докато клиентът е офлайн
      await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100, ludoCtx: 30 } }), 'utf8')
      await waitUntil('флаговете пак са включени', () => lastNetFlagsC()?.flags.telemetry === 100, 8_000)
      const sentFrom2 = c.sent.length
      const snapsBefore2 = snapshots()
      c.drop()
      await sleep(1_000)
      await writeFile(flagsFile, JSON.stringify({ v: 1, flags: {} }), 'utf8') // клиентът е офлайн и не получава net_flags
      await sleep(2_500)
      c.allow()
      await waitUntil('нова връзка', () => c.opened() === 2 && gameConnected().length === 2, 25_000, 250)
      const reconnected = gameConnected()[1]!.data as { netFlags?: { flags?: Record<string, number> } }
      assert(Object.keys(reconnected.netFlags?.flags ?? {}).length === 0, `новият connected е без включени флагове: ${JSON.stringify(reconnected.netFlags)}`)
      await waitUntil('мачът продължава след възстановяването', () => snapshots() > snapsBefore2 && !sentTypesSince(sentFrom2).every((t) => t !== 'resume_room'), 25_000, 250)
      await sleep(4_000)
      assert(c.opened() === 2, `точно ЕДИН нов сокет (без двойни): ${c.opened()}`)
      assert(sentTypesSince(sentFrom2).filter((t) => t === 'resume_room').length === 1, `един resume_room: ${sentTypesSince(sentFrom2).join()}`)
      assert(!sentTypesSince(sentFrom2).includes('join_matchmaking'), 'без ново търсене')
      assert(c.reloads.length === 0 && await marker(c.page) === markerC, `без reload: ${c.reloads.join(' | ')}`)
      await waitUntil('без екран/лента за връзка', async () => !(await uiBroken()), 20_000, 500)
      assert(c.errors.length === 0, c.errors.join(' | '))
    } finally {
      await c.context.close()
    }
  })

  await check('[F8] T-RG1 (реално): рестарт на бекенда → точно един reload via=restart с новите полета; файлът оцелява рестарта; без цикъл', async () => {
    await rm(flagsFile, { force: true })
    await writeFile(flagsFile, JSON.stringify({ v: 1, flags: { telemetry: 100, wakeObserve: 20 } }), 'utf8')
    await waitUntil('флагове', () => lastNetFlags(pageA!)?.flags.wakeObserve === 20, 8_000)
    const connectedBefore = frames(pageA!, 'connected').length
    await h.restartServer()
    await waitUntil('reload', () => (reloadsOf.get(pageA!) ?? []).length >= 1, 40_000, 250)
    await sleep(12_000)
    const reloads = (reloadsOf.get(pageA!) ?? []).filter((url) => !url.includes('recoveryReload='))
    assert(reloads.length === 1, `reload-и: ${(reloadsOf.get(pageA!) ?? []).join(' | ')}`)
    const url = new URL(reloads[0]!)
    assert(url.pathname === '/lobby' && url.searchParams.get('via') === 'restart', `адрес: ${reloads[0]}`)
    assert(/^\d{13}$/.test(url.searchParams.get('offlineReload') ?? ''), 'offlineReload=<време>')
    assert(url.searchParams.get('ctx') === 'lobby' && /^\d+$/.test(url.searchParams.get('hid') ?? '') && ['c', 'o', 'x'].includes(url.searchParams.get('conn') ?? '') && /^[a-z]+$/.test(url.searchParams.get('trg') ?? '') && url.searchParams.get('dirty') === '0' && ['1', '2', '3'].includes(url.searchParams.get('tabs') ?? ''), `нови полета: ${url.search}`)
    assert(frames(pageA!, 'connected').length > connectedBefore, 'нова връзка след reload')
    const reconnected = frames(pageA!, 'connected').at(-1)!.data as { netFlags?: { flags: Record<string, number> } }
    assert(reconnected.netFlags?.flags.telemetry === 100 && reconnected.netFlags.flags.wakeObserve === 20, `файлът оцелява рестарт: ${JSON.stringify(reconnected.netFlags)}`)
    assert(await pageA!.page.locator(LOBBY_READY).first().isVisible().catch(() => false), 'лобито работи след reload')
  })

  await check('[F9] без JS грешки в нито една страница', () => {
    const all = [...errors, ...fixtureErrors, ...errorsSources.flat()]
    assert(all.length === 0, all.join(' | '))
  })
} catch (error) {
  console.error('  FAIL  setup:', error instanceof Error ? error.stack ?? error.message : String(error))
  console.error(h.serverOutput().slice(-2000))
  exitCode = 1
} finally {
  await h.close()
}
if (exitCode !== 0) process.exit(exitCode)
finishAndExit()

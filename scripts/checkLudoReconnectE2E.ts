/**
 * checkLudoReconnectE2E.ts — S1Б (net-recovery): Ludo reconnect в реален браузър.
 *
 * Реален изолиран backend + продукционният bundle (dist) + Playwright/Chromium. Връзката се прекъсва/връща през
 * `routeWebSocket` (пълен контрол: drop / блокирани нови връзки / инжектиране / скриване на отговор). Флаговете се
 * включват през ИСТИНСКИЯ файл `database/diagnostics/net-flags.json` (fs.watch → net_flags / connected.netFlags).
 *
 *  Фаза 0 — флаговете по подразбиране (няма файл):
 *   [G1] T-LC9  drop в активен мач → без лента, без заключване; досегашният път (reload през ReloadGate) е непроменен
 *  Фаза 1 — ludoCtx + ludoEndResolve + ludoLiveness = 100:
 *   [R1] T-LC1/2 реален reconnect: без reload, бордът (същият DOM възел) остава, лента + заключен вход, синхронизация → отключване
 *   [R2] T-LC5  заместване от бот остава: попъпът „Върни се“, НИКАКЪВ автоматичен ludo_reclaim_request; изричен клик → точно един
 *   [R3] T-LC8  „Опитай отново“ при блокирани връзки: „Свързване…“, после „Презареди страницата“ след ≥2 неуспешни; reload веднъж
 *   [R4] приключил мач по време на прекъсване: reconnect → финален прозорец (без reload); T-LC11b: reload → прозорецът сам
 *   [R5] T-LC11a изпуснат end_ack: close → „ОК“ → кадърът е изпуснат; reconnect без reload → точно един end_ack; без remount
 *   [R5b] T-LC11a след изтичане на 10 s задържане: end_ack → not_found → ludo_match_left; без финансова/статистическа промяна (и при дублирани end_ack)
 *   [R6] T-ER1  not_found при ЖИВ мач → B3 `active` → resync; НИКОГА „приключила“; мачът продължава
 *   [R7] T-ER2/3 not_found при приключил мач (B3 `ended`) → потвърден край: неутрален/победител; без reload
 *   [R8] T-ER4/5 not_found + B3 без отговор → „Не успяхме да потвърдим…“ (unresolved), никога финален прозорец; „Към списъка“
 *   [R9] аварийно изключване: флаг 0 при активен цикъл → цикълът не се прекъсва; следващото прекъсване е досегашният път
 *   [R10] T-ER7/8/9 B3: еднакъв `unknown` (липсва/чужд), без странични ефекти (DB непроменена), rate-limit (burst)
 *   [R11] без JS грешки по време на сценариите
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoReconnectE2E.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page, type WebSocketRoute } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const ONLY = process.env.LUDO_RC_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckLudoReconnectE2E\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], doc: Math.random().toString(36).slice(2) }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push({ ...JSON.parse(data), __sock: W.sockets.indexOf(socket), __open: socket.readyState === 1 }); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|^error$|^net_flags$|^connected$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const diagnosticsDir = (dir: string) => join(dir, 'database', 'diagnostics')
const isolated = await createIsolatedSvaraRoot(root)
await mkdir(diagnosticsDir(isolated.serverDir), { recursive: true }) // fs.watch следи директорията — трябва да съществува при старта
const flagsFile = join(diagnosticsDir(isolated.serverDir), 'net-flags.json')
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Viewport = { width: number; height: number }
type Net = {
  blocked: boolean; opened: number; swallow: Set<string>; swallowLudo: boolean
  current: { page: WebSocketRoute; server: WebSocketRoute } | null
}
type Peer = { tag: string; id: string; cookie: string; viewport: Viewport; context: BrowserContext; page: Page; errors: string[]; reloads: string[]; net: Net }
const END_POPUP = '[data-ludo-game-end-backdrop="1"]'
const TAKEOVER_POPUP = '[data-ludo-bot-takeover-backdrop="1"]'
const TAKEOVER_BUTTON = '[data-ludo-bot-takeover-dismiss="1"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'
const BAR = '[data-ludo-connection-bar="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))

async function openContext(p: Pick<Peer, 'cookie' | 'viewport'>, net: Net, reloads: string[]): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(p.viewport.width < 500 ? { viewport: p.viewport, hasTouch: true, isMobile: true } : { viewport: p.viewport })
  const sep = p.cookie.indexOf('=')
  await context.addCookies([{ name: p.cookie.slice(0, sep), value: p.cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    const server = ws.connectToServer()
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => {
      if (net.swallow.size > 0 || net.swallowLudo) {
        try {
          const f = JSON.parse(typeof m === 'string' ? m : m.toString('utf8')) as { type?: string }
          if (typeof f.type === 'string' && (net.swallow.has(f.type) || (net.swallowLudo && f.type.startsWith('ludo_') && f.type !== 'ludo_match_status'))) return
        } catch { /* не е JSON */ }
      }
      ws.send(m)
    })
    ws.onClose(() => server.close())
    server.onClose(() => { try { ws.close() } catch { /* вече затворена */ } })
    net.current = { page: ws, server }
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) reloads.push(req.url()) })
  return { context, page }
}
async function gotoLudoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await p.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 20_000 })
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${p.tag} live socket`, async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
async function peer(tag: string, viewport: Viewport = DESKTOP): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `ludo-rc-${tag}-${randomUUID()}@example.test`, password: 'LudoRecon1!', displayName: `RC${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const net: Net = { blocked: false, opened: 0, swallow: new Set(), swallowLudo: false, current: null }
  const reloads: string[] = []
  const p: Peer = { tag, id, cookie, viewport, ...(await openContext({ cookie, viewport }, net, reloads)), errors: [], reloads, net }
  p.page.on('pageerror', (e) => p.errors.push(e.message))
  await gotoLudoLobby(p)
  return p
}

const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sentOf = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
const docOf = (p: Peer) => ev<string>(p, '__w.doc')
const barKind = async (p: Peer): Promise<string | null> => (await count(p, BAR)) === 0 ? null : await p.page.locator(BAR).first().getAttribute('data-ludo-bar-kind')
const inputLocked = (p: Peer) => ev<boolean>(p, "document.querySelector('[data-ludo-overlay-root=\"1\"]')?.hasAttribute('data-ludo-input-locked') === true")
const ludoLeaveLogs = () => backend.output().split('\n').filter((line) => line.startsWith('[ludo-leave] ') && !line.includes('"suppressed"'))
  .map((line) => { try { return JSON.parse(line.slice('[ludo-leave] '.length)) as { matchId: string; profileId: string; src: string; matchStatus: string; result: string } } catch { return null } })
  .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const hasFlag = (p: Peer, name: string, value: number) => ev<boolean>(p, `__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`)
const lastFlagValue = (p: Peer, name: string) => ev<number | null>(p, `(() => { const f = __w.received.filter((m) => m.type === 'net_flags' || (m.type === 'connected' && m.netFlags)).at(-1); const v = f && (f.netFlags ?? f).flags ? (f.netFlags ?? f).flags.${name} : undefined; return v === undefined ? null : v })()`)

/** Прекъсва връзката: блокира новите и затваря текущата. */
function drop(p: Peer): void { p.net.blocked = true; const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
/** Затваря само текущата; следващата връзка се приема. */
function dropOnce(p: Peer): void { const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
const allow = (p: Peer): void => { p.net.blocked = false }
const injectFromServer = (p: Peer, message: unknown): void => { p.net.current?.page.send(JSON.stringify(message)) }

let stake = 0
async function startMatch(a: Peer, b: Peer): Promise<string> {
  for (const p of [a, b]) await gotoLudoLobby(p)
  const before = (await received(a, 'ludo_room_updated')).length
  await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
  await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > before, 10_000)
  const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
  await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
  await wait('старт на мач', async () => (await received(a, 'ludo_game_started')).length > 0 && (await received(b, 'ludo_game_started')).length > 0, 20_000)
  await Promise.all([a, b].map((p) => p.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })))
  return (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId
}
const leaveMatch = (p: Peer, matchId: string, source = 'exit_confirm') => ev(p, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId, source })})`)
const markBoard = (p: Peer) => ev(p, `(() => { window.__overlayNode = document.querySelector('[data-ludo-overlay-root="1"]'); })()`)
const sameBoard = (p: Peer) => ev<boolean>(p, `window.__overlayNode != null && window.__overlayNode === document.querySelector('[data-ludo-overlay-root="1"]') && document.querySelectorAll('[data-ludo-overlay-root="1"]').length === 1`)
const stateFrames = (p: Peer) => received<{ snapshot: { matchId: string; revision: number; status?: string } }>(p, 'ludo_game_state')

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
  const all: Peer[] = []
  const mk = async (tag: string, viewport?: Viewport) => { const p = await peer(tag, viewport); all.push(p); return p }

  // ═══ Фаза 0: флаговете по подразбиране (няма файл) ═══════════════════════════
  await check('[G1] T-LC9 по подразбиране (няма файл): drop в активен мач → без лента/заключване/B3/reclaim; досегашното тихо свързване и resync', async () => {
    const a = await mk('ga'), b = await mk('gb', MOBILE)
    const m = await startMatch(a, b)
    const docBefore = await docOf(a)
    const statesBefore = (await stateFrames(a)).length
    drop(a)
    await wait('сокетът е затворен', async () => await ev<boolean>(a, '__w.sockets.every((s) => s.readyState !== 1)'), 5_000)
    for (let i = 0; i < 6; i++) {
      assert.equal(await count(a, BAR), 0, 'без нова лента при изключени флагове')
      assert.equal(await inputLocked(a), false, 'без заключване на входа')
      await settle(500)
    }
    allow(a)
    await wait('досегашният resync', async () => (await stateFrames(a)).length > statesBefore, 45_000) // legacy: проба `ludo_game_state` при нова връзка
    assert.equal(await count(a, BAR), 0, 'без лента и след възстановяването')
    assert.equal(await inputLocked(a), false)
    assert.equal((await sentOf(a, 'ludo_match_status_request')).length, 0, 'без B3 при изключени флагове')
    assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 0, 'без автоматичен reclaim')
    assert.equal(await count(a, BOARD), 1, 'мачът остава видим')
    void docBefore
    await leaveMatch(b, m) // изчистване
  })

  // ═══ Фаза 1: флаговете са включени ═══════════════════════════════════════════
  await setFlags({ ludoCtx: 100, ludoEndResolve: 100, ludoLiveness: 100 })
  const a = await mk('a'), b = await mk('b', MOBILE)
  await wait('флагове при a/b', async () => (await hasFlag(a, 'ludoCtx', 100)) && (await hasFlag(b, 'ludoCtx', 100)), 15_000)
  const m1 = await startMatch(a, b)

  await check('[R1] T-LC1/2 реален reconnect: без reload; същият борд; лента + заключен вход; синхронизация → отключване', async () => {
    await markBoard(a)
    const doc = await docOf(a)
    const reloadsBefore = a.reloads.length
    const statesBefore = (await stateFrames(a)).length
    drop(a)
    await wait('лента „прекъсната“', async () => (await barKind(a)) === 'lost', 8_000)
    assert.equal(await inputLocked(a), true, 'входът е заключен до потвърдена синхронизация')
    assert.equal(await count(a, BOARD), 1, 'бордът остава монтиран')
    assert.equal(await sameBoard(a), true)
    assert.equal(a.reloads.length, reloadsBefore, 'без reload')
    // блокирани връзки: още няма възстановяване; бордът продължава да е същият
    await settle(1500)
    assert.equal(await barKind(a), 'lost')
    assert.equal(await docOf(a), doc, 'същият документ')
    allow(a)
    await wait('синхронизиран', async () => (await barKind(a)) === null && !(await inputLocked(a)), 45_000)
    assert.ok((await stateFrames(a)).length > statesBefore, 'потвърждението е авторитетен ludo_game_state')
    assert.equal(await sameBoard(a), true, 'същият overlay (без ново монтиране)')
    assert.equal(await docOf(a), doc, 'без reload на документа')
    assert.equal(a.reloads.length, reloadsBefore, 'без offlineReload')
    assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 0, 'без автоматичен reclaim')
  })

  await check('[R2] T-LC5 заместване от бот остава след reconnect: попъп „Върни се“; без автоматичен reclaim; изричен клик → точно един', async () => {
    await a.page.locator(TAKEOVER_POPUP).waitFor({ state: 'visible', timeout: 15_000 }) // сървърът е заместил при затваряне на сокета
    assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 0)
    await settle(1500)
    assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 0, 'без reclaim без клик')
    assert.equal(await count(a, TAKEOVER_POPUP), 1, 'ботът не се връща сам')
    await a.page.locator(TAKEOVER_BUTTON).evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await wait('reclaim', async () => (await sentOf(a, 'ludo_reclaim_request')).length > 0, 5_000)
    await settle(500)
    assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 1, 'точно един reclaim при изричен клик')
  })

  await check('[R3] T-LC8 „Опитай отново“: Свързване…; ≥2 неуспешни → „Презареди страницата“ (reload веднъж)', async () => {
    const c = await mk('c'), d = await mk('d', MOBILE)
    await wait('флагове при c/d', async () => (await hasFlag(c, 'ludoCtx', 100)) && (await hasFlag(d, 'ludoCtx', 100)), 15_000)
    const m = await startMatch(c, d)
    drop(c)
    await wait('лента', async () => (await barKind(c)) === 'lost', 8_000)
    const retry = c.page.locator('[data-ludo-bar-action="retry"]')
    await retry.waitFor({ state: 'visible', timeout: 12_000 }) // след ~5 s
    assert.equal(await count(c, '[data-ludo-bar-action="reload"]'), 0, 'още няма „Презареди“')
    await retry.click() // блокираните връзки се затварят веднага → неуспешен опит 1
    await c.page.waitForTimeout(2600) // ≥2 s между опитите
    assert.equal(await count(c, '[data-ludo-bar-action="reload"]'), 0, 'след един неуспех още няма „Презареди“')
    await retry.waitFor({ state: 'visible', timeout: 12_000 })
    await retry.click() // неуспешен опит 2
    await wait('втори неуспех → „Презареди“', async () => (await count(c, '[data-ludo-bar-action="reload"]')) === 1, 15_000)
    assert.equal(c.reloads.length, 0, 'още няма reload — само изричен избор')
    allow(c) // връзката е възстановима, но потребителят избира reload
    await c.page.locator('[data-ludo-bar-action="reload"]').click()
    await wait('reload', async () => c.reloads.length >= 1, 15_000)
    assert.equal(c.reloads.length, 1, 'точно един reload (ReloadGate)')
    await c.page.locator(BOARD).waitFor({ state: 'visible', timeout: 30_000 })
    await leaveMatch(d, m)
  })

  await check('[R4] приключил мач по време на прекъсване: reconnect → финален прозорец без reload; T-LC11b reload ≤10 s → прозорецът сам', async () => {
    const e = await mk('e'), f = await mk('f', MOBILE)
    await wait('флагове при e/f', async () => (await hasFlag(e, 'ludoCtx', 100)) && (await hasFlag(f, 'ludoCtx', 100)) && (await hasFlag(e, 'ludoEndResolve', 100)), 15_000)
    const m = await startMatch(e, f)
    const doc = await docOf(f)
    drop(f)
    await wait('лента', async () => (await barKind(f)) === 'lost', 8_000)
    await leaveMatch(e, m) // e напуска (forfeit) → f печели на сървъра; f е офлайн
    await wait('приключен при сървъра', async () => db((d) => (d.prepare('SELECT status FROM ludo_room_matches WHERE match_id = ?').get(m) as { status?: string } | undefined)?.status === 'finished'), 15_000)
    assert.equal(await count(f, END_POPUP), 0, 'f е офлайн и още не знае')
    allow(f)
    await f.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 45_000 })
    assert.equal(await docOf(f), doc, 'без reload')
    assert.equal(f.reloads.length, 0)
    assert.match((await f.page.locator(END_POPUP).innerText()).replace(/\s+/g, ' '), /победител/i)
    // T-LC11b: ново приключване и reload до 10 s (retention)
    const g = await mk('g'), h = await mk('h', MOBILE)
    await wait('флагове при g/h', async () => (await hasFlag(g, 'ludoEndResolve', 100)) && (await hasFlag(h, 'ludoEndResolve', 100)), 15_000)
    const m2 = await startMatch(g, h)
    await leaveMatch(h, m2)
    await g.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    await g.page.reload({ waitUntil: 'domcontentloaded' })
    await g.page.locator(BOARD).waitFor({ state: 'visible', timeout: 25_000 })
    await g.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 10_000 }) // сам, без Back
  })

  await check('[R5] T-LC11a изпуснат end_ack: close → „ОК“ → кадърът е изпуснат; reconnect без reload → точно един end_ack; без remount', async () => {
    const i = await mk('i'), j = await mk('j', MOBILE)
    await wait('флагове при i/j', async () => (await hasFlag(i, 'ludoCtx', 100)) && (await hasFlag(j, 'ludoCtx', 100)), 15_000)
    const m = await startMatch(i, j)
    await leaveMatch(j, m)
    await i.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    const doc = await docOf(i)
    const reloadsBefore = i.reloads.length
    const leaveFramesBefore = (await sentOf(i, 'leave_ludo_match')).length
    drop(i)
    await wait('сокетът е затворен', async () => await ev<boolean>(i, '__w.sockets.every((s) => s.readyState !== 1)'), 5_000)
    await i.page.locator('[data-ludo-game-end-dismiss="1"]').click()
    await i.page.locator(BOARD).waitFor({ state: 'detached', timeout: 10_000 })
    const attempts = (await sentOf<{ source?: string; __open: boolean }>(i, 'leave_ludo_match')).slice(leaveFramesBefore)
    assert.ok(attempts.every((x) => x.__open === false), `кадърът е опитан на затворен сокет: ${JSON.stringify(attempts)}`)
    assert.equal(ludoLeaveLogs().filter((l) => l.matchId === m && l.profileId === i.id && l.src === 'end_ack').length, 0, 'сървърът още не е получил end_ack')
    allow(i)
    await wait('end_ack по новата връзка', async () => ludoLeaveLogs().some((l) => l.matchId === m && l.profileId === i.id && l.src === 'end_ack'), 40_000)
    await settle(1200)
    const delivered = (await sentOf<{ source?: string; __open: boolean }>(i, 'leave_ludo_match')).filter((x) => x.__open === true && x.source === 'end_ack')
    assert.equal(delivered.length, 1, `точно един доставен end_ack: ${JSON.stringify(delivered)}`)
    assert.equal(ludoLeaveLogs().filter((l) => l.matchId === m && l.profileId === i.id && l.src === 'end_ack').length, 1, 'сървърът го е получил веднъж')
    assert.equal(await docOf(i), doc, 'без reload')
    assert.equal(i.reloads.length, reloadsBefore)
    assert.equal(await count(i, BOARD), 0, 'отговорът ludo_match_left не връща/затваря нищо (без remount)')
    assert.equal(await count(i, BAR), 0)
    // още едно прекъсване не праща повторно (записът е изчистен от ludo_match_left)
    dropOnce(i)
    await wait('нов сокет', async () => await ev<boolean>(i, '__w.sockets.some((s) => s.readyState === 1)'), 30_000)
    await settle(800)
    assert.equal((await sentOf<{ source?: string; __open: boolean }>(i, 'leave_ludo_match')).filter((x) => x.__open === true && x.source === 'end_ack').length, 1, 'без повторно изпращане')
  })

  await check('[R5b] T-LC11a след изтичане на 10 s задържане: end_ack по новата връзка → not_found → ludo_match_left; без нова финансова/статистическа промяна (и при повторни end_ack)', async () => {
    const x = await mk('x'), y = await mk('y', MOBILE)
    await wait('флагове при x/y', async () => (await hasFlag(x, 'ludoCtx', 100)) && (await hasFlag(y, 'ludoCtx', 100)), 15_000)
    const m = await startMatch(x, y)
    await leaveMatch(y, m)
    await x.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    // всички таблици с финанси/статистика/мисии/награди (имената се намират в базата, не се предполагат)
    const econ = (): Record<string, string> => db((d) => {
      const names = (d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
        .map((row) => row.name).filter((name) => /wallet|transaction|ledger|stat|mission|reward|payout|settle|xp|level|prize|campaign|ludo_room_matches/i.test(name))
      return Object.fromEntries(names.map((name) => [name, JSON.stringify(d.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())]))
    })
    let before = econ()
    for (let i = 0; i < 10; i++) { await settle(1500); const next = econ(); if (JSON.stringify(next) === JSON.stringify(before)) break; before = next } // финалът е уреден и стабилен
    assert.ok(Object.keys(before).length >= 3, `намерени таблици: ${Object.keys(before).join()}`)
    assert.ok('profile_wallets' in before && 'ludo_room_matches' in before, `покрити таблици (портфейли, мачове): ${Object.keys(before).join()}`)
    assert.ok(before.ludo_room_matches!.includes('"finished"'), 'финалът е записан преди проверката')
    const doc = await docOf(x)
    drop(x)
    await wait('сокетът е затворен', async () => await ev<boolean>(x, '__w.sockets.every((s) => s.readyState !== 1)'), 5_000)
    await x.page.locator('[data-ludo-game-end-dismiss="1"]').click()
    await x.page.locator(BOARD).waitFor({ state: 'detached', timeout: 10_000 })
    await settle(12_000) // > LUDO_FINISHED_MATCH_RETENTION_MS (10 s): runtime-ът е забравил приключилия мач
    allow(x)
    await wait('end_ack по новата връзка', async () => ludoLeaveLogs().some((l) => l.matchId === m && l.profileId === x.id && l.src === 'end_ack'), 40_000)
    const log = ludoLeaveLogs().find((l) => l.matchId === m && l.profileId === x.id && l.src === 'end_ack')!
    assert.equal(log.result, 'not_found', 'задържането е изтекло: сървърът вече няма мача в паметта')
    await wait('ludo_match_left', async () => (await received<{ matchId: string }>(x, 'ludo_match_left')).some((f) => f.matchId === m), 10_000)
    assert.equal(await docOf(x), doc, 'без reload')
    assert.equal(await count(x, BOARD), 0, 'отговорът не връща/затваря нищо')
    // допълнителни (дублирани) end_ack за същия мач — идемпотентни
    await ev(x, `(() => { for (let i = 0; i < 3; i++) __sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId: m, source: 'end_ack' })}) })()`)
    await wait('повторните end_ack са обработени', async () => ludoLeaveLogs().filter((l) => l.matchId === m && l.profileId === x.id && l.src === 'end_ack').length >= 4, 10_000)
    await settle(1500)
    const after = econ()
    const changed = Object.keys({ ...before, ...after }).filter((name) => before[name] !== after[name])
    assert.deepEqual(changed, [], `end_ack след изтичане на задържането е без финансов/статистически ефект; променени таблици: ${changed.join()}`)
  })

  // ── not_found / B3 върху жив мач (a,b от m1) ─────────────────────────────────
  await check('[R6] T-ER1 not_found при ЖИВ мач → B3 `active` → resync; никога „приключила“; мачът продължава', async () => {
    await a.page.locator(BOARD).waitFor({ state: 'visible', timeout: 5_000 })
    const doc = await docOf(a)
    const statusBefore = (await received(a, 'ludo_match_status')).length
    injectFromServer(a, { type: 'error', code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' })
    await wait('B3 отговор', async () => (await received(a, 'ludo_match_status')).length > statusBefore, 8_000)
    const status = (await received<{ matchId: string; state: string }>(a, 'ludo_match_status')).at(-1)!
    assert.equal(status.matchId, m1)
    assert.equal(status.state, 'active')
    const requests = (await sentOf<{ matchId: string }>(a, 'ludo_match_status_request')).filter((x) => x.matchId === m1)
    assert.ok(requests.length >= 1)
    await settle(800)
    assert.equal(await count(a, END_POPUP), 0, 'никога „приключила“ при активен мач')
    assert.equal(await count(a, BOARD), 1)
    assert.equal(await barKind(a), null, 'лентата е изчезнала след resync')
    assert.equal(await docOf(a), doc)
    assert.equal(await inputLocked(a), false, 'ludo_game_state отключва')
  })

  await check('[R7] T-ER2/3 not_found при приключил мач (B3 `ended`) → потвърден край (прозорец), без reload', async () => {
    const k = await mk('k'), l = await mk('l', MOBILE)
    await wait('флагове при k/l', async () => (await hasFlag(k, 'ludoEndResolve', 100)) && (await hasFlag(l, 'ludoEndResolve', 100)), 15_000)
    const m = await startMatch(k, l)
    const doc = await docOf(k)
    // l напуска → мачът е приключил на сървъра; k още не е „видял“ края (подменяме: блокираме ludo_game_state към k)
    k.net.swallowLudo = true // k не получава игрови съобщения (само B3 отговорите минават)
    await leaveMatch(l, m)
    await wait('приключен при сървъра', async () => db((d) => (d.prepare('SELECT status FROM ludo_room_matches WHERE match_id = ?').get(m) as { status?: string } | undefined)?.status === 'finished'), 15_000)
    assert.equal(await count(k, END_POPUP), 0, 'k още не е уведомен')
    assert.equal(await count(k, BOARD), 1)
    injectFromServer(k, { type: 'error', code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' })
    await k.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    k.net.swallowLudo = false
    const status = (await received<{ matchId: string; state: string }>(k, 'ludo_match_status')).at(-1)!
    assert.equal(status.matchId, m)
    assert.equal(status.state, 'ended')
    assert.equal(await docOf(k), doc, 'без reload')
    assert.equal(k.reloads.length, 0)
  })

  await check('[R8] T-ER4/5 not_found + B3 без отговор → „Не успяхме да потвърдим…“; НИКОГА финален прозорец; „Към списъка с игри“', async () => {
    const n = await mk('n'), o = await mk('o', MOBILE)
    await wait('флагове при n/o', async () => (await hasFlag(n, 'ludoEndResolve', 100)) && (await hasFlag(o, 'ludoEndResolve', 100)), 15_000)
    const m = await startMatch(n, o)
    n.net.swallow.add('ludo_match_status')
    n.net.swallow.add('ludo_games_list') // и резервният път мълчи
    n.net.swallow.add('ludo_game_state') // мач, който сървърът не потвърждава (жив мач сам би прекратил проверката с авторитетен snapshot)
    injectFromServer(n, { type: 'error', code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' })
    await wait('проверка', async () => (await barKind(n)) === 'checking', 5_000)
    await settle(12_000) // два пълни опита без отговор (B3 4 s + списък 4 s): още се опитва, но НИКОГА не обявява край
    assert.equal(await barKind(n), 'checking')
    assert.equal(await count(n, END_POPUP), 0)
    await wait('окончателно неразрешено (5 опита, backoff 1+2+4+8 s)', async () => (await barKind(n)) === 'unresolved', 110_000)
    assert.match(await n.page.locator(BAR).innerText(), /Не успяхме да потвърдим/)
    assert.equal(await count(n, END_POPUP), 0, 'без финален прозорец без потвърждение')
    assert.equal(await count(n, BOARD), 1, 'бордът остава')
    assert.equal(n.reloads.length, 0)
    n.net.swallow.clear()
    await n.page.locator('[data-ludo-bar-action="exit"]').click()
    await n.page.locator(BOARD).waitFor({ state: 'detached', timeout: 10_000 })
    assert.equal((await sentOf(n, 'leave_ludo_match')).length, 0, '„Към списъка“ е локално затваряне — без leave_ludo_match')
    assert.equal(ludoLeaveLogs().filter((x) => x.matchId === m && x.profileId === n.id).length, 0, 'сървърът не е получил напускане')
    assert.equal(await count(n, BAR), 0, 'лентата е затворена')
    await leaveMatch(o, m)
  })

  await check('[R9] аварийно изключване: флаг 0 при активен цикъл не го прекъсва; следващото прекъсване е досегашният път (без лента)', async () => {
    try {
      const q = await mk('q'), r = await mk('r', MOBILE)
      await wait('флагове при q/r', async () => (await hasFlag(q, 'ludoCtx', 100)) && (await hasFlag(r, 'ludoCtx', 100)), 15_000)
      const m = await startMatch(q, r)
      const doc = await docOf(q)
      drop(q)
      await wait('лента', async () => (await barKind(q)) === 'lost', 8_000)
      await setFlags({}) // аварийно изключване (празен файл)
      await settle(1500)
      assert.equal(await barKind(q), 'lost', 'цикълът в ход не е прекъснат (латч)')
      assert.equal(q.reloads.length, 0)
      allow(q)
      await wait('синхронизиран', async () => (await barKind(q)) === null && !(await inputLocked(q)), 45_000)
      assert.equal(await docOf(q), doc, 'същият документ — цикълът приключи на Ludo пътя')
      // следващото прекъсване (флагове изключени, получени с новата връзка) → досегашният път
      await wait('флаговете са изключени при q', async () => (await lastFlagValue(q, 'ludoCtx')) !== 100, 15_000)
      drop(q)
      await wait('сокетът е затворен', async () => await ev<boolean>(q, '__w.sockets.every((s) => s.readyState !== 1)'), 5_000)
      for (let i = 0; i < 4; i++) { assert.equal(await count(q, BAR), 0, 'без нова лента след изключване'); await settle(500) }
      allow(q)
      const statesAfterKill = (await stateFrames(q)).length
      await wait('досегашният resync', async () => (await stateFrames(q)).length > statesAfterKill, 45_000)
      assert.equal(await count(q, BAR), 0, 'без лента и при възстановяването (флагът е изключен)')
      assert.equal(await inputLocked(q), false)
      await leaveMatch(r, m)
    } finally { await setFlags({ ludoCtx: 100, ludoEndResolve: 100, ludoLiveness: 100 }) }
  })

  await check('[R10] T-ER7/8/9 B3: еднакъв unknown (липсва/чужд), без странични ефекти; rate-limit', async () => {
    const s = await mk('s'), t = await mk('t', MOBILE), outsider = await mk('u')
    await wait('флагове', async () => (await hasFlag(s, 'ludoCtx', 100)) && (await hasFlag(t, 'ludoCtx', 100)), 15_000)
    const m = await startMatch(s, t)
    const ask = async (p: Peer, matchId: string) => {
      const before = (await received(p, 'ludo_match_status')).length
      await ev(p, `__sendLive(${JSON.stringify({ type: 'ludo_match_status_request', matchId })})`)
      await wait('отговор', async () => (await received(p, 'ludo_match_status')).length > before, 8_000)
      return (await received<Record<string, unknown>>(p, 'ludo_match_status')).at(-1)!
    }
    const snapshot = () => db((d) => JSON.stringify({
      matches: d.prepare('SELECT * FROM ludo_room_matches ORDER BY match_id').all(),
      wallets: d.prepare('SELECT profile_id, yellow_coins_balance FROM profile_wallets ORDER BY profile_id').all(),
    }))
    const stateRevisionBefore = (await stateFrames(s)).length
    const before = snapshot()
    const participant = await ask(s, m)
    assert.deepEqual({ ...participant }, { type: 'ludo_match_status', matchId: m, state: 'active' })
    // неучастник и несъществуващ мач → еднакъв отговор (без информация дали мачът съществува)
    const stranger = await ask(outsider, m)
    const missing = await ask(outsider, 'няма-такъв-мач')
    assert.deepEqual({ ...stranger, matchId: 'x' }, { ...missing, matchId: 'x' }, 'еднаква форма: unknown')
    assert.equal(stranger.state, 'unknown')
    assert.ok(!('winnerProfileId' in stranger) && !('finishedAt' in stranger))
    assert.equal(snapshot(), before, 'B3 е само четене: базата непроменена')
    assert.equal((await stateFrames(s)).length, stateRevisionBefore, 'B3 не праща и не променя игрово състояние')
    // rate-limit: burst 3 за връзка — по-нататъшните заявки в същата секунда → unknown, дори за участник
    const u2 = await mk('v'), w2 = await mk('w', MOBILE)
    await wait('флагове при v/w', async () => (await hasFlag(u2, 'ludoCtx', 100)) && (await hasFlag(w2, 'ludoCtx', 100)), 15_000)
    const m3 = await startMatch(u2, w2)
    const base = (await received(u2, 'ludo_match_status')).length
    await ev(u2, `(() => { for (let i = 0; i < 8; i++) __sendLive({ type: 'ludo_match_status_request', matchId: ${JSON.stringify(m3)} }) })()`)
    await wait('8 отговора', async () => (await received(u2, 'ludo_match_status')).length >= base + 8, 8_000)
    const states = (await received<{ state: string }>(u2, 'ludo_match_status')).slice(base).map((x) => x.state)
    assert.equal(states.filter((x) => x === 'active').length, 3, `burst 3: ${states.join()}`)
    assert.equal(states.filter((x) => x === 'unknown').length, 5, `останалите са unknown (без различим код): ${states.join()}`)
    // без профил: заявка от неудостоверена връзка → unknown
    const anonymous = await browser.newContext()
    try {
      const page = await anonymous.newPage()
      await anonymous.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.goto(`${origin}/health`)
      const reply = await page.evaluate(`new Promise((resolve) => {
        const socket = new WebSocket(${JSON.stringify(`ws://${host}:${gateway.port}/ws`)}); const seen = []
        socket.onmessage = (event) => { const f = JSON.parse(event.data); seen.push(f.type); if (f.type === 'connected') socket.send(JSON.stringify({ type: 'ludo_match_status_request', matchId: ${JSON.stringify(m)} })); if (f.type === 'ludo_match_status') { socket.close(); resolve(f) } }
        socket.onerror = () => resolve({ error: seen })
        setTimeout(() => resolve({ timeout: seen }), 8000)
      })`) as Record<string, unknown>
      assert.deepEqual({ ...reply, matchId: 'x' }, { ...missing, matchId: 'x' }, `неудостоверена връзка → същият unknown: ${JSON.stringify(reply)}`)
    } finally { await anonymous.close() }
    await leaveMatch(t, m)
    await leaveMatch(w2, m3)
  })

  await check('[R11] без JS грешки по време на сценариите', async () => {
    assert.deepEqual(all.flatMap((p) => p.errors), [])
  })
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

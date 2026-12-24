/**
 * checkNetRecoveryIntegrationE2E.ts — Е3 (net-recovery): ИНТЕГРАЦИЯ на всички механизми в реалното приложение при различни комбинации
 * на флаговете (PLAN §3, §6; RUNBOOK §4).
 *
 * Реален изолиран backend + продукционният bundle (dist) + Playwright/Chromium. Флаговете се включват през ИСТИНСКИЯ файл
 * `database/diagnostics/net-flags.json` (fs.watch → connected.netFlags). Всеки сценарий се пуска за набор от флагове и проверява
 * ИНВАРИАНТИ, а не вътрешности: никога два едновременно живи WebSocket-а; няма цикъл от reconnect/reload; черновата не се губи;
 * активният мач не се напуска и не се плаща/дебитира повторно; Белот/Свара не са засегнати (отделно: E2E_NET_FLAGS върху техните проверки).
 *
 * Набори (кумулативни според RUNBOOK §4 + отделни комбинации): off, telemetry, ludo, lobby, first, supervisor, wakeAct, all,
 * supervisorAlone, policyAlone, allButSupervisor.
 *
 *  [IL] кратко прекъсване в лобито с чернова: без reload, една връзка, черновата жива, ограничен брой сокети
 *  [IA] 3 ч отсъствие с чернова: lobbyReconcile → без reload; иначе reloadPolicy → отложен (лента); иначе досегашният reload (stale) с възстановена чернова
 *  [IU] прекъсване в активен мач на „Човече“: мачът остава, не се напуска, без втори дебит/изплащане, един сокет; финансов резултат на края = еднакъв за всички набори
 *  [IB] неуспешно първоначално свързване (с известни флагове): свързва се; с firstConnectNoReload — без reload; без цикъл
 *  [IF] мигаща мрежа (10 затваряния за ~22 s): без буря от сокети, без reload, една връзка, чернова жива
 *  [IK] аварийно изключване по време на цикъл (всичко включено): цикълът завършва без reload, сокетът е един, следващото прекъсване е досегашното
 *  [IC] недостъпен chunk по време на активен мач (всичко включено): без reload, мачът остава
 *  [IT] два таба на един профил: без ping-pong от reload-и и без втори жив сокет в таб
 *  [IZ] без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkNetRecoveryIntegrationE2E.ts [--skip-build]   (NR_INT_ONLY=<част от етикета>)
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page, type WebSocketRoute } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
// Съвместимост при rollback (Е3): NR_INT_BACKEND_ROOT/NR_INT_DIST сочат към ДРУГ build (напр. base commit) на сървъра/клиента; NR_INT_COMPAT=old-client|old-server
// казва, че очакванията са на legacy (стар клиент игнорира флаговете; стар сървър няма netFlags). NR_INT_SETS=off,all ограничава наборите.
const BACKEND_ROOT = process.env.NR_INT_BACKEND_ROOT ?? root
const DIST_DIR = process.env.NR_INT_DIST ?? join(root, 'dist')
const COMPAT = process.env.NR_INT_COMPAT ?? ''
const SETS_FILTER = (process.env.NR_INT_SETS ?? '').split(',').filter((name) => name !== '')
let passed = 0, failed = 0
const ONLY = process.env.NR_INT_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1800) : String(error)}`) }
}

console.log('\ncheckNetRecoveryIntegrationE2E\n')
if (!process.argv.includes('--skip-build') && COMPAT === '') {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// `maxLive` — най-много едновременно живи (CONNECTING/OPEN) сокети; пази се в sessionStorage, за да оцелее при reload на таба.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], doc: Math.random().toString(36).slice(2), maxLive: 0, shiftMs: 0 }; globalThis.__w = W;
const realNow = Date.now.bind(Date); Date.now = () => realNow() + W.shiftMs;
const Native = WebSocket;
const bump = () => { const live = W.sockets.filter((s) => s.readyState <= 1).length; W.maxLive = Math.max(W.maxLive, live); try { const prev = Number(sessionStorage.getItem('pika.e2e.maxLive') || 0); if (live > prev) sessionStorage.setItem('pika.e2e.maxLive', String(live)); } catch {} };
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket); bump();
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push({ ...JSON.parse(data), __sock: W.sockets.indexOf(socket) }); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|^error$|^net_flags$|^connected$|^session_displaced$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
globalThis.__setHidden = (hidden) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') }); document.dispatchEvent(new Event('visibilitychange')); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const diagnosticsDir = (dir: string) => join(dir, 'database', 'diagnostics')
const isolated = await createIsolatedSvaraRoot(BACKEND_ROOT)
await mkdir(diagnosticsDir(isolated.serverDir), { recursive: true })
const flagsFile = join(diagnosticsDir(isolated.serverDir), 'net-flags.json')
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'e2e-test-only', LIVEKIT_API_SECRET: 'e2e-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'e2etest',
} })
const gateway = await startSvaraGateway(DIST_DIR, () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }
const HOUR = 3_600_000
type Flags = Record<string, number>
type Net = { blocked: boolean; opened: number; current: { page: WebSocketRoute; server: WebSocketRoute } | null }
type Peer = { tag: string; id: string; cookie: string; context: BrowserContext; page: Page; errors: string[]; reloads: string[]; navs: { n: number }; net: Net }
const OVERLAY = '[data-offline-overlay="1"]'
const PILL = '[data-connection-recovering-banner="1"]'
const HELD_BAR = '[data-lobby-connection-bar="1"][data-lobby-bar-kind="reloadHeld"]'
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const LUDO_BAR = '[data-ludo-connection-bar="1"]'
const LOBBY_BAR = '[data-lobby-connection-bar="1"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'
const END_POPUP = '[data-ludo-game-end-backdrop="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))
const DRAFT = 'Недовършено съобщение преди прекъсването'

// ─── Набори от флагове ───────────────────────────────────────────────────────────────────────────────
const LUDO: Flags = { ludoCtx: 100, ludoLiveness: 100, ludoEndResolve: 100 }
const LOBBY: Flags = { telemetry: 100, ...LUDO, lobbyReconcile: 100, lobbySoftRetry: 100 }
const FIRST: Flags = { ...LOBBY, firstConnectNoReload: 100 }
const SUPERVISOR: Flags = { ...FIRST, wakeObserve: 100, supervisor: 100 }
const WAKEACT: Flags = { ...SUPERVISOR, wakeAct: 100 }
const ALL: Flags = { ...WAKEACT, reloadPolicy: 100, pwaSafe: 100 }
const { supervisor: _supervisor, ...ALL_BUT_SUPERVISOR } = ALL
void _supervisor
const SETS: Record<string, Flags> = {
  off: {},
  telemetry: { telemetry: 100 },
  ludo: { telemetry: 100, ...LUDO },
  lobby: LOBBY,
  first: FIRST,
  supervisor: SUPERVISOR,
  wakeAct: WAKEACT,
  all: ALL,
  supervisorAlone: { supervisor: 100, wakeObserve: 100, wakeAct: 100 },
  policyAlone: { reloadPolicy: 100, pwaSafe: 100 },
  allButSupervisor: ALL_BUT_SUPERVISOR,
}
/** Ефективните флагове за очакванията: стар клиент/стар сървър са винаги legacy, колкото и да е записано във файла. */
const effective = (set: string): Flags => (COMPAT === '' ? SETS[set]! : {})
const setFlags = (flags: Flags) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const hasFlag = (p: Peer, name: string, value: number) => p.page.evaluate(`__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`) as Promise<boolean>
async function applyFlagSet(name: string): Promise<void> {
  await setFlags(SETS[name]!)
  await settle(1500) // fs.watch → следващите връзки получават connected.netFlags
}

// ─── Среда ───────────────────────────────────────────────────────────────────────────────────────────────
async function openContext(cookie: string, net: Net, reloads: string[]): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: DESKTOP })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    const server = ws.connectToServer()
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => ws.send(m))
    ws.onClose(() => server.close())
    server.onClose(() => { try { ws.close() } catch { /* вече затворена */ } })
    net.current = { page: ws, server }
  })
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) reloads.push(req.url()) })
  return { context, page }
}
const live = (p: Peer, page: Page = p.page) => page.evaluate('__w.sockets.filter((s) => s.readyState <= 1).length') as Promise<number>
const opened = (_p: Peer, page: Page = _p.page) => page.evaluate('__w.sockets.length') as Promise<number>
const maxLive = (_p: Peer, page: Page = _p.page) => page.evaluate("Number(sessionStorage.getItem('pika.e2e.maxLive') || 0)") as Promise<number>
const docOf = (p: Peer) => p.page.evaluate('__w.doc') as Promise<string>
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const viaOf = (url: string) => new URL(url).searchParams.get('via')
const shiftTime = (p: Peer, ms: number) => ev(p, `(__w.shiftMs += ${ms})`)
function drop(p: Peer): void { p.net.blocked = true; const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
function dropOnce(p: Peer): void { const c = p.net.current; p.net.current = null; c?.server.close(); c?.page.close({ code: 4001, reason: 'e2e drop' }) }
const allow = (p: Peer): void => { p.net.blocked = false }
const inputValue = (p: Peer) => p.page.locator(CHAT_INPUT).first().inputValue()

async function register(tag: string, role: string | null): Promise<{ id: string; cookie: string }> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `nr-int-${tag}-${randomUUID()}@example.test`, password: 'NetRecovery1!', displayName: `NR${tag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}${randomUUID().replace(/-/g, '').slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== null) db((d) => d.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run(role, id))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  return { id, cookie: response.headers.getSetCookie()[0]!.split(';')[0]! }
}
const wallet = (id: string) => db((d) => (d.prepare('SELECT yellow_coins_balance AS v FROM profile_wallets WHERE profile_id = ?').get(id) as { v: number }).v)

const all: Peer[] = []
const report: string[] = []
async function peer(tag: string, kind: 'lobby' | 'ludo'): Promise<Peer> {
  const { id, cookie } = await register(tag, kind === 'lobby' ? 'pika_team' : null) // лоби чатът е само за екипа
  const net: Net = { blocked: false, opened: 0, current: null }
  const reloads: string[] = []
  const navs = { n: 0 }
  const p: Peer = { tag, id, cookie, ...(await openContext(cookie, net, reloads)), errors: [], reloads, navs, net }
  p.page.on('pageerror', (e) => p.errors.push(e.message))
  p.page.on('framenavigated', (frame) => { if (frame === p.page.mainFrame()) navs.n += 1 })
  await goto(p, kind)
  all.push(p)
  return p
}
async function goto(p: Peer, kind: 'lobby' | 'ludo'): Promise<void> {
  await p.page.goto(`${origin}${kind === 'lobby' ? '/lobby' : '/games/ludo'}`, { waitUntil: 'domcontentloaded' })
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await p.page.waitForSelector(kind === 'lobby' ? CHAT_INPUT : '[data-ludo-lobby="1"]', { state: 'attached', timeout: 30_000 })
  await wait(`${p.tag} жив сокет`, async () => (await live(p)) >= 1 && (await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean), 20_000)
}
async function typeDraft(p: Peer, text = DRAFT): Promise<void> {
  const input = p.page.locator(CHAT_INPUT).first()
  await input.click(); await input.fill(''); await input.type(text, { delay: 3 })
  await settle(700) // debounce на черновата
}
/** Общите инварианти: никога два живи сокета; без JS грешки. */
async function commonInvariants(p: Peer, label: string): Promise<void> {
  assert.ok((await maxLive(p)) <= 1, `${label}: два едновременно живи WebSocket-а (maxLive=${await maxLive(p)})`)
  assert.deepEqual(p.errors, [], `${label}: JS грешки`)
}

// ─── Мач на „Човече“ ─────────────────────────────────────────────────────────────────────────────────────────────
const received = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sentOf = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const ludoLeaveLogs = () => backend.output().split('\n').filter((line) => line.startsWith('[ludo-leave] ') && !line.includes('"suppressed"'))
  .map((line) => { try { return JSON.parse(line.slice('[ludo-leave] '.length)) as { matchId: string; profileId: string; src: string } } catch { return null } })
  .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
let stake = 0
async function startMatch(a: Peer, b: Peer): Promise<string> {
  const before = (await received(a, 'ludo_room_updated')).length
  await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
  await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > before, 10_000)
  const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
  await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
  await wait('старт на мач', async () => (await received(a, 'ludo_game_started')).length > 0 && (await received(b, 'ludo_game_started')).length > 0, 20_000)
  await Promise.all([a, b].map((p) => p.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })))
  return (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId
}
const markBoard = (p: Peer) => ev(p, `(() => { window.__overlayNode = document.querySelector('[data-ludo-overlay-root="1"]'); })()`)
const sameBoard = (p: Peer) => ev<boolean>(p, `window.__overlayNode != null && window.__overlayNode === document.querySelector('[data-ludo-overlay-root="1"]')`)

// ═══ СЦЕНАРИИ ═════════════════════════════════════════════════════════════════════════════════════════════════
async function scenarioLobbyOutage(set: string): Promise<void> {
  const p = await peer(`il-${set}`, 'lobby')
  await typeDraft(p)
  const doc = await docOf(p), base = await opened(p), navs = p.navs.n
  drop(p)
  await settle(4_000)
  allow(p)
  await wait('нов жив сокет', async () => (await opened(p)) > base && ((await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean), 45_000)
  await settle(3_000)
  assert.equal(p.reloads.length, 0, 'без reload заради прекъсване'); assert.equal(p.navs.n, navs, 'без навигация'); assert.equal(await docOf(p), doc)
  assert.equal(await inputValue(p), DRAFT, 'черновата е жива')
  assert.ok((await opened(p)) - base <= 8, `ограничен брой нови сокети (${(await opened(p)) - base})`)
  await commonInvariants(p, 'IL')
}

async function scenarioLongAbsence(set: string): Promise<void> {
  const f = effective(set)
  const p = await peer(`ia-${set}`, 'lobby')
  await typeDraft(p)
  const doc = await docOf(p)
  drop(p)
  await wait('пилюла/екран/лента', async () => (await count(p, PILL)) === 1 || (await count(p, OVERLAY)) === 1 || (await count(p, LOBBY_BAR)) === 1, 15_000)
  await shiftTime(p, 3 * HOUR)
  allow(p)
  if ((f.lobbyReconcile ?? 0) > 0) {
    await wait('жив сокет', async () => (await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean, 45_000)
    await settle(3_000)
    assert.equal(p.reloads.length, 0, 'lobbyReconcile: 3 ч отсъствие не презарежда'); assert.equal(await docOf(p), doc); assert.equal(await inputValue(p), DRAFT)
  } else if ((f.reloadPolicy ?? 0) > 0) {
    await wait('лента със спрян reload', async () => (await count(p, HELD_BAR)) === 1, 45_000)
    assert.equal(p.reloads.length, 0, 'reloadPolicy: reload с чернова е отложен'); assert.equal(await docOf(p), doc); assert.equal(await inputValue(p), DRAFT, 'черновата не е загубена')
  } else {
    await wait('досегашният reload (stale)', async () => p.reloads.length >= 1, 45_000)
    assert.equal(viaOf(p.reloads[0]!), 'stale', `via=stale: ${p.reloads[0]}`)
    await ev(p, '(() => { __w.shiftMs = 0 })()').catch(() => undefined) // записите от „бъдещето“ (+3 ч) се отхвърлят при зареждането
    await p.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    if (COMPAT !== 'old-client') await wait('възстановена чернова', async () => (await inputValue(p)) === DRAFT, 15_000) // стар клиент: без чернови (S1В-1)
  }
  assert.ok(p.reloads.length <= 1, `най-много един reload (${p.reloads.length})`)
  await commonInvariants(p, 'IA')
}

let ludoFinancialDelta: number | null = null
async function scenarioLudoOutage(set: string): Promise<void> {
  const f = effective(set)
  const a = await peer(`iu-a-${set}`, 'ludo'), b = await peer(`iu-b-${set}`, 'ludo')
  const total0 = wallet(a.id) + wallet(b.id)
  const m = await startMatch(a, b)
  await markBoard(a)
  const afterStart = [wallet(a.id), wallet(b.id)]
  assert.equal(total0 - (afterStart[0]! + afterStart[1]!), stake * 2, 'точно един дебит на залога за двамата')
  const base = await opened(a), navs = a.navs.n
  drop(a)
  await settle(5_000)
  allow(a)
  await wait('жив сокет', async () => (await opened(a)) > base && ((await a.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean), 60_000)
  await settle(4_000)
  assert.equal(await count(a, BOARD), 1, 'мачът остава видим'); assert.equal(a.reloads.length, 0, 'без reload'); assert.equal(a.navs.n, navs, 'без навигация')
  if ((f.ludoCtx ?? 0) > 0) assert.equal(await sameBoard(a), true, 'ludoCtx: бордът не се размонтира')
  assert.equal((await sentOf(a, 'leave_ludo_match')).length, 0, 'клиентът не е напускал мача'); assert.equal((await sentOf(a, 'ludo_reclaim_request')).length, 0, 'без автоматичен reclaim')
  assert.equal(ludoLeaveLogs().filter((entry) => entry.matchId === m && entry.profileId === a.id).length, 0, 'сървърът не е записал напускане')
  assert.deepEqual([wallet(a.id), wallet(b.id)], afterStart, 'без втори дебит и без изплащане по време на прекъсването')
  assert.ok((await opened(a)) - base <= 8, `ограничен брой нови сокети (${(await opened(a)) - base})`)
  // край на мача (изричното напускане на b = служебна победа на a): финансовият резултат е ЕДИНАКЪВ във всички набори
  await ev(b, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId: m, source: 'exit_confirm' })})`)
  await wait('край на мача при a', async () => (await count(a, END_POPUP)) === 1, 30_000).catch(() => undefined)
  await settle(2_000)
  const delta = total0 - (wallet(a.id) + wallet(b.id))
  if (ludoFinancialDelta === null) ludoFinancialDelta = delta
  assert.equal(delta, ludoFinancialDelta, `финансов резултат (комисионна) е еднакъв във всички набори: ${delta} срещу ${ludoFinancialDelta}`)
  assert.ok(wallet(a.id) > afterStart[0]!, 'победителят е получил изплащане точно веднъж (балансът му е над този след залога)')
  await commonInvariants(a, 'IU')
}

async function scenarioBoot(set: string): Promise<void> {
  const f = effective(set)
  const p = await peer(`ib-${set}`, 'lobby') // първо успешно свързване: запомня „последно известните“ флагове
  await wait('флаговете са при клиента', async () => Object.keys(f).length === 0 || (await hasFlag(p, Object.keys(f)[0]!, 100)), 15_000)
  p.reloads.length = 0
  p.net.blocked = true
  await p.page.reload({ waitUntil: 'domcontentloaded' })
  await settle(10_000)
  allow(p)
  await wait('свързване', async () => (await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)').catch(() => false)) as boolean, 90_000)
  await settle(5_000)
  const expectNoReload = (f.firstConnectNoReload ?? 0) > 0
  report.push(`IB ${set}: reload-и=${p.reloads.length} (${p.reloads.map((url) => viaOf(url)).join(',')}) сокети=${await opened(p)}`)
  // legacy (без флага) допуска reload след успешно свързване (D6) — но ограничен; с firstConnectNoReload — никакъв
  assert.ok(p.reloads.length <= (expectNoReload ? 0 : 3), `firstConnectNoReload=${f.firstConnectNoReload ?? 0}: reload-и ${p.reloads.length}`)
  assert.ok((await opened(p)) <= 15, `без буря от сокети (${await opened(p)})`)
  await p.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  const navs = p.navs.n
  await settle(5_000)
  assert.equal(p.navs.n, navs, 'няма цикъл: документът е стабилен')
  await commonInvariants(p, 'IB')
}

async function scenarioFlapping(set: string): Promise<void> {
  const p = await peer(`if-${set}`, 'lobby')
  await typeDraft(p)
  const doc = await docOf(p), navs = p.navs.n
  for (let i = 0; i < 10; i++) { dropOnce(p); await settle(2_200) }
  await wait('стабилно свързване', async () => (await live(p)) === 1 && ((await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean), 90_000)
  await settle(3_000)
  const total = await opened(p)
  report.push(`IF ${set}: сокети=${total}`)
  assert.ok(total <= 40, `без буря от свързвания (${total})`)
  assert.equal(p.reloads.length, 0); assert.equal(p.navs.n, navs); assert.equal(await docOf(p), doc); assert.equal(await inputValue(p), DRAFT)
  await commonInvariants(p, 'IF')
}

async function scenarioKillMidCycle(): Promise<void> {
  const a = await peer('ik-a', 'ludo'), b = await peer('ik-b', 'ludo')
  await wait('флаговете', async () => (await hasFlag(a, 'supervisor', 100)) && (await hasFlag(b, 'supervisor', 100)), 15_000)
  const m = await startMatch(a, b)
  await markBoard(a)
  const afterStart = [wallet(a.id), wallet(b.id)], navs = a.navs.n
  drop(a)
  await wait('лента на Ludo', async () => (await count(a, LUDO_BAR)) === 1, 15_000)
  await setFlags({}) // аварийно изключване по време на цикъл
  await settle(1_500)
  allow(a)
  await wait('възстановено', async () => (await count(a, LUDO_BAR)) === 0 && ((await a.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean), 60_000)
  await settle(2_000)
  assert.equal(await sameBoard(a), true, 'цикълът в ход завършва с латчнатите флагове: бордът не се размонтира'); assert.equal(a.reloads.length, 0); assert.equal(a.navs.n, navs)
  assert.equal(await count(a, BOARD), 1)
  // Следващото прекъсване е досегашното поведение — но НЕ веднага: епизодът на supervisor-а (латчът на клас A) приключва едва след ≥30 s стабилна връзка
  // (SUPERVISOR_STABLE_MS); прекъсване по-рано е продължение на същия цикъл и важат латчнатите флагове (A§10.3).
  await settle(32_000)
  dropOnce(a)
  for (let i = 0; i < 6; i++) { assert.equal(await count(a, LUDO_BAR), 0, 'флагът е 0: без нова лента'); await settle(500) }
  await wait('втори жив сокет', async () => ((await a.page.evaluate('__w.sockets.some((s) => s.readyState === 1)')) as boolean), 60_000)
  assert.deepEqual([wallet(a.id), wallet(b.id)], afterStart, 'финансите непроменени'); assert.equal((await sentOf(a, 'leave_ludo_match')).length, 0)
  await ev(b, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId: m, source: 'exit_confirm' })})`) // изчистване
  await commonInvariants(a, 'IK')
  await setFlags(ALL); await settle(1_500)
}

async function scenarioChunkInMatch(): Promise<void> {
  const a = await peer('ic-a', 'ludo'), b = await peer('ic-b', 'ludo')
  await wait('pwaSafe', async () => (await hasFlag(a, 'pwaSafe', 100)), 15_000)
  const m = await startMatch(a, b)
  const doc = await docOf(a), navs = a.navs.n
  assert.equal(await ev<boolean>(a, "window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))"), true, 'без preventDefault')
  await settle(1_000)
  await ev(a, '__setHidden(true)'); await settle(3_000) // дори скрита страница: мач в ход не се презарежда
  assert.equal(await docOf(a), doc, 'мач в ход: chunk_failure не презарежда'); assert.equal(a.navs.n, navs); assert.equal(await count(a, BOARD), 1)
  await ev(a, '__setHidden(false)')
  await ev(b, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId: m, source: 'exit_confirm' })})`)
  await commonInvariants(a, 'IC')
}

async function scenarioTwoTabs(set: string): Promise<void> {
  const p = await peer(`it-${set}`, 'lobby')
  const second = await p.context.newPage()
  second.on('pageerror', (e) => p.errors.push(e.message))
  let navs2 = 0
  second.on('framenavigated', (frame) => { if (frame === second.mainFrame()) navs2 += 1 })
  const navs1 = p.navs.n
  await second.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
  await second.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  const n1 = p.navs.n, n2 = navs2
  await settle(20_000)
  report.push(`IT ${set}: навигации таб1=${p.navs.n - n1} таб2=${navs2 - n2}; сокети таб1=${await opened(p)} таб2=${await opened(p, second)}`)
  assert.ok(p.navs.n - n1 <= 2 && navs2 - n2 <= 2, `без ping-pong от reload-и (таб1 ${p.navs.n - n1}, таб2 ${navs2 - n2})`)
  assert.ok((await maxLive(p, second)) <= 1 && (await maxLive(p)) <= 1, 'няма втори жив сокет в таб')
  assert.ok((await opened(p)) <= 12 && (await opened(p, second)) <= 12, 'без буря от свързвания')
  void navs1
  assert.deepEqual(p.errors, [], 'IT: JS грешки')
}

// ═══ Изпълнение ═══════════════════════════════════════════════════════════════════════════════════════════════
try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount

  const pick = (names: string[]) => names.filter((name) => SETS_FILTER.length === 0 || SETS_FILTER.includes(name))
  const lobbySets = pick(Object.keys(SETS))
  const absenceSets = pick(['off', 'lobby', 'all', 'policyAlone', 'supervisorAlone'])
  const ludoSets = pick(['off', 'ludo', 'lobby', 'supervisor', 'all', 'allButSupervisor', 'supervisorAlone'])
  const bootSets = pick(['off', 'first', 'all'])

  for (const set of lobbySets) await check(`[IL:${set}] кратко прекъсване в лобито с чернова`, async () => { await applyFlagSet(set); await scenarioLobbyOutage(set) })
  for (const set of absenceSets) await check(`[IA:${set}] 3 ч отсъствие с чернова`, async () => { await applyFlagSet(set); await scenarioLongAbsence(set) })
  for (const set of ludoSets) await check(`[IU:${set}] прекъсване в активен мач на „Човече“`, async () => { await applyFlagSet(set); await scenarioLudoOutage(set) })
  for (const set of bootSets) await check(`[IB:${set}] неуспешно първоначално свързване`, async () => { await applyFlagSet(set); await scenarioBoot(set) })
  for (const set of pick(['off', 'all'])) await check(`[IF:${set}] мигаща мрежа (10 затваряния)`, async () => { await applyFlagSet(set); await scenarioFlapping(set) })
  if (COMPAT === '') await check('[IK:all] аварийно изключване по време на цикъл на мач (всичко включено)', async () => { await applyFlagSet('all'); await scenarioKillMidCycle() })
  if (COMPAT === '') await check('[IC:all] недостъпен chunk по време на активен мач', async () => { await applyFlagSet('all'); await scenarioChunkInMatch() })
  for (const set of pick(['off', 'all'])) await check(`[IT:${set}] два таба на един профил`, async () => { await applyFlagSet(set); await scenarioTwoTabs(set) })

  await check('[IZ] без JS грешки в нито един участник', async () => { for (const p of all) assert.deepEqual(p.errors, [], p.tag) })
  console.log('\nДанни за доклада:\n  ' + report.join('\n  '))
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

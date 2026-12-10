/**
 * checkSvaraReconnectRecoveryReal.ts — автоматично възстановяване на Свара без
 * ръчно презареждане (реален Chromium, реален компилиран клиент, изолиран
 * backend и база — svaraRealIntegrationHarness).
 *
 * Полуотворен WebSocket: в страницата WebSocket е обвит — „мъртвият“ socket
 * остава readyState OPEN, но нищо не стига в нито една посока (send се поглъща,
 * входящите съобщения се задържат). Само в изолираното копие времето за ход е
 * 10 мин (иначе ходът изтича по време на измерванията) — правилата в repo-то не се пипат.
 *
 *  [A] реално затваряне на socket → ново свързване, мачът е възстановен
 *  [B] полуотворен socket → проверката за жива връзка го открива и заменя
 *  [I] задържани съобщения от стария socket след възстановяването не презаписват състоянието
 *  [C] browser offline → online
 *  [D] два неуспешни /health: при жива WS — без смяна; при полуотворена — замяна
 *  [E] връщане от фонов режим (visibilitychange)
 *  [F] синхронизация: ревизията на клиента = ревизията в базата, без екран за прекъсване
 *  [J] без безкрайни цикли: стабилна връзка не се сменя; офлайн — ограничени опити
 *  [G] мачът приключва по време на възстановяването (вкл. общ списък без мача) → краен резултат
 *  [H] балансът се опреснява от сървъра след възстановяването
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraReconnectRecoveryReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

console.log('\ncheckSvaraReconnectRecoveryReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Обвивка на WebSocket в страницата (виж заглавния коментар).
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], dead: new Set(), held: [], swallowed: 0, holdTypes: null, heldLive: [], injectAfterConnected: null };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { if (W.dead.has(socket)) { W.swallowed++; return; } realSend(data); };
  const listen = socket.addEventListener.bind(socket);
  socket.addEventListener = (type, listener, options) => listen(type, type !== 'message' ? listener : (event) => {
    const deliver = (ev) => typeof listener === 'function' ? listener.call(socket, ev) : listener.handleEvent(ev);
    if (W.dead.has(socket)) { W.held.push(() => deliver(event)); return; }
    let frame = null; try { frame = JSON.parse(event.data); } catch {}
    if (frame && W.holdTypes && W.holdTypes.includes(frame.type)) { W.heldLive.push(() => deliver(event)); return; }
    deliver(event);
    if (frame && frame.type === 'connected' && W.injectAfterConnected) {
      const fake = W.injectAfterConnected; W.injectAfterConnected = null;
      deliver(new MessageEvent('message', { data: JSON.stringify(fake) }));
    }
  }, options);
  return socket;
} });
globalThis.__halfOpen = () => { let n = 0; for (const s of W.sockets) if (s.readyState === 1 && !W.dead.has(s)) { W.dead.add(s); n++; } return n; };
globalThis.__releaseDeadHeld = () => { const h = W.held.splice(0); for (const f of h) { try { f(); } catch {} } return h.length; };
globalThis.__liveOpen = () => W.sockets.filter((s) => s.readyState === 1 && !W.dead.has(s)).length;
globalThis.__closeLive = () => { for (const s of W.sockets) if (s.readyState === 1 && !W.dead.has(s)) s.close(); };
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1 && !W.dead.has(x)); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
// Само в изолираното копие: 10 мин за ход (виж заглавния коментар).
const deadlinesJs = join(isolated.serverDir, 'dist/games/svara/runtime/svaraDeadlines.js')
const deadlinesSource = await readFile(deadlinesJs, 'utf8')
// Етап 3В: срокът за ход идва от svaraTurnMs(state) (изборът на масата
// 15/20/30 s), не от константата — подменя се тялото на функцията.
const TURN_FN = /(export function svaraTurnMs\(state\) \{\s*)return [^;]+;/
assert(TURN_FN.test(deadlinesSource), 'svaraTurnMs not found in isolated copy')
await writeFile(deadlinesJs, deadlinesSource.replace(TURN_FN, '$1return 600_000;'))

const backend = await startIsolatedSvaraBackend(isolated)
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { id: string; context: BrowserContext; page: Page; errors: string[]; authMe: number[]; reloads: number }
async function peer(tag: string): Promise<Peer> {
  const email = `svara-reconnect-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraReconnect1!', displayName: `SR${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  const context = await browser.newContext({ viewport: { width: 420, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id: body.session.profile.profileId, context, page, errors: [], authMe: [], reloads: 0 }
  page.on('pageerror', (e) => p.errors.push(e.message))
  page.on('request', (r) => { if (r.url().includes('/api/auth/me')) p.authMe.push(Date.now()) })
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) p.reloads++ })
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
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const overlay = (p: Peer) => ev<boolean>(p, `!!document.querySelector('[data-offline-overlay="1"]')`)
const clientRev = async (p: Peer) => Number(/rev (\d+)/.exec(await ev<string>(p, `document.querySelector('[data-svara-diagnostics]')?.textContent ?? ''`))?.[1] ?? NaN)
const socketsCreated = (p: Peer) => ev<number>(p, '__w.sockets.length')
const liveOpen = (p: Peer) => ev<number>(p, '__liveOpen()')
const setMarker = (p: Peer) => ev<string>(p, `window.__e2eMarker = 'm-' + Math.random(); window.__e2eMarker`)
const marker = (p: Peer) => ev<string | null>(p, 'window.__e2eMarker ?? null')
async function synced(p: Peer, matchId: string, timeoutMs = 15_000) {
  await wait('client revision = database revision, no disconnect screen', async () =>
    !(await overlay(p)) && await clientRev(p) === stored(matchId).revision && await liveOpen(p) === 1, timeoutMs)
}
async function command(p: Peer, matchId: string, cmd: Record<string, unknown>): Promise<boolean> {
  const before = stored(matchId).revision
  await ev(p, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: before, command: cmd })})`)
  try { await wait('server applied command', () => stored(matchId).revision > before, 1500); return true } catch { return false }
}
/** Кой е на ход в раздаване със залагане (null — раздаване на картите/показване/изплащане). */
const turnOwner = (matchId: string): string | null => db((d) => {
  const row = d.prepare('SELECT snapshot_json FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { snapshot_json: string }
  const round = JSON.parse(row.snapshot_json).state.round as { kind?: string; dealing?: boolean; betting?: { toAct?: string | null } } | null
  return (round?.kind === 'ordinary' || round?.kind === 'svara') && !round.dealing ? round.betting?.toAct ?? null : null
})
/**
 * Сървърен трафик (нова ревизия): поглеждане или ход от подадените играчи —
 * и двете са позволени само на играча на ход. Първо изчаква раздаване със залагане — по време на раздаването,
 * показването или изплащането никоя команда не минава (иначе — фалшив срив).
 */
async function bump(matchId: string, peers: Peer[]) {
  await wait('a betting turn is open', () => turnOwner(matchId) !== null, 20_000)
  for (const p of peers) if (await command(p, matchId, { type: 'look' })) return
  for (const p of peers) if (await act(p, matchId)) return
  throw new Error('could not produce server traffic')
}
async function act(p: Peer, matchId: string): Promise<boolean> {
  for (const kind of ['no-bet', 'call', 'stay-blind', 'fold']) if (await command(p, matchId, { type: 'act', action: { kind } })) return true
  return false
}
/** Местата се разбъркват: преди прекъсването на `from` ходът трябва да е у `to` (иначе `to` не може да произведе трафик). */
async function handTurnTo(matchId: string, to: Peer, from: Peer) {
  await wait('the turn is with the connected player', async () => {
    const turn = turnOwner(matchId)
    if (turn === to.id) return true
    if (turn === from.id) await act(from, matchId)
    return false
  }, 60_000)
  await synced(from, matchId)
}

const A = await peer('a'), B = await peer('b')
let matchId = ''
try {
  // ── Мач с двама играчи през реалния интерфейс ─────────────────────────────
  await A.page.click('[data-svara-create-open]')
  await A.page.click('[data-svara-create-form] button[type="submit"]')
  await A.page.waitForSelector('[data-svara-table-leave]')
  matchId = db((d) => (d.prepare("SELECT match_id AS m FROM svara_match_snapshots WHERE match_status = 'lobby' ORDER BY created_at DESC LIMIT 1").get() as { m: string }).m)
  await B.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click()
  for (const p of [A, B]) await p.page.waitForSelector('[data-svara-diagnostics]')
  await wait('match in progress after real dealing', () => stored(matchId).phase === 'in-progress', 10_000)
  await pause(6_000) // раздаването
  for (const p of [A, B]) await synced(p, matchId)
  await setMarker(A)

  await check('[J1] стабилна връзка 20 s без действия: socket-ът не се сменя, без екран (ping/pong при тишина)', async () => {
    const before = await socketsCreated(A)
    await pause(20_000)
    assert.equal(await socketsCreated(A), before, 'a healthy socket was replaced')
    assert.equal(await overlay(A), false)
    await synced(A, matchId)
  })

  await check('[A] реално затваряне на socket → ново свързване и възстановен мач, без презареждане', async () => {
    const before = await socketsCreated(A)
    await ev(A, '__closeLive()')
    await wait('new socket', async () => await socketsCreated(A) > before, 10_000)
    await synced(A, matchId)
    assert.equal(await marker(A) !== null, true, 'page was reloaded')
  })

  await check('[B][F] полуотворен socket (OPEN, без отговори) → открит от проверката за жива връзка и заменен; мачът синхронизиран', async () => {
    console.log(`         на ход преди прекъсването: ${turnOwner(matchId) === A.id ? 'A (прехвърля се на B)' : turnOwner(matchId) === B.id ? 'B' : 'никой (раздаване)'}`)
    await handTurnTo(matchId, B, A)
    const before = await socketsCreated(A), mark = await marker(A)
    assert.equal(await ev<number>(A, '__halfOpen()'), 1)
    const t0 = Date.now()
    await bump(matchId, [B]) // трафик, който полуотвореният socket не доставя
    assert.equal(await ev<number>(A, '__liveOpen()'), 0)
    await wait('dead socket replaced', async () => await socketsCreated(A) > before, 20_000)
    const detectedMs = Date.now() - t0
    assert((await ev<number>(A, '__w.swallowed')) >= 1, 'no ping was attempted on the dead socket')
    await synced(A, matchId)
    assert.equal(await marker(A), mark, 'page was reloaded')
    console.log(`         открит и заменен след ${Math.round(detectedMs / 100) / 10} s`)
    assert(detectedMs <= 16_000, `detection too slow: ${detectedMs} ms`)
  })

  await check('[I] задържаните съобщения от стария socket, доставени след възстановяването, не презаписват новото състояние', async () => {
    await bump(matchId, [A, B])
    await synced(A, matchId)
    const current = await clientRev(A)
    const released = await ev<number>(A, '__releaseDeadHeld()')
    assert(released >= 1, 'no stale frames were held')
    await pause(500)
    assert.equal(await clientRev(A), current, 'stale frame changed the view')
    assert.equal(await clientRev(A), stored(matchId).revision)
    assert.deepEqual(A.errors, [])
  })

  await check('[C] browser offline (socket полуотворен) → изоставен веднага; online → възстановяване', async () => {
    const before = await socketsCreated(A), mark = await marker(A)
    await ev(A, '__halfOpen()')
    await A.context.setOffline(true)
    await wait('disconnect screen shown and dead socket abandoned without waiting for liveness', async () => await overlay(A) && await liveOpen(A) === 0, 3_000)
    await pause(3_000)
    await A.context.setOffline(false)
    await wait('reconnected after online', async () => await socketsCreated(A) > before, 10_000)
    await synced(A, matchId)
    assert.equal(await marker(A), mark, 'page was reloaded')
  })

  await check('[E] връщане от фонов режим (visibilitychange) при полуотворен socket → проверка и замяна', async () => {
    const before = await socketsCreated(A)
    await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))`)
    await ev(A, '__halfOpen()')
    await pause(6_500)
    await ev(A, `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange'))`)
    await wait('replaced after returning to foreground', async () => await socketsCreated(A) > before, 12_000)
    await synced(A, matchId)
  })

  await check('[D1] /health не отговаря, но WS е жива → без смяна на връзката и без екран (няма цикъл на 30 s)', async () => {
    await A.context.route(`${origin}/health`, (route) => route.abort())
    const before = await socketsCreated(A)
    await pause(70_000) // два health опита (30 s при отворен WS)
    assert.equal(await socketsCreated(A), before, 'healthy socket replaced because of /health')
    assert.equal(await overlay(A), false, 'disconnect screen shown for a healthy socket')
    await synced(A, matchId)
  })

  await check('[D2] /health не отговаря и WS е полуотворена → замяна и възстановяване', async () => {
    const before = await socketsCreated(A)
    await ev(A, '__halfOpen()')
    await wait('replaced', async () => await socketsCreated(A) > before, 20_000)
    await A.context.unroute(`${origin}/health`)
    await synced(A, matchId, 40_000)
  })

  await check('[J2] 25 s без мрежа: ограничени опити за свързване (backoff), после възстановяване', async () => {
    const before = await socketsCreated(A)
    await ev(A, '__halfOpen()')
    await A.context.setOffline(true)
    await pause(25_000)
    const attempts = (await socketsCreated(A)) - before
    console.log(`         опити за свързване за 25 s офлайн: ${attempts}`)
    assert(attempts <= 12, `too many reconnect attempts: ${attempts}`)
    await A.context.setOffline(false)
    await synced(A, matchId, 20_000)
  })

  await check('[G][H] мачът приключва по време на възстановяването (вкл. общ списък без мача) → краен резултат, без безкраен екран; балансът се опреснява', async () => {
    const mark = await marker(A)
    await ev(A, '__halfOpen()')
    await A.context.setOffline(true)
    await wait('A is in reconnect', async () => await overlay(A) && await liveOpen(A) === 0, 3_000)
    // B напуска започналия мач → A е единственият активен → победител.
    await ev(B, `__sendLive(${JSON.stringify({ type: 'leave_svara_table', matchId, requestId: randomUUID() })})`)
    await wait('match finished in the database', () => stored(matchId).phase === 'finished', 20_000)
    assert.equal(stored(matchId).winnerId, A.id)
    // Общият списък (broadcast) никога не съдържа приключили мачове: подава се
    // точно след 'connected' на новата връзка — преди авторитетните отговори.
    await ev(A, `__w.injectAfterConnected = { type: 'svara_tables_list', tables: [], finished: [] }`)
    const authBefore = A.authMe.length
    await A.context.setOffline(false)
    await wait('end-of-match result shown, disconnect screen closed', async () =>
      !(await overlay(A)) && await ev<boolean>(A, `!!document.querySelector('[data-svara-match-end="winner"]')`), 15_000)
    assert.equal(await ev<boolean>(A, '__w.injectAfterConnected === null'), true, 'fake broadcast list was not delivered')
    assert.equal(await clientRev(A), stored(matchId).revision)
    assert.equal(await marker(A), mark, 'page was reloaded')
    await wait('balance refreshed from the server after recovery', () => A.authMe.length > authBefore, 5_000)
  })

  await check('[K0] без грешки в страниците', async () => {
    assert.deepEqual(A.errors, [])
    assert.deepEqual(B.errors, [])
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch((error) => console.error('backend stop:', error))
  await isolated.cleanup().catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

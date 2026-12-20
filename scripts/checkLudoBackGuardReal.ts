/**
 * checkLudoBackGuardReal.ts — S1А-2 (net-recovery, D1): Ludo Back guard в реален браузър.
 *
 * Реален изолиран backend + продукционният bundle (dist) + Playwright/Chromium. Покрива
 * T-BG1…T-BG8 (T-BG9 е в checkLudoBackGuard.ts) и сценариите от заданието:
 *   [B1] T-BG1  активен играч: Back → потвърждение; НЯМА leave_ludo_match; документът е същият
 *   [B2] T-BG2  отказ → играта остава; guard-ът е вдигнат наново; следващото Back пак иска потвърждение
 *   [B3] T-BG5  многократно/бързо Back и вече отворено потвърждение → един диалог; историята не расте
 *   [B4] T-BG3  потвърждение през Back → ТОЧНО един leave_ludo_match със source=back_confirm → forfeit
 *   [B5]        приключил мач: Back не праща leave и не отваря потвърждение; „ОК“ → end_ack (веднъж)
 *   [B6] T-BG4  бутон „Изход“ → exit_confirm (сървърният [ludo-leave] ред)
 *   [B7]        играч, заместен от бот: Back → потвърждението е над попъпа за бот; отказ → без leave
 *   [B8] T-BG8  зрител: Back непроменен (директен изход, без потвърждение и без leave)
 *   [B9]        чакаща маса: Back е непроменен (leave_ludo_room), без guard и без leave_ludo_match
 *   [B10] T-BG7 reload в мач: историята не расте; маркерът оцелява; Back пак иска потвърждение
 *   [B11]       WebSocket disconnect: Back отваря потвърждение; без leave_ludo_match без потвърждение
 *   [B12]       нетна история: един мач добавя точно един запис (/games) — колкото и преди S1А-2
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoBackGuardReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const ONLY = process.env.LUDO_BG_ONLY ?? '' // напр. LUDO_BG_ONLY=B17 — само избрани проверки (по-бърза диагностика)
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckLudoBackGuardReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// __doc се задава от всеки НОВ документ → разпознава презареждане/междудокументна навигация.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], pops: 0, doc: Math.random().toString(36).slice(2) }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|^error$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
window.addEventListener('popstate', () => { W.pops++; });
W.pushes = []; const nativePush = history.pushState.bind(history); history.pushState = function (state, title, url) { W.pushes.push({ url: String(url), from: location.pathname, len: history.length, stack: String(new Error().stack) }); return nativePush(state, title, url); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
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
type Peer = { tag: string; id: string; cookie: string; viewport: Viewport; context: BrowserContext; page: Page; errors: string[] }
const GUARD_KEY = 'ludoMatchGuard'
const EXIT_POPUP = '[data-ludo-exit-confirm-backdrop="1"]'
const END_POPUP = '[data-ludo-game-end-backdrop="1"]'
const TAKEOVER_POPUP = '[data-ludo-bot-takeover-backdrop="1"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'

async function openContext(p: Pick<Peer, 'cookie' | 'viewport'>): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(p.viewport.width < 500 ? { viewport: p.viewport, hasTouch: true, isMobile: true } : { viewport: p.viewport })
  const sep = p.cookie.indexOf('=')
  await context.addCookies([{ name: p.cookie.slice(0, sep), value: p.cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  return { context, page: await context.newPage() }
}
async function gotoLudoLobby(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await p.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 20_000 })
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${p.tag} live socket`, async () => await p.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
const grantVip = (id: string) => {
  const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
  db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
}
async function peer(tag: string, viewport: Viewport, vip = false): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `ludo-bg-${tag}-${randomUUID()}@example.test`, password: 'LudoBack1!', displayName: `BG${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) grantVip(id)
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const opened = await openContext({ cookie, viewport })
  const p: Peer = { tag, id, cookie, viewport, ...opened, errors: [] }
  p.page.on('pageerror', (e) => p.errors.push(e.message))
  await gotoLudoLobby(p)
  return p
}
async function reopen(p: Peer): Promise<void> {
  await p.context.close().catch(() => undefined)
  Object.assign(p, await openContext(p))
  p.page.on('pageerror', (e) => p.errors.push(e.message))
  await gotoLudoLobby(p)
}

const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const sentOf = <T = Record<string, unknown>>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const leaveFrames = (p: Peer) => sentOf<{ matchId: string; source?: string }>(p, 'leave_ludo_match')
const count = (p: Peer, selector: string) => p.page.locator(selector).count()
type Hist = { len: number; guard: boolean; path: string; doc: string; pops: number }
const hist = (p: Peer) => ev<Hist>(p, `({ len: history.length, guard: !!(history.state && history.state.${GUARD_KEY} === true), path: location.pathname, doc: __w.doc, pops: __w.pops })`)
async function pressBack(p: Peer): Promise<void> { await p.page.goBack({ waitUntil: 'commit', timeout: 10_000 }).catch(() => null) }
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))
const ludoLeaveLogs = () => backend.output().split('\n').filter((line) => line.startsWith('[ludo-leave] ') && !line.includes('"suppressed"'))
  .map((line) => { try { return JSON.parse(line.slice('[ludo-leave] '.length)) as { matchId: string; profileId: string; src: string; matchStatus: string; result: string } } catch { return null } })
  .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

let stake = 0
const runMain = !/B1[4-7]/.test(ONLY) // при избрани само B14–B17 основният сценарий (M1–M3) се пропуска
async function startMatch(a: Peer, b: Peer): Promise<string> {
  for (const p of [a, b]) await gotoLudoLobby(p)
  const before = (await received(a, 'ludo_room_updated')).length
  await ev(a, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
  await wait('стая', async () => (await received(a, 'ludo_room_updated')).length > before, 10_000)
  const roomId = (await received<{ room: { id: string } }>(a, 'ludo_room_updated')).at(-1)!.room.id
  await ev(b, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
  await wait('старт на мач', async () => (await received(a, 'ludo_game_started')).length > 0 && (await received(b, 'ludo_game_started')).length > 0, 20_000)
  await Promise.all([a, b].map((p) => p.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })))
  await wait('guard е вдигнат', async () => (await hist(a)).guard && (await hist(b)).guard, 5_000)
  return (await received<{ snapshot: { matchId: string } }>(a, 'ludo_game_started')).at(-1)!.snapshot.matchId
}
const confirmPopupHitTest = (p: Peer) => ev<boolean>(p, `(() => { const b = document.querySelector(${JSON.stringify(EXIT_POPUP)}); const t = document.elementFromPoint(innerWidth / 2, innerHeight / 2); return !!(b && t && b.contains(t)) })()`)

try {
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
  const a = await peer('a', DESKTOP)
  const b = await peer('b', MOBILE)
  const viewer = await peer('v', DESKTOP, true)

  // ── M1: a ↔ b ─────────────────────────────────────────────────────────────
  const lobbyLenA = (await hist(a)).len
  const m1 = runMain ? await startMatch(a, b) : ''
  const inMatch = await hist(a)
  let backPops = 0

  await check('[B1] T-BG1: Back при активен мач → потвърждение; НЯМА leave_ludo_match; същият документ; мачът остава', async () => {
    assert.equal(inMatch.len, lobbyLenA + 1, 'guard е добавил точно един запис при монтиране')
    assert.equal(inMatch.guard, true, 'history.state носи маркера')
    await pressBack(a)
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    const after = await hist(a)
    assert.equal(after.doc, inMatch.doc, 'същият документ (popstate, не презареждане)')
    assert.equal((await leaveFrames(a)).length, 0, 'без leave_ludo_match')
    assert.equal(await count(a, '[data-ludo-overlay-root="1"]'), 1, 'бордът е монтиран')
    assert.equal(await confirmPopupHitTest(a), true, 'потвърждението държи центъра на екрана')
    assert.match((await a.page.locator(EXIT_POPUP).innerText()).replace(/\s+/g, ' '), /жълтици/, 'същото съществуващо потвърждение (със залога)')
    backPops = after.pops
  })

  await check('[B2] T-BG2: отказ → играта остава; guard е вдигнат наново; следващото Back пак иска потвърждение', async () => {
    await a.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
    assert.equal(await count(a, EXIT_POPUP), 0, 'потвърждението е затворено')
    assert.equal(await count(a, '[data-ludo-overlay-root="1"]'), 1, 'играта остава')
    const afterCancel = await hist(a)
    assert.equal(afterCancel.guard, true, 'guard е възстановен (маркер в history.state)')
    assert.equal(afterCancel.len, inMatch.len, 'историята не е нараснала')
    assert.equal(afterCancel.path, inMatch.path)
    for (let round = 0; round < 3; round++) { // …и отново, и отново
      await pressBack(a)
      await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
      await a.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
      assert.equal(await count(a, EXIT_POPUP), 0)
    }
    const end = await hist(a)
    assert.equal(end.len, inMatch.len, 'след 3 допълнителни Back+отказ историята е със същата дължина')
    assert.equal(end.guard, true)
    assert.equal((await leaveFrames(a)).length, 0, 'още няма leave_ludo_match')
  })

  await check('[B3] T-BG5: многократно/бързо Back и вече отворено потвърждение → един диалог, без leave, историята не расте', async () => {
    for (let i = 0; i < 4; i++) { await a.page.evaluate('history.back()') } // бързи, без изчакване
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    await settle(500)
    assert.equal(await count(a, EXIT_POPUP), 1, 'точно един диалог')
    for (let i = 0; i < 3; i++) await pressBack(a) // със отворен диалог
    await settle(400)
    assert.equal(await count(a, EXIT_POPUP), 1, 'вече отвореното не се дублира')
    const h = await hist(a)
    assert.equal(h.len, inMatch.len, 'историята не расте')
    assert.equal(h.guard, true)
    assert.equal(h.doc, inMatch.doc, 'не сме напуснали документа')
    assert.equal((await leaveFrames(a)).length, 0, 'без leave_ludo_match')
    assert.equal(await count(a, '[data-ludo-overlay-root="1"]'), 1)
  })

  await check('[B4] T-BG3: потвърждение през Back → точно ЕДИН leave_ludo_match с source=back_confirm → forfeit като досега', async () => {
    assert.equal(await count(a, EXIT_POPUP), 1)
    await a.page.locator('[data-ludo-exit-confirm-submit="1"]').evaluate((button: HTMLButtonElement) => { button.click(); button.click(); button.click() })
    await wait('ludo_match_left', async () => (await received(a, 'ludo_match_left')).length > 0, 10_000)
    const frames = await leaveFrames(a)
    assert.equal(frames.length, 1, 'точно един кадър при тройно натискане')
    assert.deepEqual(frames[0], { type: 'leave_ludo_match', matchId: m1, source: 'back_confirm' })
    await a.page.waitForURL('**/games', { timeout: 10_000 })
    await wait('сървърен лог', async () => ludoLeaveLogs().some((l) => l.matchId === m1 && l.profileId === a.id), 5_000)
    const line = ludoLeaveLogs().find((l) => l.matchId === m1 && l.profileId === a.id)!
    assert.equal(line.src, 'back_confirm')
    assert.equal(line.result, 'ok')
    await b.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    assert.match(await b.page.locator(END_POPUP).innerText(), /победител/i, 'другият печели веднага — както досега при потвърден forfeit')
    assert.equal(await count(a, '[data-ludo-overlay-root="1"]'), 0, 'бордът е затворен при a')
  })

  await check('[B12] нетна история: един мач добавя точно един запис (/games) — колкото и преди S1А-2', async () => {
    const h = await hist(a)
    assert.equal(h.path, '/games')
    assert.equal(h.len, lobbyLenA + 1, 'guard записът е използван като целеви (replace), не е останал излишен')
    assert.equal(h.guard, false)
  })

  await check('[B5] приключил мач: Back не праща leave и не отваря потвърждение; „ОК“ → end_ack точно веднъж', async () => {
    const before = await hist(b)
    assert.equal(before.guard, true)
    await pressBack(b)
    await settle(500)
    assert.equal(await count(b, EXIT_POPUP), 0, 'без потвърждение за напускане при приключила игра')
    assert.equal(await count(b, END_POPUP), 1, 'финалният прозорец остава')
    assert.equal((await leaveFrames(b)).length, 0, 'Back не праща leave_ludo_match')
    const afterBack = await hist(b)
    assert.equal(afterBack.guard, true, 'guard е възстановен')
    assert.equal(afterBack.len, before.len)
    assert.equal(afterBack.doc, before.doc)
    await ev(b, "__w.pushes.push({ url: '--- DISMISS ---', from: location.pathname, len: history.length, stack: '' })")
    await b.page.locator('[data-ludo-game-end-dismiss="1"]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await b.page.waitForURL('**/games', { timeout: 10_000 })
    const frames = await leaveFrames(b)
    assert.equal(frames.length, 1, `end_ack точно веднъж (двойно синтетично натискане): ${JSON.stringify(frames)}`)
    assert.deepEqual(frames[0], { type: 'leave_ludo_match', matchId: m1, source: 'end_ack' })
    await wait('end_ack лог', async () => ludoLeaveLogs().some((l) => l.profileId === b.id && l.src === 'end_ack'), 5_000)
    const pushes = await ev<Array<{ url: string; from: string; len: number; stack: string }>>(b, '__w.pushes')
    const pushSummary = pushes.map((x) => ({ url: x.url, from: x.from, len: x.len, stack: x.stack.split(String.fromCharCode(10)).slice(2, 5).map((l) => l.trim().slice(0, 40) + '…' + l.trim().slice(-22)) }))
    // След мач заварената навигация на лобито добавя записи САМА (push '/games', после syncUrlPath връща
    // '/games/ludo'; ludo_match_left навигира втори път) — независимо от guard-а. Преди S1А-2 пътят е
    // (before.len − 1 без guard) + 4 push-а = before.len + 3; guard-ът не бива да добавя над това.
    await settle(600)
    const afterAck = await hist(b)
    assert.ok(afterAck.len <= before.len + 3, `end_ack не бива да трупа над заварения път (${afterAck.len} > ${before.len + 3}); pushState: ${JSON.stringify(pushSummary)}`)
    assert.ok(pushSummary.filter((x) => x.stack.some((l) => l.includes('restoreAfterBack'))).length <= 1, 'restoreAfterBack — само от моя единичен Back в теста')
  })

  // ── M2: a ↔ b, b е заместен от бот; зрител; бутон „Изход“ ─────────────────────
  const m2 = runMain ? await startMatch(a, b) : ''
  const lenM2 = (await hist(a)).len

  await check('[B7] играч, заместен от бот: Back → потвърждението е над попъпа за бот; отказ → без leave', async () => {
    await b.context.close()
    await settle(300)
    await reopen(b) // нов контекст; мачът се възстановява
    await b.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })
    await b.page.locator(TAKEOVER_POPUP).waitFor({ state: 'visible', timeout: 20_000 })
    await wait('guard при b', async () => (await hist(b)).guard, 5_000)
    await pressBack(b)
    await b.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await confirmPopupHitTest(b), true, 'потвърждението е над попъпа за бот')
    assert.equal((await leaveFrames(b)).length, 0)
    await b.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
    assert.equal(await count(b, EXIT_POPUP), 0)
    assert.equal(await count(b, TAKEOVER_POPUP), 1, 'попъпът за бот остава')
    assert.equal((await hist(b)).guard, true)
    assert.equal((await leaveFrames(b)).length, 0, 'без leave_ludo_match')
  })

  await check('[B8] T-BG8: зрител — Back непроменен: директен изход, без потвърждение, без leave_ludo_match, без guard', async () => {
    await viewer.page.evaluate("history.pushState(null, '', '/games/ludo')") // предишен запис в същия документ
    await viewer.page.locator('[data-ludo-lifecycle-tab="playing"]').first().click()
    await viewer.page.locator(`[data-ludo-watch-match="${m2}"]`).waitFor({ timeout: 15_000 })
    await viewer.page.locator(`[data-ludo-watch-match="${m2}"]`).click()
    await viewer.page.locator(BOARD).waitFor({ state: 'visible', timeout: 15_000 })
    const watching = await hist(viewer)
    assert.equal(watching.guard, false, 'зрителят няма guard')
    const lenBefore = watching.len
    await pressBack(viewer)
    await viewer.page.locator('[data-ludo-overlay-root="1"]').waitFor({ state: 'detached', timeout: 10_000 })
    assert.equal(await count(viewer, EXIT_POPUP), 0, 'без потвърждение за зрител')
    assert.equal((await leaveFrames(viewer)).length, 0, 'зрителят никога не праща leave_ludo_match')
    assert.equal((await sentOf(viewer, 'unwatch_ludo_match')).length, 1, 'наблюдението се прекратява (както досега)')
    assert.equal((await hist(viewer)).path, '/games', 'връща към /games както досега')
    assert.ok((await hist(viewer)).len <= lenBefore + 1, 'без натрупване на записи')
    assert.equal((await hist(viewer)).guard, false)
  })

  await check('[B6] T-BG4: бутон „Изход“ → потвърждение → source=exit_confirm (точно един кадър)', async () => {
    assert.equal((await hist(a)).len, lenM2)
    await a.page.locator('[data-ludo-exit-button="1"]').click()
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal((await leaveFrames(a)).length, 0, 'преди потвърждение няма кадър')
    await pressBack(a) // Back при отворено потвърждение от бутона → не се дублира и не сменя източника
    await settle(300)
    assert.equal(await count(a, EXIT_POPUP), 1)
    await a.page.locator('[data-ludo-exit-confirm-submit="1"]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await a.page.waitForURL('**/games', { timeout: 10_000 })
    const frames = await leaveFrames(a)
    assert.equal(frames.length, 1)
    assert.deepEqual(frames[0], { type: 'leave_ludo_match', matchId: m2, source: 'exit_confirm' })
    await wait('exit_confirm лог', async () => ludoLeaveLogs().some((l) => l.matchId === m2 && l.profileId === a.id && l.src === 'exit_confirm'), 5_000)
    await b.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    await b.page.locator('[data-ludo-game-end-dismiss="1"]').click()
    await b.page.waitForURL('**/games', { timeout: 10_000 })
  })

  // ── Чакаща маса ──────────────────────────────────────────────────────────────
  await check('[B9] чакаща маса: Back е непроменен (leave_ludo_room); без guard; без leave_ludo_match', async () => {
    const w = await peer('w', DESKTOP)
    // Реалният UI път (create-форма), за да е отворена чакалнята на собствената маса.
    await w.page.locator('[data-ludo-create-open="1"]').click()
    await w.page.locator('[data-ludo-create-form="1"] select[name="playerCount"]').selectOption('2')
    await w.page.locator('[data-ludo-create-form="1"] select[name="stake"]').selectOption(String(stake))
    await w.page.locator('[data-ludo-create-form="1"]').evaluate((form: HTMLFormElement) => form.requestSubmit())
    await wait('чакаща маса', async () => (await received(w, 'ludo_room_updated')).length > 0, 10_000)
    await w.page.evaluate("history.pushState(null, '', '/games/ludo')")
    const waiting = await hist(w)
    assert.equal(waiting.guard, false, 'без guard по време на чакане')
    await w.page.locator('[data-ludo-room-leave]').first().waitFor({ timeout: 10_000 })
    await pressBack(w)
    await wait('leave_ludo_room', async () => (await sentOf(w, 'leave_ludo_room')).length > 0, 5_000)
    assert.equal((await leaveFrames(w)).length, 0, 'чакаща маса никога не праща leave_ludo_match')
    assert.equal(await count(w, EXIT_POPUP), 0)
    assert.equal((await hist(w)).guard, false)
    await w.context.close()
  })

  // ── M3: reload + WebSocket disconnect ────────────────────────────────────────
  const m3 = runMain ? await startMatch(a, b) : ''
  const lenM3 = (await hist(a)).len

  await check('[B10] T-BG7: reload в мач → историята не расте; маркерът оцелява; Back пак иска потвърждение', async () => {
    const beforeReload = await hist(a)
    assert.equal(beforeReload.guard, true)
    await a.page.reload({ waitUntil: 'domcontentloaded' })
    await a.page.locator(BOARD).waitFor({ state: 'visible', timeout: 25_000 })
    await wait('guard след reload', async () => (await hist(a)).guard, 5_000)
    const afterReload = await hist(a)
    assert.notEqual(afterReload.doc, beforeReload.doc, 'наистина нов документ')
    assert.equal(afterReload.len, lenM3, 'reload не увеличава историята')
    await pressBack(a)
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 8_000 })
    const afterBack = await hist(a)
    assert.equal(afterBack.doc, afterReload.doc, 'Back след reload е popstate в същия документ (не междудокументна навигация)')
    assert.equal(afterBack.len, lenM3)
    assert.equal(afterBack.guard, true)
    assert.equal((await leaveFrames(a)).length, 0, 'без leave_ludo_match')
    await a.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
  })

  await check('[B11] WebSocket disconnect: Back отваря потвърждение; без leave_ludo_match без потвърждение; guard остава', async () => {
    await ev(a, '__w.sockets.forEach((s) => { try { s.close() } catch {} })')
    await wait('сокетът е затворен', async () => await ev<boolean>(a, '__w.sockets.every((s) => s.readyState !== 1)'), 5_000)
    const before = await hist(a)
    await pressBack(a)
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal((await hist(a)).doc, before.doc, 'същият документ')
    assert.equal((await hist(a)).guard, true)
    assert.equal((await leaveFrames(a)).length, 0, 'без leave_ludo_match при Back, дори без връзка')
    await a.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
    await pressBack(a)
    await a.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    assert.equal(await count(a, EXIT_POPUP), 1)
    assert.equal((await hist(a)).len, before.len, 'историята не расте')
    assert.equal((await leaveFrames(a)).length, 0)
    void m3
  })

  // ── Допълнителни проверки преди окончателното одобрение (точки 1–3) ─────────────
  const extra: Peer[] = []
  const anyLeaveLog = (matchId: string, profileId: string) => ludoLeaveLogs().some((l) => l.matchId === matchId && l.profileId === profileId)

  await check('[B14] прозорец при асинхронно монтиране: Back преди монтирането НЕ напуска мача; след монтирането guard-ът работи', async () => {
    const c = await peer('c', DESKTOP), d = await peer('d', MOBILE)
    extra.push(c, d)
    let release!: () => void
    const gate = new Promise<void>((done) => { release = done })
    // Ludo екранът е lazy chunk → задържаме го, за да държим прозореца „контролерът още не е монтиран“ отворен.
    await c.context.route('**/assets/createLudoFlowController-*.js', async (route) => { await gate; await route.fallback() })
    try {
      await c.page.evaluate("history.pushState(null, '', '/games/ludo')") // предишен запис в същия документ
      const lenBefore = (await hist(c)).len
      await ev(c, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
      await wait('стая', async () => (await received(c, 'ludo_room_updated')).length > 0, 10_000)
      const roomId = (await received<{ room: { id: string } }>(c, 'ludo_room_updated')).at(-1)!.room.id
      await ev(d, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
      await wait('мачът е стартиран при c', async () => (await received(c, 'ludo_game_started')).length > 0, 20_000)
      await d.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })
      await settle(400)
      assert.equal(await count(c, BOARD), 0, 'прозорецът е отворен: контролерът още не е монтиран')
      const mid = await hist(c)
      assert.equal(mid.guard, false, 'guard още няма (ensure() е след монтирането)')

      await pressBack(c) // Back В прозореца
      await settle(500)
      const afterBack = await hist(c)
      assert.equal(afterBack.doc, mid.doc, 'същият документ')
      assert.equal((await leaveFrames(c)).length, 0, 'Back в прозореца не праща leave_ludo_match')
      assert.equal((await received(c, 'ludo_match_left')).length, 0, 'мачът не е напуснат')
      assert.equal(await count(d, END_POPUP), 0, 'опонентът не е спечелил служебно (няма forfeit)')

      release()
      await c.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })
      await wait('guard след монтиране', async () => (await hist(c)).guard, 5_000)
      const mounted = await hist(c)
      assert.ok(mounted.len <= lenBefore + 1, `историята не расте повече от един guard запис (${mounted.len} > ${lenBefore + 1})`)
      assert.equal((await leaveFrames(c)).length, 0)
      await pressBack(c)
      await c.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
      assert.equal((await leaveFrames(c)).length, 0, 'след монтирането Back иска потвърждение')
      await c.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
      assert.equal(await count(d, END_POPUP), 0)
      const matchId = (await received<{ snapshot: { matchId: string } }>(c, 'ludo_game_started')).at(-1)!.snapshot.matchId
      assert.equal(anyLeaveLog(matchId, c.id), false, 'сървърът не е получил напускане')
    } finally { release() }
  })

  await check('[B15] Chrome history intervention (пропуснат guard): Back към по-стар запис в същия документ → потвърждение, без leave', async () => {
    const i = await peer('i', DESKTOP), j = await peer('j', MOBILE)
    extra.push(i, j)
    // Два обикновени записа преди мача → [E0, P1, P2] + guard; браузър, който прескача guard-а и P2, стига до P1.
    await i.page.evaluate("history.pushState(null, '', '/games/ludo'); history.pushState(null, '', '/games/ludo')")
    const m = await startMatch(i, j)
    const before = await hist(i)
    assert.equal(before.guard, true)
    await ev(i, 'history.go(-2)')
    await i.page.locator(EXIT_POPUP).waitFor({ state: 'visible', timeout: 5_000 })
    const after = await hist(i)
    assert.equal(after.doc, before.doc, 'същият документ (popstate, не презареждане)')
    assert.equal((await leaveFrames(i)).length, 0, 'без leave_ludo_match')
    assert.equal(after.guard, true, 'guard е вдигнат наново')
    await i.page.locator('[data-ludo-exit-confirm-cancel="1"]').click()
    assert.equal(await count(j, END_POPUP), 0)
    assert.equal(anyLeaveLog(m, i.id), false)
  })

  await check('[B16] Chrome history intervention (излизане от страницата): без доброволно напускане; мачът се възстановява', async () => {
    const e = await peer('e', DESKTOP), f = await peer('f', MOBILE)
    extra.push(e, f)
    // Предишен документ в историята → Back от приложението е междудокументно излизане (guard-ът е прескочен).
    const base = (await hist(e)).len // записите на приложението преди data: страницата
    await e.page.goto('data:text/html,<p>other</p>')
    await gotoLudoLobby(e)
    const m = await startMatch(e, f)
    const stepsBack = (await hist(e)).len - 1 - base // data: записът е на индекс base; текущият е последният
    await ev(e, `history.go(-${stepsBack})`).catch(() => null)
    await wait('страницата е напусната', async () => e.page.url().startsWith('data:'), 10_000)
    await settle(2500)
    assert.equal(anyLeaveLog(m, e.id), false, 'излизането от страницата не е напускане на мача')
    assert.equal(await count(f, END_POPUP), 0, 'опонентът не е спечелил служебно')
    // Връщане в приложението → мачът е жив и се възстановява (с обичайното заместване от бот, ако е настъпило).
    await e.page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
    await e.page.locator(BOARD).waitFor({ state: 'visible', timeout: 25_000 })
    assert.equal(anyLeaveLog(m, e.id), false)
  })

  await check('[B17] end_ack: защитата срещу двойно изпращане не блокира легитимен повторен опит (изпуснат кадър → reload → end_ack)', async () => {
    const g = await peer('g', DESKTOP), h = await peer('h', MOBILE)
    extra.push(g, h)
    const m = await startMatch(g, h)
    // h напуска (потвърдено) → g вижда финален прозорец.
    await ev(h, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId: m, source: 'exit_confirm' })})`)
    await g.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 15_000 })
    // „ОК“ при затворена връзка: кадърът не може да бъде изпратен (send() го изпуска, както и преди S1А-2).
    await g.page.evaluate(`(() => { __w.sockets.forEach((s) => { try { s.close() } catch {} }); document.querySelector('[data-ludo-game-end-dismiss="1"]').click(); })()`)
    await g.page.locator(BOARD).waitFor({ state: 'detached', timeout: 10_000 })
    assert.equal((await leaveFrames(g)).length, 0, 'кадърът е изпуснат (връзката беше затворена)')
    assert.equal(anyLeaveLog(m, g.id), false, 'сървърът не е получил end_ack')
    // Легитимният повторен опит е презареждане: новата страница е с празен списък, а мачът (все още при сървъра) се възстановява ПРИКЛЮЧЕН.
    await g.page.reload({ waitUntil: 'domcontentloaded' })
    await g.page.locator(BOARD).waitFor({ state: 'visible', timeout: 25_000 })
    await wait('guard след reload', async () => (await hist(g)).guard, 5_000)
    // Възстановен приключен мач: финалният прозорец не се показва сам (заварено поведение), затова Back го показва.
    // Преди S1А-2 Back напускаше директно; без това играчът няма изход (потвърждение за напускане няма при приключена игра).
    const restoredDoc = (await hist(g)).doc
    await pressBack(g)
    await g.page.locator(END_POPUP).waitFor({ state: 'visible', timeout: 8_000 })
    assert.equal((await hist(g)).doc, restoredDoc, 'същият документ')
    assert.equal((await hist(g)).guard, true, 'guard е вдигнат наново')
    assert.equal((await leaveFrames(g)).length, 0, 'Back само показва финалния прозорец — без leave_ludo_match')
    assert.equal(await count(g, EXIT_POPUP), 0)
    await g.page.locator('[data-ludo-game-end-dismiss="1"]').click()
    await wait('end_ack кадър', async () => (await leaveFrames(g)).length > 0, 5_000)
    const frames = await leaveFrames(g)
    assert.equal(frames.length, 1)
    assert.deepEqual(frames[0], { type: 'leave_ludo_match', matchId: m, source: 'end_ack' })
    await wait('end_ack лог', async () => ludoLeaveLogs().some((l) => l.matchId === m && l.profileId === g.id && l.src === 'end_ack'), 5_000)
  })

  const pageErrors = [a, b, viewer, ...extra].flatMap((p) => p.errors)
  await check('[B13] без JS грешки по време на сценариите', async () => { assert.deepEqual(pageErrors, []) })
} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

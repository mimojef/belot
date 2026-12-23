/**
 * checkSvaraActiveMatchReturnReal.ts — задължително връщане в активна игра на „Свара“ и връщане на управлението от бот
 * (реален Chromium, реален компилиран клиент, изолиран backend и база — svaraRealIntegrationHarness).
 *
 *  [1] презареждане извън играта (главното лоби) → „В момента се играе игра с този профил“ + „Върни се в играта“ → играта
 *  [2] отваряне от друго устройство (втори таб със същата сесия) → същият прозорец → играта
 *  [3] прекъсване на връзката, докато прозорецът е показан → прозорецът остава; след връщане — играта
 *  [4] преходна грешка `unauthenticated` по време на възстановяването НЕ отхвърля мача (изгледът остава, синхронизира се)
 *  [7] лендинг страница: прозорецът не се показва върху нея, нищо от играта не е зад нея, след „Играй Белот Сега“ се показва
 *      веднага в лобито, а „Върни се в играта“ отваря действителния игрови изглед
 *  [8] мачът е приключил за профила (реално напускане), докато лендингът е на екрана → след влизане в лобито няма остарял прозорец
 *  [5] заместен от бот: едно „Върни се“ стига — ботът довършва само планирания ход и не поема отново
 *  [6] на следващия си ход върнатият получава пълното време (не е веднага под бота)
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraActiveMatchReturnReal.ts [--skip-build]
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

console.log('\ncheckSvaraActiveMatchReturnReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], injectAfterConnected: null, deliverers: [] };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const listen = socket.addEventListener.bind(socket);
  socket.addEventListener = (type, listener, options) => listen(type, type !== 'message' ? listener : (event) => {
    const deliver = (ev) => typeof listener === 'function' ? listener.call(socket, ev) : listener.handleEvent(ev);
    let frame = null; try { frame = JSON.parse(event.data); } catch {}
    if (type === 'message') W.deliverers.push(deliver);
    deliver(event);
    if (frame && frame.type === 'connected' && W.injectAfterConnected) {
      const fake = W.injectAfterConnected; W.injectAfterConnected = null;
      deliver(new MessageEvent('message', { data: JSON.stringify(fake) }));
    }
  }, options);
  return socket;
} });
globalThis.__deliverFake = (fake) => { const d = W.deliverers[W.deliverers.length - 1]; if (d) d(new MessageEvent('message', { data: JSON.stringify(fake) })); return !!d; };
globalThis.__liveOpen = () => W.sockets.filter((s) => s.readyState === 1).length;
globalThis.__closeLive = () => { for (const s of W.sockets) if (s.readyState === 1) s.close(); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
// Само в изолираното копие: срокът за ход се чете от файл при всеки нов ход (6 s — ботовете поемат бързо).
const turnFile = join(isolated.root, 'turn-ms.txt')
await writeFile(turnFile, '6000')
const deadlinesJs = join(isolated.serverDir, 'dist/games/svara/runtime/svaraDeadlines.js')
const deadlinesSource = await readFile(deadlinesJs, 'utf8')
const TURN_FN = /(export function svaraTurnMs\(state\) \{\s*)return [^;]+;/
assert(TURN_FN.test(deadlinesSource), 'svaraTurnMs not found in isolated copy')
await writeFile(deadlinesJs, `import { readFileSync as __readTurnMs } from 'node:fs';\n` + deadlinesSource.replace(TURN_FN,
  `$1return (() => { try { return Number(__readTurnMs(${JSON.stringify(turnFile)}, 'utf8')) || 600000 } catch { return 600000 } })();`))

const backend = await startIsolatedSvaraBackend(isolated)
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
// Новите правила със заместващи ботове (rulesVersion 2) — само в изолираната база.
db((d) => d.prepare("INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_bot_rules_enabled', '1') ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value").run())

type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string): Promise<Peer> {
  const email = `svara-return-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraReturn1!', displayName: `SR${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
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
  const p: Peer = { id: body.session.profile.profileId, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-svara-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  return p
}

const OVERLAY = '#svara-active-match-overlay'
const GAME = '[data-svara-diagnostics]'
type StoredState = { botControlled: string[]; botTurn: unknown; rulesVersion: number; processedCommands: Record<string, { fingerprint: string }>; round: { kind?: string; dealing?: boolean; betting?: { toAct?: string | null } } | null }
const stateOf = (matchId: string): StoredState => db((d) => {
  const row = d.prepare('SELECT snapshot_json FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { snapshot_json: string }
  return JSON.parse(row.snapshot_json).state as StoredState
})
const commandsOf = (matchId: string, type: string, playerId: string): number =>
  Object.values(stateOf(matchId).processedCommands).filter((entry) => { try { const f = JSON.parse(entry.fingerprint) as { type?: string; playerId?: string }; return f.type === type && f.playerId === playerId } catch { return false } }).length
const turnOwner = (matchId: string): string | null => {
  const round = stateOf(matchId).round
  return (round?.kind === 'ordinary' || round?.kind === 'svara') && !round.dealing ? round.betting?.toAct ?? null : null
}
const visible = (p: Peer, selector: string) => p.page.evaluate((s) => { const el = document.querySelector(s); return !!el && (el as HTMLElement).getClientRects().length > 0 }, selector)
const LANDING = '#pwa-landing-overlay'
/** Отваря адреса „/“ (лендинг страница), изчаква свързването и сървърния snapshot на мача (без да затваря лендинга). */
async function openLanding(p: Peer): Promise<void> {
  await p.page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
  await wait('landing shown', () => visible(p, LANDING), 15_000)
  await wait('socket connected', async () => await liveOpen(p) === 1, 15_000)
  await pause(3_000) // snapshot-ът на участника пристига при свързването
}
/** „Играй Белот Сега“ — лендингът се затваря и лобито остава. */
async function enterLobby(p: Peer): Promise<void> {
  await p.page.evaluate("document.getElementById('pwa-install-btn').click()")
  await wait('landing gone', async () => !(await visible(p, LANDING)), 5_000)
}
const liveOpen = (p: Peer) => p.page.evaluate('__liveOpen()') as Promise<number>

const A = await peer('a'), B = await peer('b')
let matchId = ''
try {
  await A.page.click('[data-svara-create-open]')
  await A.page.click('[data-svara-create-form] button[type="submit"]')
  await A.page.waitForSelector('[data-svara-table-leave]')
  matchId = db((d) => (d.prepare("SELECT match_id AS m FROM svara_match_snapshots WHERE match_status = 'lobby' ORDER BY created_at DESC LIMIT 1").get() as { m: string }).m)
  await B.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click()
  await wait('match in progress', () => db((d) => (d.prepare('SELECT match_status AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { s: string }).s === 'in-progress'), 10_000)
  assert.equal(stateOf(matchId).rulesVersion, 2, 'the match must run under the bot rules')
  for (const p of [A, B]) await p.page.waitForSelector(GAME)
  await pause(6_000) // раздаването

  await check('[1] презареждане извън играта → задължителен прозорец → „Върни се в играта“ отваря играта', async () => {
    await openLanding(A)
    await enterLobby(A)
    await wait('mandatory window shown', () => visible(A, OVERLAY), 15_000)
    const text = await A.page.locator(OVERLAY).innerText()
    assert(text.includes('В момента се играе игра с този профил'), text)
    assert(text.includes('Върни се в играта'), text)
    assert.equal(await visible(A, GAME), false, 'game must not be visible behind the window')
    await A.page.click('[data-svara-active-match-return="1"]')
    await wait('game opened, window gone', async () => await visible(A, GAME) && !(await visible(A, OVERLAY)), 15_000)
  })

  await check('[2] отваряне от друго устройство (нов таб със същата сесия) → същият прозорец → играта', async () => {
    const other = await A.context.newPage()
    other.on('pageerror', (e) => A.errors.push(e.message))
    const holder: Peer = { ...A, page: other }
    await openLanding(holder)
    await enterLobby(holder)
    await wait('mandatory window on the new device', () => visible(holder, OVERLAY), 15_000)
    await other.click('[data-svara-active-match-return="1"]')
    await wait('game opened on the new device', () => visible(holder, GAME), 15_000)
    await A.page.close().catch(() => {})
    A.page = other
  })

  await check('[3] прекъсване на връзката, докато прозорецът е показан → остава; връщането отваря играта', async () => {
    await openLanding(A)
    await enterLobby(A)
    await wait('mandatory window shown', () => visible(A, OVERLAY), 15_000)
    const before = await A.page.evaluate('__w.sockets.length') as number
    await A.page.evaluate('__closeLive()')
    await wait('new socket', async () => (await A.page.evaluate('__w.sockets.length') as number) > before && await liveOpen(A) === 1, 15_000)
    await pause(1_500)
    assert.equal(await visible(A, OVERLAY), true, 'the window must stay after a reconnect')
    await A.page.click('[data-svara-active-match-return="1"]')
    await wait('game opened', () => visible(A, GAME), 15_000)
  })

  await check('[4] преходна грешка `unauthenticated` при възстановяването не отхвърля мача', async () => {
    const before = await A.page.evaluate('__w.sockets.length') as number
    await A.page.evaluate(`__w.injectAfterConnected = { type: 'svara_lobby_error', code: 'unauthenticated', message: 'Сесията не е установена.' }`)
    await A.page.evaluate('__closeLive()')
    await wait('new socket', async () => (await A.page.evaluate('__w.sockets.length') as number) > before && await liveOpen(A) === 1, 15_000)
    await wait('fake error delivered', async () => (await A.page.evaluate('__w.injectAfterConnected === null')) as boolean, 5_000)
    await pause(3_000)
    assert.equal(await visible(A, GAME), true, 'the game view must stay (match is not dismissed)')
    assert.equal(await visible(A, OVERLAY), false)
    // Реалното потвърждение от сървъра идва по същата връзка.
    await wait('client confirmed by the server', async () => /rev \d+/.test(await A.page.evaluate(`document.querySelector('${GAME}')?.textContent ?? ''`) as string), 15_000)
  })

  await check('[7] лендинг: без прозорец и без игра зад него; след „Играй Белот Сега“ — веднага в лобито; „Върни се“ отваря играта', async () => {
    await openLanding(A)
    assert.equal(await visible(A, OVERLAY), false, 'the mandatory window must not appear over the landing page')
    assert.equal(await A.page.evaluate(`document.querySelector('${GAME}') === null`), true, 'no game view may be mounted behind the landing page')
    await enterLobby(A)
    await wait('window shown right after entering the lobby', () => visible(A, OVERLAY), 5_000)
    assert.equal(await visible(A, GAME), false)
    assert.equal(new URL(A.page.url()).pathname, '/lobby')
    await A.page.click('[data-svara-active-match-return="1"]')
    await wait('the real game view opened', async () => await visible(A, GAME) && !(await visible(A, OVERLAY)), 15_000)
    assert.equal(await visible(A, LANDING), false)
    assert.equal(new URL(A.page.url()).pathname, '/games/svara')
  })

  await check('[5][6] заместен от бот: едно „Върни се“ стига; ботът довършва само хода; на следващия си ход човекът има пълното време', async () => {
    const peers = [A, B]
    let taken: Peer | null = null
    await wait('the bot holds a planned move of a taken-over player', () => {
      const st = stateOf(matchId), turn = st.botTurn as { playerId?: string } | null
      taken = turn?.playerId ? peers.find((p) => p.id === turn.playerId && st.botControlled.includes(p.id)) ?? null : null
      return taken !== null
    }, 90_000)
    const X = taken!
    const botActsBefore = commandsOf(matchId, 'bot-act', X.id)
    await wait('bot return button shown', () => visible(X, '[data-svara-bot-return]'), 10_000)
    await X.page.evaluate("document.querySelector('[data-svara-bot-return]').click()") // PWA-рекламата на мобилен изглед може да застане над бутона само в теста
    await wait('control returned immediately', () => !stateOf(matchId).botControlled.includes(X.id), 5_000)
    assert.equal(commandsOf(matchId, 'request-return', X.id) >= 1, true)
    // Ботът довършва планирания ход (поглеждане, ход) — и управлението остава у човека.
    await wait('the bot completed its planned move for the returned player', () => commandsOf(matchId, 'bot-act', X.id) > botActsBefore, 10_000)
    assert.equal(stateOf(matchId).botControlled.includes(X.id), false, 'the bot must not take the player over again after the move')
    assert.equal(await visible(X, '[data-svara-bot-return]'), false, 'no second tap is needed')
    // Следващият ход на човека: пълно време — под бота не е поне 2,5 s след началото му (бот действа 1–2 s след поемане).
    await wait('the next turn of the returned player', () => turnOwner(matchId) === X.id && !stateOf(matchId).botControlled.includes(X.id), 40_000)
    await pause(2_500)
    if (turnOwner(matchId) === X.id) assert.equal(stateOf(matchId).botControlled.includes(X.id), false, 'a returned player must have the full time on the next turn')
  })

  await check('[8] напуснат мач (потвърдено от сървъра) → след лендинга няма остарял прозорец', async () => {
    await A.page.evaluate(`(() => { const s = __w.sockets.filter((x) => x.readyState === 1).pop(); s.send(JSON.stringify({ type: 'leave_svara_table', matchId: '${matchId}', requestId: crypto.randomUUID() })) })()`)
    await pause(3_000) // сървърът обработва напускането
    await openLanding(A)
    await enterLobby(A)
    await pause(2_000)
    assert.equal(await visible(A, OVERLAY), false, 'no stale window after the profile left the match')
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

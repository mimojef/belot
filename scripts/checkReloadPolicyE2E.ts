/**
 * checkReloadPolicyE2E.ts — S2А (net-recovery): ReloadGate P1 в реалното приложение (Chromium + изолиран бекенд + продукционен bundle).
 *
 * Връзката се прекъсва/връща през `routeWebSocket`; дългото отсъствие се симулира със сдвижване на `Date.now()` на страницата (+3 ч) —
 * при изключени `lobbyReconcile`/`lobbySoftRetry` това е досегашният път `via=stale` (reload). Флагът `reloadPolicy` се включва през
 * ИСТИНСКИЯ файл `database/diagnostics/net-flags.json` (fs.watch → net_flags / connected.netFlags).
 *
 *  Фаза 0 — флаговете по подразбиране (няма файл):
 *   [G1] T-RP9  чернова в лоби чата + 3 ч прекъсване → досегашният reload (via=stale) НЕ се спира; нищо от S2А не действа
 *  Фаза 1 — reloadPolicy = 100:
 *   [R1]  T-RP1  чернова + фокусиран composer: reload се отлага; НЕБЛОКИРАЩА лента (не екран) с „Презареди страницата“; лобито остава достъпно; „запазено“ — само при потвърден запис
 *   [R1б] корекция 3: записът в sessionStorage е отказан → текстът НЕ твърди „запазено“ (предупреждава)
 *   [R1в] корекция 3: няма неизпратен текст (само фокус) → текстът не казва нищо за запис
 *   [R2]  T-RP5  „Презареди страницата“ → reload via=user_confirmed; черновата е записана ПРЕДИ навигацията и се възстановява
 *   [R3]  T-RP4/7 отложен reload: видима чиста страница → не; чисто + скрита → reload (via=stale); точно един
 *   [R4]         чиста страница → reload веднага (политиката не пречи); loop guard и lease отчитат точно един задействан reload
 *   [R5]  T-RP2  loop guard: 3 задействани reload-а за 10 мин → 4-тият е спрян; изричният избор работи; не се брои
 *   [R6]  корекция 1: reload-ът е отложен, но сесията е потвърдена и синхронизацията е приключила успешно → отменен (без reload, без лента, възстановено, REST опресняване)
 *   [R7]  корекция 2: активен мач на „Човече“ → неблокираща лента върху мача (не екран); „Презареди“ → user_confirmed
 *   [R8]         аварийно изключване (флаг 0) при отложен reload → при следващия чист момент — досегашното поведение
 *   [R9]         без JS грешки
 *
 * Междутабовото състезание (lease) е в checkReloadPolicyRaceE2E.ts: сървърът затваря по-старата връзка при втори таб на същия профил
 * (няма втори жив лоби сокет), затова два таба на един профил не могат да бъдат прекъснати и върнати едновременно в приложението.
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkReloadPolicyE2E.ts [--skip-build]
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
const ONLY = process.env.RELOAD_POLICY_ONLY ?? ''
async function check(label: string, run: () => Promise<void>) {
  if (ONLY !== '' && !label.includes(ONLY)) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckReloadPolicyE2E\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// `__w.shiftMs` измества Date.now() на страницата (дълго отсъствие); `maxLive` = най-много едновременно живи (CONNECTING/OPEN) сокети.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], received: [], doc: Math.random().toString(36).slice(2), maxLive: 0, shiftMs: 0 }; globalThis.__w = W;
const realNow = Date.now.bind(Date); Date.now = () => realNow() + W.shiftMs;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  W.maxLive = Math.max(W.maxLive, W.sockets.filter((s) => s.readyState <= 1).length);
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (f.type === 'net_flags' || f.type === 'connected' || /^ludo_/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
// Видимостта на страницата може да се подмени от теста (в headless всички страници са „видими“).
globalThis.__setHidden = (hidden) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') }); document.dispatchEvent(new Event('visibilitychange')); };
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

const DESKTOP = { width: 1366, height: 900 }
const HOUR = 3_600_000
type Net = { blocked: boolean; opened: number; all: Set<{ page: WebSocketRoute; server: WebSocketRoute }>; holdAuth: Promise<void> | null; releaseAuth: (() => void) | null; authRequests: number }
type Tab = { page: Page; errors: string[]; reloads: string[] }
type Peer = { tag: string; id: string; cookie: string; context: BrowserContext; tabs: Tab[]; net: Net }
const OVERLAY = '[data-offline-overlay="1"]'
const PILL = '[data-connection-recovering-banner="1"]'
const BTN = '#offline-retry-btn'
const BAR = '[data-lobby-connection-bar="1"]'
const HELD_BAR = '[data-lobby-connection-bar="1"][data-lobby-bar-kind="reloadHeld"]'
const HELD_BTN = '[data-lobby-bar-action="reload"]'
const LUDO_HELD_BAR = '[data-ludo-connection-bar="1"][data-ludo-bar-kind="reloadHeld"]'
const LUDO_HELD_BTN = '[data-ludo-bar-action="reload"]'
const BOARD = '[data-ludo-overlay-root="1"] [data-ludo-board="1"]'
const HELD_BASE = 'Страницата трябва да се презареди.'
const CHAT_INPUT = '[data-lobby-livechat-input="1"]'
const settle = (ms = 250) => new Promise((done) => setTimeout(done, ms))
const DRAFT = 'Недовършено съобщение преди прекъсването'

async function newTab(p: Pick<Peer, 'context'>): Promise<Tab> {
  const page = await p.context.newPage()
  const tab: Tab = { page, errors: [], reloads: [] }
  page.on('pageerror', (e) => tab.errors.push(e.message))
  page.on('request', (req) => { if (req.url().includes('offlineReload=')) tab.reloads.push(req.url()) })
  return tab
}
async function acceptConsent(page: Page): Promise<void> { await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {}) }
async function gotoLobby(tab: Tab): Promise<void> {
  await tab.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
  await acceptConsent(tab.page)
  await tab.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
  await wait('live socket', async () => await tab.page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
}
async function peer(tag: string, tabCount = 1): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `reload-policy-${tag}-${randomUUID()}@example.test`, password: 'ReloadPol1!', displayName: `RP${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  // Лоби чатът е само за екипа: роля pika_team отключва писането (чернова в лоби чата е нужна за сценариите).
  db((d) => d.prepare("UPDATE accounts SET role = 'pika_team' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)").run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  // Стая на „Човече“ изисква баланс (като в lobby E2E); лоби чатът — роля pika_team.
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const net: Net = { blocked: false, opened: 0, all: new Set(), holdAuth: null, releaseAuth: null, authRequests: 0 }
  const context = await browser.newContext({ viewport: DESKTOP })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  // Проверката на сесията (/api/auth/me) може да се задържи — за сценария „синхронизацията е в ход, докато минава времето“.
  await context.route('**/api/auth/me', async (route) => {
    net.authRequests += 1
    if (net.holdAuth !== null) await net.holdAuth
    await route.continue()
  })
  await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
    if (net.blocked) { ws.close({ code: 4000, reason: 'e2e offline' }); return }
    net.opened += 1
    const server = ws.connectToServer()
    const entry = { page: ws, server }
    net.all.add(entry)
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => ws.send(m))
    ws.onClose(() => { net.all.delete(entry); server.close() })
    server.onClose(() => { net.all.delete(entry); try { ws.close() } catch { /* вече затворена */ } })
  })
  await context.addInitScript(INIT_SCRIPT)
  const p: Peer = { tag, id, cookie, context, tabs: [], net }
  for (let i = 0; i < tabCount; i++) { const tab = await newTab(p); p.tabs.push(tab); await gotoLobby(tab) }
  return p
}

const ev = <T>(t: Tab, expr: string) => t.page.evaluate(expr) as Promise<T>
const count = (t: Tab, selector: string) => t.page.locator(selector).count()
const docOf = (t: Tab) => ev<string>(t, '__w.doc')
const liveSockets = (t: Tab) => ev<number>(t, '__w.sockets.filter((s) => s.readyState <= 1).length')
const maxLive = (t: Tab) => ev<number>(t, '__w.maxLive')
const shiftTime = (t: Tab, ms: number) => ev(t, `(__w.shiftMs += ${ms})`)
const viaOf = (url: string) => new URL(url).searchParams.get('via')
const setFlags = (flags: Record<string, number>) => writeFile(flagsFile, JSON.stringify({ v: 1, flags }), 'utf8')
const hasFlag = (t: Tab, name: string, value: number) => ev<boolean>(t, `__w.received.some((f) => (f.type === 'net_flags' || f.type === 'connected') && (f.netFlags ?? f)?.flags?.${name} === ${value})`)
const storageGet = (t: Tab, area: 'local' | 'session', key: string) => ev<string | null>(t, `${area}Storage.getItem(${JSON.stringify(key)})`)
const heldText = async (t: Tab) => (await t.page.locator(`${HELD_BAR} span`).textContent())?.trim()
const LOOP_KEY = 'pika.net.reload.log'
const LEASE_KEY = 'pika.net.reload.lease'

/** Прекъсва връзката на всички таба на профила: блокира новите и затваря текущите. */
function drop(p: Peer): void { p.net.blocked = true; for (const c of [...p.net.all]) { c.server.close(); c.page.close({ code: 4001, reason: 'e2e drop' }) } p.net.all.clear() }
const allow = (p: Peer): void => { p.net.blocked = false }
/** Типва чернова в лоби чата (фокусът остава в полето). */
async function typeDraft(t: Tab, text = DRAFT): Promise<void> {
  const input = t.page.locator(CHAT_INPUT).first()
  await input.click()
  await input.fill('')
  await input.type(text, { delay: 3 })
  await settle(700) // debounce на черновата (400 ms)
}
/** Чернова без фокус (полето не е активният елемент). */
async function blurComposer(t: Tab): Promise<void> { await t.page.locator(CHAT_INPUT).first().evaluate((el) => (el as HTMLElement).blur()) }
/** Достигане на „3 ч прекъсване“: пилюла → часовникът скача → връзката е позволена. */
async function outageThenReturn(p: Peer, t: Tab): Promise<void> {
  drop(p)
  await wait('прекъсване', async () => (await count(t, PILL)) === 1, 10_000)
  await shiftTime(t, 3 * HOUR)
  allow(p)
}
/** Флагът е стигнал до клиента (connected.netFlags или live net_flags). */
const waitFlag = (t: Tab, value: number) => wait('флаг при клиента', async () => await hasFlag(t, 'reloadPolicy', value), 20_000)

try {
  const all: Peer[] = []
  const mk = async (tag: string, tabs = 1) => { const p = await peer(tag, tabs); all.push(p); return p }

  // ═══ Фаза 0: флаговете по подразбиране (няма файл) ═══════════════════════════
  await check('[G1] T-RP9 по подразбиране: чернова + 3 ч прекъсване → досегашният reload (via=stale) НЕ се спира; нищо от S2А не действа', async () => {
    const p = await mk('g1'); const t = p.tabs[0]!
    await typeDraft(t)
    drop(p)
    await wait('пилюла', async () => (await count(t, PILL)) === 1, 10_000)
    await shiftTime(t, 3 * HOUR)
    allow(p)
    await wait('досегашният reload', async () => t.reloads.length >= 1, 45_000)
    assert.equal(viaOf(t.reloads[0]!), 'stale', `via=stale: ${t.reloads[0]}`)
    assert.equal(t.reloads.length, 1)
    await t.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    assert.equal(await storageGet(t, 'local', LEASE_KEY), null, 'без lease при изключен флаг')
    assert.equal(await storageGet(t, 'session', LOOP_KEY), null, 'без loop guard при изключен флаг')
  })

  // ═══ Фаза 1: reloadPolicy = 100 ═══════════════════════════════════════════════
  await setFlags({ reloadPolicy: 100 })
  await settle(1500) // fs.watch → net_flags; клас B е моментален

  /** Неблокираща лента със спрян reload е показана; блокиращият екран и пилюлата — не. */
  const waitHeldBar = (t: Tab, timeoutMs = 45_000) => wait('лента със спрян reload', async () => (await count(t, HELD_BAR)) === 1 && (await count(t, OVERLAY)) === 0 && (await count(t, PILL)) === 0, timeoutMs)

  await check('[R1] T-RP1 чернова + фокусиран composer: reload се отлага; НЕБЛОКИРАЩА лента с „Презареди страницата“; лобито остава достъпно; „запазено“ при потвърден запис', async () => {
    const p = await mk('r1'); const t = p.tabs[0]!
    await waitFlag(t, 100)
    await typeDraft(t)
    await ev(t, 'window.__marker = "same-document"')
    const doc = await docOf(t)
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    assert.equal(t.reloads.length, 0, 'без reload')
    assert.equal(await heldText(t), `${HELD_BASE} Написаното е запазено.`, 'записът е потвърден (прочетен обратно) → твърдението е позволено')
    assert.equal((await t.page.locator(`${HELD_BAR} ${HELD_BTN}`).textContent())?.trim(), 'Презареди страницата')
    assert.equal(await count(t, BTN), 0, 'няма блокиращ екран с бутон')
    assert.equal(await ev<string>(t, 'window.__marker'), 'same-document')
    assert.equal(await docOf(t), doc)
    // лентата не е блокираща: полето е достъпно и се пише в него
    await t.page.locator(CHAT_INPUT).first().click({ timeout: 3_000 })
    await t.page.keyboard.press('Control+End')
    await t.page.keyboard.type('!')
    assert.equal(await t.page.locator(CHAT_INPUT).first().inputValue(), `${DRAFT}!`, 'лобито остава достъпно под лентата')
    await wait('един жив сокет', async () => (await liveSockets(t)) === 1, 15_000)
    await settle(2500)
    assert.equal(t.reloads.length, 0, 'още без reload (потребителят не е потвърдил)')
    assert.equal(await maxLive(t), 1, 'никога два живи сокета')
  })

  await check('[R1б] корекция 3: записът в sessionStorage е отказан → текстът НЕ твърди „запазено“', async () => {
    const p = await mk('r1b'); const t = p.tabs[0]!
    await ev(t, `(() => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (String(key).startsWith('pika.draft.v1:')) throw new DOMException('quota', 'QuotaExceededError'); return original.call(this, key, value) } })()`)
    await typeDraft(t)
    assert.equal(await ev<boolean>(t, "Object.keys(sessionStorage).every((k) => !k.startsWith('pika.draft.v1:'))"), true, 'записът наистина е отказан')
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    const text = (await heldText(t))!
    assert.equal(text, `${HELD_BASE} Написаното може да не бъде запазено.`)
    assert.doesNotMatch(text, /Написаното е запазено/, 'без категорично твърдение')
    assert.equal(t.reloads.length, 0)
  })

  await check('[R1в] корекция 3: няма неизпратен текст (само фокус) → текстът не казва нищо за запис', async () => {
    const p = await mk('r1c'); const t = p.tabs[0]!
    await t.page.locator(CHAT_INPUT).first().click()
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    assert.equal(await heldText(t), HELD_BASE)
    assert.equal(t.reloads.length, 0)
  })

  await check('[R2] T-RP5 „Презареди страницата“ → reload via=user_confirmed; черновата е записана ПРЕДИ навигацията и се възстановява', async () => {
    const p = await mk('r2'); const t = p.tabs[0]!
    await typeDraft(t)
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    // нова редакция, чийто debounce още не е изтекъл → записът трябва да е станал от самия reload (преди навигацията)
    // (часовникът на страницата се връща към реалния: записите с време от „бъдещето“ — +3 ч — иначе се отхвърлят при зареждането; артефакт на симулацията)
    const saved = await ev<string>(t, `(() => {
      __w.shiftMs = 0;
      const input = document.querySelector('${CHAT_INPUT}'); input.value = ${JSON.stringify(DRAFT)} + ' (допълнено)';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('${HELD_BAR} ${HELD_BTN}').click();
      const key = Object.keys(sessionStorage).find((k) => k.startsWith('pika.draft.v1:'));
      return key ? sessionStorage.getItem(key) : '';
    })()`)
    assert.match(saved, /\(допълнено\)/, `чернова записана преди навигацията: ${saved}`)
    await wait('reload', async () => t.reloads.length >= 1, 15_000)
    assert.equal(t.reloads.length, 1); assert.equal(viaOf(t.reloads[0]!), 'user_confirmed', `via: ${t.reloads[0]}`)
    await t.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    await wait('възстановена чернова', async () => (await t.page.locator(CHAT_INPUT).first().inputValue()) === `${DRAFT} (допълнено)`, 15_000)
    assert.equal(await count(t, HELD_BAR), 0, 'нов документ без лентата'); assert.equal(await count(t, OVERLAY), 0)
  })

  await check('[R3] T-RP4/7 отложен reload: видима чиста страница → не; чисто + скрита → reload (via=stale); точно един', async () => {
    const p = await mk('r3'); const t = p.tabs[0]!
    await typeDraft(t)
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    // потребителят изпраща/изтрива написаното, но страницата е още видима
    await ev(t, `(() => { const i = document.querySelector('${CHAT_INPUT}'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur() })()`)
    await settle(800)
    await ev(t, '__setHidden(false)') // събитие visibilitychange при видима страница не е чист момент
    await settle(1500)
    assert.equal(t.reloads.length, 0, 'чисто, но видимо → не се презарежда пред потребителя')
    await ev(t, '__setHidden(true)')
    await wait('reload при скрита чиста страница', async () => t.reloads.length >= 1, 15_000)
    await settle(1500)
    assert.equal(t.reloads.length, 1, 'точно един reload'); assert.equal(viaOf(t.reloads[0]!), 'stale')
  })

  await check('[R4] чиста страница → reload веднага; loop guard и lease отчитат ТОЧНО един задействан reload', async () => {
    const p = await mk('r5'); const t = p.tabs[0]!
    await blurComposer(t)
    await outageThenReturn(p, t)
    await wait('reload', async () => t.reloads.length >= 1, 45_000)
    assert.equal(viaOf(t.reloads[0]!), 'stale'); assert.equal(t.reloads.length, 1)
    await t.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    const log = JSON.parse((await storageGet(t, 'session', LOOP_KEY))!) as number[]
    assert.equal(log.length, 1, `loop guard: един запис (${JSON.stringify(log)})`)
    const lease = JSON.parse((await storageGet(t, 'local', LEASE_KEY))!) as { id: string; at: number; st: string }
    assert.equal(lease.st, 'done', 'lease е потвърден')
  })

  await check('[R5] T-RP2 loop guard: 3 задействани reload-а за 10 мин → 4-тият е спрян; изричният избор работи; не се брои', async () => {
    const p = await mk('r6'); const t = p.tabs[0]!
    await blurComposer(t)
    drop(p)
    await wait('пилюла', async () => (await count(t, PILL)) === 1, 10_000)
    await shiftTime(t, 3 * HOUR)
    const now = await ev<number>(t, 'Date.now()')
    await ev(t, `sessionStorage.setItem('${LOOP_KEY}', JSON.stringify([${now - 1000}, ${now - 2000}, ${now - 3000}]))`)
    allow(p)
    await waitHeldBar(t)
    assert.equal(t.reloads.length, 0, 'loop guard спря автоматичния reload')
    await settle(2000); assert.equal(t.reloads.length, 0)
    assert.equal(JSON.parse((await storageGet(t, 'session', LOOP_KEY))!).length, 3, 'спряният не се брои')
    await t.page.locator(`${HELD_BAR} ${HELD_BTN}`).click()
    await wait('reload', async () => t.reloads.length >= 1, 15_000)
    assert.equal(viaOf(t.reloads[0]!), 'user_confirmed')
    await t.page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 30_000 })
    assert.equal(JSON.parse((await storageGet(t, 'session', LOOP_KEY))!).length, 3, 'user_confirmed не се брои')
  })

  await check('[R6] корекция 1: reload-ът би бил отложен (чернова), но сесията е потвърдена и синхронизацията е приключила успешно → отменен; възстановено без reload', async () => {
    const p = await mk('r7'); const t = p.tabs[0]!
    await typeDraft(t)
    await ev(t, 'window.__marker = "same-document"')
    const doc = await docOf(t)
    p.net.holdAuth = new Promise<void>((resolve) => { p.net.releaseAuth = resolve })
    const authBefore = p.net.authRequests
    drop(p)
    await wait('пилюла', async () => (await count(t, PILL)) === 1, 10_000)
    allow(p)
    await wait('синхронизацията е в ход (сесията се проверява)', async () => p.net.authRequests > authBefore, 30_000)
    assert.equal(t.reloads.length, 0)
    await shiftTime(t, 3 * HOUR) // докато синхронизацията тече, минават >120 s → решението е stale СЛЕД успешна синхронизация
    const authAtRelease = p.net.authRequests
    p.net.releaseAuth!(); p.net.holdAuth = null
    await wait('възстановено без reload', async () => (await count(t, PILL)) === 0 && (await liveSockets(t)) === 1, 30_000)
    await settle(2500)
    assert.equal(t.reloads.length, 0, 'отложеният reload е отменен')
    assert.equal(await count(t, OVERLAY), 0); assert.equal(await count(t, BAR), 0, 'без лента — няма какво да се предлага')
    assert.equal(await ev<string>(t, 'window.__marker'), 'same-document'); assert.equal(await docOf(t), doc)
    assert.equal(await t.page.locator(CHAT_INPUT).first().inputValue(), DRAFT, 'черновата е непокътната')
    await wait('REST опресняване на профила', async () => p.net.authRequests - authAtRelease >= 1, 15_000)
    assert.equal(await maxLive(t), 1)
    // и следващото прекъсване е нов цикъл (състоянието „reloading“ не е останало)
    drop(p)
    await wait('нова пилюла', async () => (await count(t, PILL)) === 1, 10_000)
    allow(p)
    await wait('отново възстановено', async () => (await count(t, PILL)) === 0 && (await liveSockets(t)) === 1, 30_000)
    assert.equal(t.reloads.length, 0)
  })

  await check('[R7] корекция 2: активен мач на „Човече“ → неблокираща лента върху мача (не екран); „Презареди“ → user_confirmed', async () => {
    const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
    const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
    const a = await mk('ludoa'); const b = await mk('ludob')
    const [ta, tb] = [a.tabs[0]!, b.tabs[0]!]
    const framesOf = (t: Tab, type: string) => ev<Array<Record<string, any>>>(t, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
    const before = (await framesOf(ta, 'ludo_room_updated')).length
    await ev(ta, `__sendLive(${JSON.stringify({ type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })})`)
    await wait('стая', async () => (await framesOf(ta, 'ludo_room_updated')).length > before, 10_000)
    const roomId = (await framesOf(ta, 'ludo_room_updated')).at(-1)!.room.id as string
    await ev(tb, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
    await wait('старт на мач', async () => (await framesOf(ta, 'ludo_game_started')).length > 0 && (await framesOf(tb, 'ludo_game_started')).length > 0, 20_000)
    await Promise.all([ta, tb].map((t) => t.page.locator(BOARD).waitFor({ state: 'visible', timeout: 20_000 })))
    const matchId = (await framesOf(ta, 'ludo_game_started')).at(-1)!.snapshot.matchId as string
    try {
      // при изключен ludoCtx мачът е в досегашния път на лобито: пилюла → дълго отсъствие (+3 ч) → решение stale → спряно (активен мач)
      await outageThenReturn(a, ta)
      await wait('лента върху мача', async () => (await count(ta, LUDO_HELD_BAR)) === 1 && (await count(ta, OVERLAY)) === 0 && (await count(ta, PILL)) === 0, 45_000)
      assert.equal(ta.reloads.length, 0, 'активен мач → без автоматичен reload')
      assert.equal(await count(ta, HELD_BAR), 0, 'лентата на лобито не се показва върху мач')
      assert.equal(await ta.page.locator(BOARD).isVisible(), true, 'бордът е видим и достъпен под лентата')
      assert.equal((await ta.page.locator(`${LUDO_HELD_BAR} span`).textContent())?.trim(), HELD_BASE, 'мач без чернова → без твърдение за запис')
      await settle(2000); assert.equal(ta.reloads.length, 0)
      await ta.page.locator(`${LUDO_HELD_BAR} ${LUDO_HELD_BTN}`).click()
      await wait('reload', async () => ta.reloads.length >= 1, 15_000)
      assert.equal(ta.reloads.length, 1); assert.equal(viaOf(ta.reloads[0]!), 'user_confirmed')
    } finally {
      await ev(tb, `__sendLive(${JSON.stringify({ type: 'leave_ludo_match', matchId, source: 'exit_confirm' })})`).catch(() => undefined)
    }
  })

  await check('[R8] аварийно изключване (флаг 0) при отложен reload → при следващия чист момент е досегашното поведение (reload)', async () => {
    const p = await mk('r8'); const t = p.tabs[0]!
    await typeDraft(t)
    await outageThenReturn(p, t)
    await waitHeldBar(t)
    await setFlags({}) // аварийно изключване
    await settle(2000)
    await ev(t, `(() => { const i = document.querySelector('${CHAT_INPUT}'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur() })()`)
    await ev(t, '__setHidden(true)')
    await wait('досегашното поведение', async () => t.reloads.length >= 1, 15_000)
    assert.equal(viaOf(t.reloads[0]!), 'stale')
    await setFlags({ reloadPolicy: 100 })
  })

  await check('[R9] без JS грешки', async () => {
    for (const p of all) for (const t of p.tabs) assert.equal(t.errors.length, 0, `${p.tag}: ${t.errors.join(' | ')}`)
  })

} finally {
  await browser.close().catch(() => undefined)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

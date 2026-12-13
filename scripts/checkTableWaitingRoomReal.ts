/**
 * checkTableWaitingRoomReal.ts — Етап 5: общата чакалня за „Свара“ и „Не се
 * сърди човече“ и поканите от нея (реален Chromium, реален компилиран клиент,
 * изолиран backend и база — svaraRealIntegrationHarness).
 *
 *  [S2]  Свара 2 места, автоматичен старт: чакалнята (desktop, тъмна) — играта, вход, сървърната награда,
 *        места, старт, време за ход, отброяване от сървърния срок, създател; mobile (светла) сяда през „+“ → старт → игровият екран
 *  [S3]  Свара 3 места, ръчен старт: запълване/освобождаване, refresh (същият срок), чужд „Стартирай“ отказан от сървъра,
 *        „Стартирай“ само при пълна маса, двойно натискане → една заявка → игровият екран
 *  [S4]  Свара 4 места: 4 места (3 свободни); изтичане на срока → съобщение, списъкът, без удържане
 *  [SI]  Свара, заключена маса (създадена през протокола): покани — изпращане, значка, отмяна, получаване,
 *        приемане → масата е отбелязана → свободно място през „+“; отказ; отказ на сървъра (няма достъп);
 *        непоканен не може да седне
 *  [L2]  Човече 2 места, автоматичен старт: чакалнята + сървърната награда (ludoPrizes); mobile сяда → игра
 *  [L4]  Човече 4 места, ръчен старт: запълване/освобождаване, refresh, „Премахни“ само за създателя,
 *        „Стартирай“ само при пълна стая, двойно натискане → една заявка → игра
 *  [LE]  Човече: изтичане на срока → съобщение, списъкът, без удържане
 *  [LI]  Човече, заключена стая: покана → приемане → отбелязана стая → „+“ → игра
 *  [B1]  Белот: без общата чакалня; формата „Нова маса“ е непроменена
 *  Корекции преди commit:
 *  [SN]/[LN] общото известие „създаде маса“ — само за отключена маса (Свара/Човече)
 *  [SI]/[LI] непоканен: неактивно „Необходима е покана“ вместо „+“; поканен (и след refresh) — активен „+“;
 *            висящите покани се възстановяват след refresh на създателя (от сървъра);
 *            приемане/отказ/изтичане обновяват състоянието
 *
 * В изолираното копие (само тук): срокът „5 минути“ изтича след 20 s,
 * поканата важи 25 s (вместо 60 s — за проверката на изтичането), а
 * лимитът за регистрации се нулира в тестовата база преди всяка регистрация.
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkTableWaitingRoomReal.ts [--skip-build]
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

console.log('\ncheckTableWaitingRoomReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|svara_table|svara_lobby|table_invite|private_room_created_notice|^error$/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
// Само в изолираното копие: „5 минути“ изчакване = 20 s (за проверката на изтичането).
const waitJs = join(isolated.serverDir, 'dist/tables/tableWaitTimeout.js')
const waitSource = await readFile(waitJs, 'utf8')
assert(waitSource.includes('return minutes * 60_000;'), 'wait duration source not found in isolated copy')
await writeFile(waitJs, waitSource.replace('return minutes * 60_000;', 'return minutes === 5 ? 20_000 : minutes * 60_000;'))
// Само в изолираното копие: поканата важи 25 s (проверката на изтичането).
const inviteJs = join(isolated.serverDir, 'dist/tables/tableInviteService.js')
const inviteSource = await readFile(inviteJs, 'utf8')
assert(inviteSource.includes('export const TABLE_INVITE_TTL_MS = 60_000;'), 'invite TTL source not found in isolated copy')
await writeFile(inviteJs, inviteSource.replace('export const TABLE_INVITE_TTL_MS = 60_000;', 'export const TABLE_INVITE_TTL_MS = 25_000;'))
const INVITE_TTL_MS = 25_000

const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1' } })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; name: string; cookie: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, path: string, readySelector: string, role: 'admin' | 'player' = 'admin'): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run()) // само тестовата база
  const email = `table-wait-${tag}-${randomUUID()}@example.test`
  const name = `TW${tag}${randomUUID().slice(0, 4)}`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'TableWait1!', displayName: name, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  if (role === 'admin') db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  setBalance(body.session.profile.profileId, 1_000_000)
  const context = await browser.newContext({ viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id: body.session.profile.profileId, name, cookie, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(readySelector)
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  // Поканите стигат само до отворени връзки — изчакваме живия WebSocket.
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
function setBalance(profileId: string, balance: number) {
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(profileId, balance))
}
const balanceOf = (profileId: string) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b)
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const send = (p: Peer, message: Record<string, unknown>) => ev(p, `__sendLive(${JSON.stringify(message)})`)
const sentOfType = (p: Peer, type: string) => ev<number>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)}).length`)
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const digits = (text: string | null) => Number((text ?? '').replace(/\D/g, ''))
const chipValue = (p: Peer, name: string) => p.page.locator(`[data-table-waiting] [data-table-waiting-${name}] .twr-chip-value`).textContent()
const ludoLedgerCount = () => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM ludo_match_economy_ledger').get() as { n: number }).n)
// match_id в журнала на Свара е обхватът на опита: `<matchId>:a<опит>` (svaraEconomyStore ledgerScope).
const svaraLedgerCount = (matchId: string) => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id = ? OR match_id LIKE ?').get(matchId, `${matchId}:%`) as { n: number }).n)

async function befriend(a: Peer, b: Peer) {
  const request = await fetch(`${api}/api/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: a.cookie, origin }, body: JSON.stringify({ profileId: b.id }) })
  assert.equal(request.status, 200, await request.clone().text())
  const list = await (await fetch(`${api}/api/friends`, { headers: { cookie: b.cookie } })).json() as { friendships: { incomingPending: Array<{ friendshipId: string; profile: { profileId: string } }> } }
  const pending = list.friendships.incomingPending.find((item) => item.profile.profileId === a.id)!
  const accept = await fetch(`${api}/api/friends/${encodeURIComponent(pending.friendshipId)}/accept`, { method: 'POST', headers: { cookie: b.cookie, origin } })
  assert.equal(accept.status, 200, await accept.clone().text())
}

async function svaraEntryFee(p: Peer): Promise<number> {
  const response = await fetch(`${api}/api/games/svara/access`, { headers: { cookie: p.cookie } })
  const body = await response.json() as { creationOptions: { entries: Array<{ entryFee: number }> } }
  return body.creationOptions.entries[0]!.entryFee
}
type SvaraTable = { matchId: string; prizeAmount?: number | null; waitExpiresAt?: number; players: Array<{ playerId: string }> }
async function createSvara(p: Peer, fields: Record<string, unknown>): Promise<SvaraTable> {
  await send(p, { type: 'create_svara_table', requestId: randomUUID(), entryPercent: 1, waitMinutes: 15, turnSeconds: 15, ...fields })
  await wait('svara table created', async () => (await received(p, 'svara_table_updated')).length > 0, 10_000)
  await p.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
  return (await received<{ table: SvaraTable }>(p, 'svara_table_updated'))[0]!.table
}
async function lastSvaraTable(p: Peer): Promise<SvaraTable> {
  return (await received<{ table: SvaraTable }>(p, 'svara_table_updated')).at(-1)!.table
}
const occupancy = async (p: Peer) => (await chipValue(p, 'occupancy'))?.trim()
const noticesFor = async (p: Peer, notificationId: string) => (await received<{ notificationId: string }>(p, 'private_room_created_notice')).filter((m) => m.notificationId === notificationId).length
const inviteBadge = async (p: Peer) => (await p.page.locator('[data-table-waiting-invite-count]').count()) === 0 ? 0 : Number((await p.page.locator('[data-table-waiting-invite-count]').textContent())?.trim())

try {
  const entryOwner = await peer('sa', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const fee = await svaraEntryFee(entryOwner)

  // ─── Свара: 2 места, автоматичен старт ───────────────────────────────────
  await check('[S2] Свара desktop: общата чакалня (тъмна) — играта, вход, сървърната награда, места, старт, ход, срок, създател', async () => {
    const a = entryOwner
    const table = await createSvara(a, { capacity: 2, entryFee: fee, startMode: 'auto' })
    const waiting = a.page.locator('[data-table-waiting]')
    assert.equal(await waiting.getAttribute('data-twr-theme'), 'dark')
    assert.equal((await waiting.locator('.twr-game').textContent())?.trim(), 'Свара')
    assert.equal(digits(await chipValue(a, 'entry')), fee)
    assert(typeof table.prizeAmount === 'number' && table.prizeAmount > 0, 'server prize')
    assert.equal(digits(await chipValue(a, 'prize')), table.prizeAmount)
    assert.equal(await occupancy(a), '1/2 заети')
    assert.equal((await chipValue(a, 'start-mode'))?.trim(), 'При запълване')
    assert.equal((await chipValue(a, 'turn'))?.trim(), '15 секунди')
    const countdown = a.page.locator('[data-table-waiting-countdown]')
    assert.equal(Number(await countdown.getAttribute('data-expires-at')), table.waitExpiresAt, 'absolute server deadline')
    assert.match((await countdown.textContent()) ?? '', /^Остават 1[45]:\d\d$/)
    assert.equal(await a.page.locator(`[data-table-waiting-occupant="${a.id}"] [data-table-waiting-creator]`).count(), 1)
    assert.equal(await a.page.locator('[data-table-waiting-free]').count(), 1)
    assert.equal(await a.page.locator('[data-table-waiting-start]').count(), 0, 'auto start: no start button')
    assert.equal(await a.page.locator('[data-table-waiting-invite-open]').count(), 0, 'unlocked table: no invite button')
    // Етап 6: текстовият чат е в слота; маса без глас → без лента на гласа.
    assert.equal(await a.page.locator('[data-table-waiting-communication] [data-table-chat-panel]').count(), 1, 'table chat in the waiting room')
    assert.equal(await a.page.locator('[data-table-waiting-communication] [data-voice-waiting-strip]').count(), 0, 'no voice strip without voice')
    const overflow = await waiting.evaluate((element) => element.scrollWidth > element.clientWidth + 1)
    assert.equal(overflow, false)
  })

  await check('[S2] Свара mobile (светла): сядане през „+“ → автоматичен старт → игровият екран и при двамата', async () => {
    const a = entryOwner
    const table = await lastSvaraTable(a)
    const b = await peer('sb', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
    const join = b.page.locator(`[data-svara-seat-join="${table.matchId}:1"]`)
    await join.waitFor({ timeout: 10_000 })
    await join.click()
    await a.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    await b.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    assert.equal(await b.page.locator('[data-table-waiting]').count(), 0)
    assert.equal(a.errors.length + b.errors.length, 0, [...a.errors, ...b.errors].join('; '))
    await b.context.close()
  })

  // ─── Свара: 3 места, ръчен старт ──────────────────────────────────────────
  const c = await peer('sc', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const d = await peer('sd', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
  let s3: SvaraTable | null = null
  await check('[S3] Свара 3 места, ръчен: запълване и освобождаване на място; „Стартирай“ е неактивен до пълна маса', async () => {
    s3 = await createSvara(c, { capacity: 3, entryFee: fee, startMode: 'manual', turnSeconds: 30 })
    assert.equal((await chipValue(c, 'turn'))?.trim(), '30 секунди')
    assert.equal((await chipValue(c, 'start-mode'))?.trim(), 'Ръчен')
    assert.equal(await c.page.locator('[data-table-waiting-start]').isDisabled(), true)
    assert.equal(await c.page.locator('[data-table-waiting-hint]').count(), 1)
    await d.page.locator(`[data-svara-seat-join="${s3.matchId}:2"]`).click()
    await d.page.locator('[data-table-waiting]').waitFor()
    assert.equal(await d.page.locator('[data-table-waiting]').getAttribute('data-twr-theme'), 'light')
    await wait('host sees 2/3', async () => await occupancy(c) === '2/3 заети', 5_000)
    assert.equal(await d.page.locator('[data-table-waiting-start]').count(), 0, 'non-creator has no start button')
    assert.equal((await d.page.locator('[data-table-waiting-status-line]').textContent())?.trim(), 'Чакаме още 1 играч')
    // Мястото на D е 3 (индекс 2) — както е избрано.
    assert.equal(await c.page.locator(`[data-table-waiting-seat="2"][data-table-waiting-occupant="${d.id}"]`).count(), 1)
    await d.page.locator('[data-table-waiting-leave]').click()
    await wait('host sees 1/3 after leave', async () => await occupancy(c) === '1/3 заети', 5_000)
    await d.page.locator(`[data-svara-seat-join="${s3.matchId}:1"]`).click()
    await wait('host sees 2/3 again', async () => await occupancy(c) === '2/3 заети', 5_000)
  })

  await check('[S3] Свара: refresh на създателя → същата чакалня, същият абсолютен срок', async () => {
    const before = await c.page.locator('[data-table-waiting-countdown]').getAttribute('data-expires-at')
    await c.page.reload({ waitUntil: 'domcontentloaded' })
    // Белот като образец: след презареждане чакалнята не се отваря сама — собствената маса е най-отгоре в „Чакащи“, „ВЛЕЗ“ я отваря.
    await c.page.locator('[data-svara-own-table-enter]').click()
    await c.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 15_000 })
    assert.equal(await c.page.locator('[data-table-waiting-countdown]').getAttribute('data-expires-at'), before)
    assert.equal(await occupancy(c), '2/3 заети')
  })

  await check('[S3] Свара: чужд „Стартирай“ се отказва от сървъра; при пълна маса — една заявка при двойно натискане → игра', async () => {
    const table = s3!
    await send(d, { type: 'start_svara_table', matchId: table.matchId, requestId: randomUUID() })
    await wait('non-creator start rejected', async () => (await received(d, 'svara_lobby_error')).length > 0, 5_000)
    assert.equal(await c.page.locator('[data-table-waiting]').count(), 1, 'still waiting')
    const e = await peer('se', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    await e.page.locator(`[data-svara-seat-join="${table.matchId}:2"]`).click()
    await wait('start enabled', async () => !(await c.page.locator('[data-table-waiting-start]').isDisabled()), 5_000)
    assert.equal((await c.page.locator('[data-table-waiting-status-line]').textContent())?.trim(), 'Масата е пълна — можеш да стартираш')
    await c.page.locator('[data-table-waiting-start]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    for (const p of [c, d, e]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    assert.equal(await sentOfType(c, 'start_svara_table'), 1, 'double click must send one start')
    assert.equal(c.errors.length + d.errors.length + e.errors.length, 0)
    await e.context.close()
  })
  await c.context.close(); await d.context.close()

  // ─── Свара: 4 места и изтичане ────────────────────────────────────────────
  await check('[S4] Свара 4 места: 3 свободни; срокът изтича → съобщение, списъкът, без удържане', async () => {
    const g = await peer('sg', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    const before = balanceOf(g.id)
    const table = await createSvara(g, { capacity: 4, entryFee: fee, startMode: 'auto', waitMinutes: 5 })
    assert.equal(await g.page.locator('[data-table-waiting-seat]').count(), 4)
    assert.equal(await g.page.locator('[data-table-waiting-free]').count(), 3)
    await wait('urgent countdown', async () => /^Остават 00:\d\d$/.test((await g.page.locator('[data-table-waiting-countdown]').textContent()) ?? '') && await g.page.locator('.twr-chip-urgent [data-table-waiting-countdown]').count() === 1, 5_000)
    const first = await g.page.locator('[data-table-waiting-countdown]').textContent()
    await g.page.waitForTimeout(1_600)
    assert.notEqual(await g.page.locator('[data-table-waiting-countdown]').textContent(), first, 'countdown ticks')
    await wait('waiting closed by server', async () => await g.page.locator('[data-table-waiting]').count() === 0, 35_000)
    assert(((await g.page.locator('[data-svara-lobby="1"]').textContent()) ?? '').includes('Времето за изчакване изтече'), 'expiry message')
    assert.equal(await g.page.locator('[data-svara-lifecycle-tab]').count() > 0, true, 'back on the list')
    assert.equal(balanceOf(g.id), before, 'no debit'); assert.equal(svaraLedgerCount(table.matchId), 0)
    await g.context.close()
  })

  // ─── Свара: покани от заключена маса ──────────────────────────────────────
  const h = await peer('sh', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const f = await peer('sf', DESKTOP, '/lobby', '[data-lobby-private-rooms-card="1"]')
  const k = await peer('sk', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
  const n = await peer('sn', DESKTOP, '/lobby', '[data-lobby-private-rooms-card="1"]', 'player') // без достъп до „Свара“
  for (const friend of [f, k, n]) await befriend(h, friend)
  let locked: SvaraTable | null = null
  await check('[SN] Свара: отключена маса → общото известие стига до приятеля; заключена → не', async () => {
    const open = await createSvara(k, { capacity: 2, entryFee: fee, startMode: 'auto' })
    await wait('notice for the unlocked table', async () => (await noticesFor(f, `svara:${open.matchId}`)) === 1, 5_000)
    await k.page.locator('[data-table-waiting-leave]').click()
    await k.page.locator('[data-table-waiting]').waitFor({ state: 'detached', timeout: 10_000 })
    locked = await createSvara(h, { capacity: 3, entryFee: fee, startMode: 'manual', locked: true })
    await f.page.waitForTimeout(1_500)
    assert.equal(await noticesFor(f, `svara:${locked.matchId}`), 0, 'locked table: no general notice')
    assert.equal(await noticesFor(k, `svara:${locked.matchId}`), 0, 'locked table: no general notice (svara page)')
  })

  await check('[SI] Свара: непоканен вижда неактивно „Необходима е покана“ вместо „+“', async () => {
    const table = locked!
    const seats = `[data-svara-list-seats="${table.matchId}"]`
    await wait('locked seats for the uninvited', async () => await k.page.locator(`${seats} [data-svara-seat-locked]`).count() === 2, 10_000)
    assert.equal(await k.page.locator(`[data-svara-seat-join^="${table.matchId}:"]`).count(), 0, 'no active + for the uninvited')
    assert(((await k.page.locator(`${seats} [data-svara-seat-locked]`).first().textContent()) ?? '').includes('Необходима е покана'))
  })

  await check('[SI] Свара: заключена маса → „Покани приятели“ → изпращане, значка, отмяна; получателят вижда и губи поканата', async () => {
    assert.equal(await h.page.locator('[data-table-waiting-locked]').count(), 1)
    await h.page.locator('[data-table-waiting-invite-open]').click()
    await h.page.locator(`[data-table-invite-picker="svara"] [data-table-invite-friend="${f.id}"]`).waitFor({ timeout: 10_000 })
    for (const friend of [f, k, n]) assert.equal(await h.page.locator(`[data-table-invite-friend="${friend.id}"]`).count(), 1)
    await h.page.locator(`[data-table-invite-send="${f.id}"]`).click()
    await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-sent]`).waitFor({ timeout: 5_000 })
    await f.page.locator('[data-table-invite-incoming]').waitFor({ timeout: 5_000 })
    assert((await f.page.locator('[data-table-invite-incoming]').textContent())?.includes(h.name))
    assert.match((await f.page.locator('[data-table-invite-incoming] [data-table-invite-expires]').textContent()) ?? '', /^(1:00|0:[0-5]\d)$/)
    await h.page.locator('[data-table-invite-picker-close]').click()
    await wait('badge 1', async () => (await h.page.locator('[data-table-waiting-invite-count]').textContent())?.trim() === '1', 3_000)
    await h.page.locator('[data-table-waiting-invite-open]').click()
    await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-cancel]`).click()
    await f.page.locator('[data-table-invite-incoming]').waitFor({ state: 'detached', timeout: 5_000 })
    await f.page.locator('[data-table-invite-toast]').waitFor({ timeout: 3_000 })
    await wait('badge cleared', async () => await h.page.locator('[data-table-waiting-invite-count]').count() === 0, 3_000)
  })

  await check('[SI] Свара: приемане → „Свара“ с отбелязана маса → свободно място през „+“ (сървърът пуска само поканения)', async () => {
    const table = locked!
    await h.page.locator(`[data-table-invite-send="${f.id}"]`).click()
    await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-sent]`).waitFor({ timeout: 5_000 })
    const sentExpires = await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-expires]`).getAttribute('data-table-invite-expires')
    // Refresh на създателя: висящата покана се възстановява от сървъра (значка + „Изпратена“, същият срок).
    await h.page.reload({ waitUntil: 'domcontentloaded' })
    // Белот като образец: след презареждане чакалнята не се отваря сама — собствената маса е най-отгоре в „Чакащи“, „ВЛЕЗ“ я отваря.
    await h.page.locator('[data-svara-own-table-enter]').click()
    await h.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 15_000 })
    await wait('badge restored after refresh', async () => await inviteBadge(h) === 1, 10_000)
    assert((await sentOfType(h, 'request_table_invite_state')) >= 1, 'state requested after refresh')
    await h.page.locator('[data-table-waiting-invite-open]').click()
    await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-sent]`).waitFor({ timeout: 10_000 })
    assert.equal(await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-expires]`).getAttribute('data-table-invite-expires'), sentExpires)
    assert.equal(await h.page.locator(`[data-table-invite-friend="${k.id}"] [data-table-invite-sent]`).count(), 0, 'only real pending invites')
    await f.page.locator('[data-table-invite-accept]').waitFor({ timeout: 5_000 })
    await f.page.locator('[data-table-invite-accept]').click()
    await f.page.locator(`[data-svara-invited-table="${table.matchId}"]`).waitFor({ timeout: 15_000 })
    assert.equal(new URL(f.page.url()).pathname, '/games/svara')
    await h.page.locator('[data-table-invite-toast]').waitFor({ timeout: 5_000 })
    await wait('badge cleared after accept', async () => await inviteBadge(h) === 0, 5_000)
    assert.equal(await h.page.locator(`[data-table-invite-friend="${f.id}"] [data-table-invite-sent]`).count(), 0)
    // Refresh на поканения: правото за сядане идва от сървъра → отбелязана маса с активен „+“.
    await f.page.reload({ waitUntil: 'domcontentloaded' })
    await f.page.locator(`[data-svara-invited-table="${table.matchId}"] [data-svara-seat-join="${table.matchId}:2"]`).waitFor({ timeout: 15_000 })
    assert.equal(await f.page.locator(`[data-svara-list-seats="${table.matchId}"] [data-svara-seat-locked]`).count(), 0)
    assert.equal(await k.page.locator(`[data-svara-seat-join^="${table.matchId}:"]`).count(), 0, 'still no + for the uninvited')
    await f.page.locator(`[data-svara-invited-table="${table.matchId}"] [data-svara-seat-join="${table.matchId}:2"]`).click()
    await f.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
    await wait('host sees the invitee', async () => await h.page.locator(`[data-table-waiting-occupant="${f.id}"]`).count() === 1, 5_000)
    assert.equal(await h.page.locator(`[data-table-invite-friend="${f.id}"]`).count(), 0, 'seated friend leaves the picker')
  })

  await check('[SI] Свара: отказ от поканата; отказ на сървъра (няма достъп); непоканен не може да седне', async () => {
    const table = locked!
    await h.page.locator(`[data-table-invite-send="${k.id}"]`).click()
    await k.page.locator('[data-table-invite-decline]').waitFor({ timeout: 5_000 })
    await k.page.locator('[data-table-invite-decline]').click()
    await wait('host toast for decline', async () => ((await h.page.locator('[data-table-invite-toast]').textContent()) ?? '').includes('отказа'), 5_000)
    await wait('badge cleared after decline', async () => await inviteBadge(h) === 0, 5_000)
    assert.equal(await k.page.locator(`[data-svara-seat-join^="${table.matchId}:"]`).count(), 0, 'decline gives no +')
    await send(k, { type: 'join_svara_table', matchId: table.matchId, seat: 1, requestId: randomUUID() })
    await wait('locked refusal', async () => (await received<{ code: string }>(k, 'svara_lobby_error')).some((m) => m.code === 'table_locked'), 5_000)
    await h.page.locator(`[data-table-invite-send="${n.id}"]`).click()
    await h.page.locator(`[data-table-invite-friend="${n.id}"] [data-table-invite-note="no_game_access"]`).waitFor({ timeout: 5_000 })
    assert.equal(await h.page.locator(`[data-table-invite-send="${n.id}"]`).isDisabled(), true)
    assert.equal((await received(n, 'table_invite_received')).length, 0, 'no invite delivered')
    assert.equal(h.errors.length + f.errors.length + k.errors.length, 0, [...h.errors, ...f.errors, ...k.errors].join('; '))
  })

  await check('[SI] Свара: неотговорена покана изтича → прозорецът, значката и „Изпратена“ изчезват; след refresh няма висяща', async () => {
    await h.page.locator(`[data-table-invite-send="${k.id}"]`).click()
    await k.page.locator('[data-table-invite-incoming]').waitFor({ timeout: 5_000 })
    await wait('badge 1 before expiry', async () => await inviteBadge(h) === 1, 5_000)
    await wait('expired for both sides', async () => await k.page.locator('[data-table-invite-incoming]').count() === 0 && await inviteBadge(h) === 0, INVITE_TTL_MS + 10_000)
    assert.equal(await h.page.locator(`[data-table-invite-friend="${k.id}"] [data-table-invite-sent]`).count(), 0)
    assert((await received<{ inviteId: string }>(k, 'table_invite_expired')).length >= 1, 'expired event to the invitee')
    assert.equal(await k.page.locator(`[data-svara-seat-join^="${locked!.matchId}:"]`).count(), 0, 'expiry gives no +')
    await h.page.reload({ waitUntil: 'domcontentloaded' })
    // Белот като образец: след презареждане чакалнята не се отваря сама — собствената маса е най-отгоре в „Чакащи“, „ВЛЕЗ“ я отваря.
    await h.page.locator('[data-svara-own-table-enter]').click()
    await h.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 15_000 })
    await wait('state after refresh', async () => (await received(h, 'table_invite_state')).length >= 1, 10_000)
    assert.equal(await inviteBadge(h), 0, 'no pending invites after expiry + refresh')
    assert.equal(h.errors.length + k.errors.length, 0, [...h.errors, ...k.errors].join('; '))
  })
  for (const p of [h, f, k, n]) await p.context.close()

  // ─── Не се сърди човече ───────────────────────────────────────────────────
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }>; ludoPrizes: Array<{ stakeAmount: number; byPlayerCount: Record<string, number | null> }> }
  const stake = rooms.rooms.filter((r) => r.isEnabled && r.minLevel <= 1)[0]!.stakeAmount
  const prizes = rooms.ludoPrizes.find((p) => p.stakeAmount === stake)!
  type LudoRoom = { id: string; expiresAt?: number }
  async function createLudo(p: Peer, fields: Record<string, unknown>): Promise<LudoRoom> {
    await send(p, { type: 'create_ludo_room', stake, waitMinutes: 15, turnSeconds: 15, ...fields })
    await wait('ludo room created', async () => (await received(p, 'ludo_room_updated')).length > 0, 10_000)
    // Суровото създаване (без формата) не отваря чакалнята сама — като при презареждане, „ВЛЕЗ“ я отваря.
    await p.page.locator('[data-ludo-own-room-enter]').click()
    await p.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
    return (await received<{ room: LudoRoom }>(p, 'ludo_room_updated'))[0]!.room
  }

  await check('[L2] Човече desktop: чакалнята + сървърната награда; mobile сяда през „+“ → автоматичен старт → игра', async () => {
    const a = await peer('la', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const room = await createLudo(a, { playerCount: 2, manualStart: false })
    assert.equal((await a.page.locator('[data-table-waiting] .twr-game').textContent())?.trim(), 'Не се сърди човече')
    assert.equal(digits(await chipValue(a, 'entry')), stake)
    assert.equal(digits(await chipValue(a, 'prize')), prizes.byPlayerCount['2'])
    assert.equal(await occupancy(a), '1/2 заети')
    assert.equal(Number(await a.page.locator('[data-table-waiting-countdown]').getAttribute('data-expires-at')), room.expiresAt)
    assert.equal(await a.page.locator('[data-table-waiting]').getAttribute('data-twr-theme'), 'dark')
    const b = await peer('lb', MOBILE, '/games/ludo', '[data-ludo-lobby="1"]')
    await b.page.locator(`[data-ludo-room-join="${room.id}"]`).click()
    await wait('game started for both', async () => (await received(a, 'ludo_game_started')).length > 0 && (await received(b, 'ludo_game_started')).length > 0, 15_000)
    await wait('waiting room gone', async () => await a.page.locator('[data-table-waiting]').count() === 0 && await b.page.locator('[data-table-waiting]').count() === 0, 10_000)
    assert.equal(a.errors.length + b.errors.length, 0, [...a.errors, ...b.errors].join('; '))
    await a.context.close(); await b.context.close()
  })

  await check('[L4] Човече 4 места, ръчен: запълване/освобождаване, refresh, „Премахни“ само за създателя, една заявка за старт → игра', async () => {
    const lc = await peer('lc', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const room = await createLudo(lc, { playerCount: 4, manualStart: true })
    assert.equal(await lc.page.locator('[data-table-waiting-seat]').count(), 4)
    assert.equal(digits(await chipValue(lc, 'prize')), prizes.byPlayerCount['4'])
    const ld = await peer('ld', MOBILE, '/games/ludo', '[data-ludo-lobby="1"]')
    await ld.page.locator(`[data-ludo-room-join="${room.id}"]`).click()
    await ld.page.locator('[data-table-waiting]').waitFor()
    assert.equal(await ld.page.locator('[data-table-waiting]').getAttribute('data-twr-theme'), 'light')
    await wait('2/4', async () => await occupancy(lc) === '2/4 заети', 5_000)
    assert.equal(await ld.page.locator('[data-ludo-room-kick], [data-table-waiting-start]').count(), 0, 'non-creator: no kick/start')
    assert.equal(await lc.page.locator(`[data-ludo-room-kick="${ld.id}"]`).count(), 1)
    await ld.page.locator('[data-table-waiting-leave]').click()
    await wait('1/4 after leave', async () => await occupancy(lc) === '1/4 заети', 5_000)
    await ld.page.locator(`[data-ludo-room-join="${room.id}"]`).click()
    await wait('2/4 again', async () => await occupancy(lc) === '2/4 заети', 5_000)
    const expires = await lc.page.locator('[data-table-waiting-countdown]').getAttribute('data-expires-at')
    await lc.page.reload({ waitUntil: 'domcontentloaded' })
    // Белот като образец: след презареждане чакалнята не се отваря сама — собствената маса е най-отгоре в „Чакащи“, „ВЛЕЗ“ я отваря.
    await lc.page.locator('[data-ludo-own-room-enter]').click()
    await lc.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 15_000 })
    assert.equal(await lc.page.locator('[data-table-waiting-countdown]').getAttribute('data-expires-at'), expires)
    assert.equal(await lc.page.locator('[data-table-waiting-start]').isDisabled(), true)
    const le = await peer('le', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const lf = await peer('lf', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    for (const p of [le, lf]) await p.page.locator(`[data-ludo-room-join="${room.id}"]`).click()
    await wait('start enabled', async () => !(await lc.page.locator('[data-table-waiting-start]').isDisabled()), 5_000)
    await lc.page.locator('[data-table-waiting-start]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await wait('game started', async () => (await received(lc, 'ludo_game_started')).length > 0, 15_000)
    assert.equal(await sentOfType(lc, 'start_ludo_room'), 1, 'double click must send one start')
    for (const p of [lc, ld, le, lf]) assert.equal(p.errors.length, 0, p.errors.join('; '))
    for (const p of [lc, ld, le, lf]) await p.context.close()
  })

  await check('[LE] Човече: срокът изтича → съобщение, списъкът, без удържане', async () => {
    const lx = await peer('lx', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const before = balanceOf(lx.id), ledger = ludoLedgerCount()
    await createLudo(lx, { playerCount: 2, manualStart: false, waitMinutes: 5 })
    await wait('waiting closed by server', async () => await lx.page.locator('[data-table-waiting]').count() === 0, 35_000)
    assert(((await lx.page.locator('[data-ludo-lobby="1"]').textContent()) ?? '').includes('Времето за изчакване изтече'))
    assert.equal(await lx.page.locator('[data-ludo-lifecycle-tab]').count() > 0, true)
    assert.equal(balanceOf(lx.id), before); assert.equal(ludoLedgerCount(), ledger)
    await lx.context.close()
  })

  await check('[LI]+[LN] Човече: известие само за отключена; непоканен без „+“; refresh възстановява поканата и правото; приемане → „+“ → игра', async () => {
    const lh = await peer('lh', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const li = await peer('li', MOBILE, '/lobby', 'body')
    const lj = await peer('lj', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    await befriend(lh, li)
    // [LN] отключена стая → общото известие; заключена → не.
    const open = await createLudo(lh, { playerCount: 2, manualStart: false })
    await wait('notice for the unlocked room', async () => (await noticesFor(li, `ludo:${open.id}`)) === 1, 5_000)
    await lh.page.locator('[data-table-waiting-leave]').click()
    await lh.page.locator('[data-table-waiting]').waitFor({ state: 'detached', timeout: 10_000 })
    await send(lh, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: false, locked: true, waitMinutes: 15, turnSeconds: 15 })
    // Суровото създаване (без формата) не отваря чакалнята сама — като при презареждане, „ВЛЕЗ“ я отваря.
    await lh.page.locator('[data-ludo-own-room-enter]').click()
    await lh.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
    const room = (await received<{ room: LudoRoom & { locked?: true } }>(lh, 'ludo_room_updated')).at(-1)!.room
    assert(room.id !== open.id && room.locked === true)
    await li.page.waitForTimeout(1_500)
    assert.equal(await noticesFor(li, `ludo:${room.id}`), 0, 'locked room: no general notice')
    assert.equal(await noticesFor(lj, `ludo:${room.id}`), 0, 'locked room: no general notice (ludo page)')
    // Непоканен: неактивен бутон „Необходима е покана“; директно влизане → отказ от сървъра.
    await lj.page.locator(`[data-ludo-room-locked="${room.id}"]`).waitFor({ timeout: 10_000 })
    assert.equal(await lj.page.locator(`[data-ludo-room-locked="${room.id}"]`).isDisabled(), true)
    assert.equal(await lj.page.locator(`[data-ludo-room-join="${room.id}"]`).count(), 0)
    assert.equal(await lj.page.locator('[data-ludo-room-invite-required]').count() >= 1, true)
    await send(lj, { type: 'join_ludo_room', ludoRoomId: room.id })
    await wait('ludo locked refusal', async () => (await received<{ code?: string }>(lj, 'error')).some((m) => m.code === 'ludo_room_locked'), 5_000)
    await lh.page.locator('[data-table-waiting-invite-open]').click()
    await lh.page.locator(`[data-table-invite-picker="ludo"] [data-table-invite-send="${li.id}"]`).click()
    await li.page.locator('[data-table-invite-accept]').waitFor({ timeout: 5_000 })
    // Refresh на създателя → висящата покана се възстановява от сървъра.
    await lh.page.reload({ waitUntil: 'domcontentloaded' })
    // Белот като образец: след презареждане чакалнята не се отваря сама — собствената маса е най-отгоре в „Чакащи“, „ВЛЕЗ“ я отваря.
    await lh.page.locator('[data-ludo-own-room-enter]').click()
    await lh.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 15_000 })
    await wait('ludo badge restored after refresh', async () => await inviteBadge(lh) === 1, 10_000)
    await li.page.locator('[data-table-invite-accept]').click()
    await li.page.locator(`[data-ludo-invited-room="${room.id}"]`).waitFor({ timeout: 15_000 })
    await wait('ludo badge cleared after accept', async () => await inviteBadge(lh) === 0, 5_000)
    // Refresh на поканения → отбелязана стая с активен „+“ (правото е от сървъра); мястото определя сървърът.
    await li.page.reload({ waitUntil: 'domcontentloaded' })
    await li.page.locator(`[data-ludo-invited-room="${room.id}"] [data-ludo-room-join="${room.id}"]`).waitFor({ timeout: 15_000 })
    assert.equal(await lj.page.locator(`[data-ludo-room-join="${room.id}"]`).count(), 0, 'still locked for the uninvited')
    await li.page.locator(`[data-ludo-invited-room="${room.id}"] [data-ludo-room-join="${room.id}"]`).click()
    await wait('game started', async () => (await received(lh, 'ludo_game_started')).length > 0, 15_000)
    await wait('picker closed after start', async () => await lh.page.locator('[data-table-invite-picker]').count() === 0, 5_000)
    assert.equal(lh.errors.length + li.errors.length + lj.errors.length, 0, [...lh.errors, ...li.errors, ...lj.errors].join('; '))
    await lh.context.close(); await li.context.close(); await lj.context.close()
  })

  await check('[B1] Белот: без общата чакалня; формата „Нова маса“ е непроменена', async () => {
    const z = { page: await entryOwner.context.newPage() }
    await z.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
    await z.page.waitForSelector('[data-lobby-private-rooms-card="1"]')
    await z.page.locator('[data-lobby-private-rooms-card="1"]').first().click()
    await z.page.locator('[data-private-rooms-create-open="1"]').first().click()
    const form = '[data-private-room-create-form="1"]'
    await z.page.locator(form).waitFor({ state: 'attached' })
    for (const name of ['stake', 'isLocked', 'manualStart', 'invitePartner', 'waitMinutes', 'humanTurnTimeoutMs']) {
      assert.equal(await z.page.locator(`${form} [name="${name}"]`).count(), 1, `Belot field ${name}`)
    }
    assert.equal(await z.page.locator('[data-table-waiting], [data-table-invite-host] *').count(), 0)
    await z.page.close()
  })
  await entryOwner.context.close()
} finally {
  await browser.close()
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

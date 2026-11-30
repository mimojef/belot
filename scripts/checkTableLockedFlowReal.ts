/**
 * checkTableLockedFlowReal.ts — Етап 5: целият процес на заключена маса през
 * ИСТИНСКАТА форма „Нова маса“ за „Свара“ и „Не се сърди човече“ (реален
 * Chromium, изолиран backend и база — svaraRealIntegrationHarness).
 *
 * Флагът TABLE_CREATE_LOCKED_OPTION_ENABLED е включен (Етап 5) — тестът го
 * проверява в кода и ползва обикновената компилация на клиента.
 *
 *  [SV] Свара: формата („Заключена маса“, 2 места, автоматичен старт; двойно
 *       изпращане → една маса) → чакалнята (заключена) → без общо известие,
 *       без удържане → непоканен без „+“ и отказ от сървъра → покана + отказ →
 *       без достъп → покана → refresh на поканения (поканата се възстановява) →
 *       приемане → място → създателят вижда участника → старт → игровият екран;
 *       при старта — точно по един вход от двамата (платен режим).
 *  [LU] Човече: формата („Заключена маса“, 2 места, ръчен старт) → чакалнята →
 *       без известие и удържане → покана → приемане → сядане → „Премахни“ →
 *       свободното място веднага → нова покана → приемане → сядане → двойно
 *       „Стартирай“ → една заявка → игровият екран; вход точно по веднъж;
 *       неотговорена покана изтича → без достъп.
 *
 * В изолираното копие (само тук): поканата важи 25 s (проверката на изтичането).
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkTableLockedFlowReal.ts [--skip-build]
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

console.log('\ncheckTableLockedFlowReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Етап 5: „Заключена маса“ е включена във формата.
assert((await readFile(join(root, 'src/app/tables/tableCreateForm.ts'), 'utf8')).includes('export const TABLE_CREATE_LOCKED_OPTION_ENABLED: boolean = true'), 'the locked option must be enabled')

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
const START_BALANCE = 1_000_000
async function peer(tag: string, viewport: { width: number; height: number }, path: string, readySelector: string): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run()) // само тестовата база
  const email = `table-locked-${tag}-${randomUUID()}@example.test`
  const name = `TL${tag}${randomUUID().slice(0, 4)}`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'TableLocked1!', displayName: name, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(body.session.profile.profileId, START_BALANCE))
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
  await wait(`${tag} live socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 10_000)
  return p
}
const balanceOf = (profileId: string) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b)
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const send = (p: Peer, message: Record<string, unknown>) => ev(p, `__sendLive(${JSON.stringify(message)})`)
const sent = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)})`)
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const occupancy = async (p: Peer) => (await p.page.locator('[data-table-waiting] [data-table-waiting-occupancy] .twr-chip-value').textContent())?.trim()
const noticesFor = async (p: Peer, notificationId: string) => (await received<{ notificationId: string }>(p, 'private_room_created_notice')).filter((m) => m.notificationId === notificationId).length
// match_id в журнала на Свара е обхватът на опита: `<matchId>:a<опит>` (svaraEconomyStore ledgerScope).
const svaraDebits = (matchId: string) => db((d) => d.prepare("SELECT profile_id AS p, amount AS a FROM svara_match_economy_ledger WHERE match_id LIKE ? AND entry_type = 'svara_entry_debit'").all(`${matchId}:%`) as Array<{ p: string; a: number }>)
const svaraLedger = (matchId: string) => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id LIKE ?').get(`${matchId}:%`) as { n: number }).n)
const ludoLedgerCount = () => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM ludo_match_economy_ledger').get() as { n: number }).n)
const noErrors = (...peers: Peer[]) => assert.equal(peers.reduce((n, p) => n + p.errors.length, 0), 0, peers.flatMap((p) => p.errors).join('; '))

async function befriend(a: Peer, b: Peer) {
  const request = await fetch(`${api}/api/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: a.cookie, origin }, body: JSON.stringify({ profileId: b.id }) })
  assert.equal(request.status, 200, await request.clone().text())
  const list = await (await fetch(`${api}/api/friends`, { headers: { cookie: b.cookie } })).json() as { friendships: { incomingPending: Array<{ friendshipId: string; profile: { profileId: string } }> } }
  const pending = list.friendships.incomingPending.find((item) => item.profile.profileId === a.id)!
  const accept = await fetch(`${api}/api/friends/${encodeURIComponent(pending.friendshipId)}/accept`, { method: 'POST', headers: { cookie: b.cookie, origin } })
  assert.equal(accept.status, 200, await accept.clone().text())
}

/** Формата „Нова маса“: „Заключена маса“, брой играчи, старт; двойно изпращане. */
async function submitLockedForm(p: Peer, formSelector: string, playerCountName: string, playerCount: number, manual: boolean) {
  const form = p.page.locator(formSelector)
  await form.waitFor({ timeout: 15_000 })
  const toggle = form.locator('input[data-table-create-locked]')
  assert.equal(await toggle.count(), 1, '„Заключена маса“ is in the real form')
  assert.equal(await toggle.isChecked(), false, 'unlocked by default')
  await form.locator('.mcf-row:has(input[data-table-create-locked])').click()
  assert.equal(await toggle.isChecked(), true)
  await form.locator(`select[name="${playerCountName}"]`).selectOption(String(playerCount))
  await form.locator(`.mcf-seg-option:has(input[value="${manual ? 'manual' : 'auto'}"])`).click()
  await form.locator('[data-table-create-submit]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
}

try {
  // ─── Свара ────────────────────────────────────────────────────────────────
  const h = await peer('sh', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const f = await peer('sf', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
  const k = await peer('sk', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const x = await peer('sx', DESKTOP, '/games/svara', '[data-svara-lobby="1"]') // не е приятел
  await befriend(h, f); await befriend(h, k)
  let svaraMatch = ''
  let svaraFee = 0

  await check('[SV1] Свара: реалната форма → „Заключена маса“ → една заключена маса (двойно изпращане), чакалнята, без известие и без удържане', async () => {
    await h.page.click('[data-svara-create-open]')
    await submitLockedForm(h, '[data-svara-create-form]', 'capacity', 2, false)
    await h.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 15_000 })
    const creates = await sent<{ locked?: boolean; capacity: number; startMode: string; entryFee: number }>(h, 'create_svara_table')
    assert.equal(creates.length, 1, 'one create request')
    assert.equal(creates[0]!.locked, true); assert.equal(creates[0]!.capacity, 2); assert.equal(creates[0]!.startMode, 'auto')
    const tables = await received<{ table: { matchId: string; locked?: boolean } }>(h, 'svara_table_updated')
    assert.equal(new Set(tables.map((t) => t.table.matchId)).size, 1, 'one table')
    svaraMatch = tables[0]!.table.matchId; svaraFee = creates[0]!.entryFee
    assert.equal(tables.at(-1)!.table.locked, true)
    assert.equal(await h.page.locator('[data-table-waiting-locked]').count(), 1, 'waiting room shows locked')
    await f.page.waitForTimeout(1_500)
    for (const p of [f, k, x]) assert.equal(await noticesFor(p, `svara:${svaraMatch}`), 0, 'no general notice for a locked table')
    assert.equal(balanceOf(h.id), START_BALANCE, 'no debit at create'); assert.equal(svaraLedger(svaraMatch), 0)
  })

  await check('[SV2] Свара: непоканен (приятел и не-приятел) — без активен „+“; директното сядане се отказва', async () => {
    for (const p of [k, x]) {
      await wait('locked seats visible', async () => await p.page.locator(`[data-svara-list-seats="${svaraMatch}"] [data-svara-seat-locked]`).count() >= 1, 10_000)
      assert.equal(await p.page.locator(`[data-svara-seat-join^="${svaraMatch}:"]`).count(), 0)
      await send(p, { type: 'join_svara_table', matchId: svaraMatch, seat: 1, requestId: randomUUID() })
      await wait('table_locked refusal', async () => (await received<{ code: string }>(p, 'svara_lobby_error')).some((m) => m.code === 'table_locked'), 5_000)
    }
    assert.equal(await h.page.locator(`[data-table-invite-friend="${x.id}"]`).count(), 0, 'non-friend is not in the picker')
  })

  await check('[SV3] Свара: отказана покана не дава достъп', async () => {
    await h.page.locator('[data-table-waiting-invite-open]').click()
    await h.page.locator(`[data-table-invite-picker="svara"] [data-table-invite-send="${k.id}"]`).click()
    await k.page.locator('[data-table-invite-decline]').waitFor({ timeout: 5_000 })
    await k.page.locator('[data-table-invite-decline]').click()
    await wait('decline reached the host', async () => ((await h.page.locator('[data-table-invite-toast]').textContent()) ?? '').includes('отказа'), 5_000)
    assert.equal(await k.page.locator(`[data-svara-seat-join^="${svaraMatch}:"]`).count(), 0)
    const before = (await received<{ code: string }>(k, 'svara_lobby_error')).length
    await send(k, { type: 'join_svara_table', matchId: svaraMatch, seat: 1, requestId: randomUUID() })
    await wait('still refused after decline', async () => (await received<{ code: string }>(k, 'svara_lobby_error')).length > before, 5_000)
  })

  await check('[SV4] Свара: покана → refresh на поканения (поканата се възстановява) → приемане → място → създателят вижда участника', async () => {
    await h.page.locator(`[data-table-invite-send="${f.id}"]`).click()
    await f.page.locator('[data-table-invite-incoming]').waitFor({ timeout: 5_000 })
    await f.page.reload({ waitUntil: 'domcontentloaded' })
    await f.page.locator('[data-table-invite-incoming]').waitFor({ timeout: 15_000 })
    await f.page.locator('[data-table-invite-accept]').click()
    await f.page.locator(`[data-svara-invited-table="${svaraMatch}"] [data-svara-seat-join="${svaraMatch}:1"]`).waitFor({ timeout: 15_000 })
    await f.page.locator(`[data-svara-invited-table="${svaraMatch}"] [data-svara-seat-join="${svaraMatch}:1"]`).click()
  })

  await check('[SV5] Свара: автоматичен старт при пълна маса → игровият екран и при двамата; по един вход от всеки, само при старта', async () => {
    await h.page.locator('[data-svara-table="1"]').waitFor({ timeout: 25_000 })
    await f.page.locator('[data-svara-table="1"]').waitFor({ timeout: 25_000 })
    await wait('entries debited at start', async () => balanceOf(h.id) === START_BALANCE - svaraFee && balanceOf(f.id) === START_BALANCE - svaraFee, 10_000)
    assert.equal(balanceOf(k.id), START_BALANCE); assert.equal(balanceOf(x.id), START_BALANCE)
    const debits = svaraDebits(svaraMatch)
    assert(debits.length === 2 && debits.every((row) => row.a === svaraFee) && new Set(debits.map((row) => row.p)).size === 2 && debits.some((row) => row.p === h.id) && debits.some((row) => row.p === f.id), `one entry debit per player at start: ${JSON.stringify(debits)}`)
    assert.equal((await sent(h, 'create_svara_table')).length, 1, 'still one create')
    noErrors(h, f, k, x)
  })
  for (const p of [h, f, k, x]) await p.context.close()

  // ─── Не се сърди човече ───────────────────────────────────────────────────
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = rooms.rooms.filter((r) => r.isEnabled && r.minLevel <= 1)[0]!.stakeAmount
  const lh = await peer('lh', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
  const li = await peer('li', MOBILE, '/games/ludo', '[data-ludo-lobby="1"]')
  const lj = await peer('lj', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
  await befriend(lh, li); await befriend(lh, lj)
  let roomId = ''
  const ledgerBefore = ludoLedgerCount()

  await check('[LU1] Човече: реалната форма → „Заключена маса“, ръчен старт → една заключена стая, чакалнята, без известие и без удържане', async () => {
    await lh.page.click('[data-ludo-create-open]')
    await submitLockedForm(lh, '[data-ludo-create-form]', 'playerCount', 2, true)
    await lh.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 15_000 })
    const creates = await sent<{ locked?: boolean; playerCount: number; manualStart: boolean; stake: number }>(lh, 'create_ludo_room')
    assert.equal(creates.length, 1, 'one create request')
    assert.equal(creates[0]!.locked, true); assert.equal(creates[0]!.playerCount, 2); assert.equal(creates[0]!.manualStart, true)
    const updates = await received<{ room: { id: string; locked?: boolean } }>(lh, 'ludo_room_updated')
    assert.equal(new Set(updates.map((u) => u.room.id)).size, 1, 'one room')
    roomId = updates[0]!.room.id
    assert.equal(updates.at(-1)!.room.locked, true)
    assert.equal(await lh.page.locator('[data-table-waiting-locked]').count(), 1)
    await li.page.waitForTimeout(1_500)
    for (const p of [li, lj]) assert.equal(await noticesFor(p, `ludo:${roomId}`), 0, 'no general notice')
    assert.equal(balanceOf(lh.id), START_BALANCE, 'no debit at create'); assert.equal(ludoLedgerCount(), ledgerBefore)
  })

  await check('[LU2] Човече: непоканен — неактивен бутон и отказ от сървъра; неотговорена покана изтича → без достъп', async () => {
    await lj.page.locator(`[data-ludo-room-locked="${roomId}"]`).waitFor({ timeout: 10_000 })
    assert.equal(await lj.page.locator(`[data-ludo-room-join="${roomId}"]`).count(), 0)
    await lh.page.locator('[data-table-waiting-invite-open]').click()
    await lh.page.locator(`[data-table-invite-picker="ludo"] [data-table-invite-send="${lj.id}"]`).click()
    await lj.page.locator('[data-table-invite-incoming]').waitFor({ timeout: 5_000 })
    await wait('invite expired for both', async () => await lj.page.locator('[data-table-invite-incoming]').count() === 0
      && await lh.page.locator('[data-table-waiting-invite-count]').count() === 0, INVITE_TTL_MS + 10_000)
    assert.equal(await lj.page.locator(`[data-ludo-room-join="${roomId}"]`).count(), 0, 'expiry gives no access')
    await send(lj, { type: 'join_ludo_room', ludoRoomId: roomId })
    await wait('ludo locked refusal', async () => (await received<{ code?: string }>(lj, 'error')).some((m) => m.code === 'ludo_room_locked'), 5_000)
  })

  await check('[LU3] Човече: покана → приемане → сядане → „Премахни“ → свободното място веднага; нова покана → приемане → сядане', async () => {
    await lh.page.locator(`[data-table-invite-send="${li.id}"]`).click()
    await li.page.locator('[data-table-invite-accept]').waitFor({ timeout: 5_000 })
    await li.page.locator('[data-table-invite-accept]').click()
    await li.page.locator(`[data-ludo-invited-room="${roomId}"] [data-ludo-room-join="${roomId}"]`).click({ timeout: 15_000 })
    await li.page.locator('[data-table-waiting][data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
    await wait('host sees the invitee', async () => await lh.page.locator(`[data-table-waiting-occupant="${li.id}"]`).count() === 1 && await occupancy(lh) === '2/2 заети', 5_000)
    await lh.page.locator(`[data-ludo-room-kick="${li.id}"]`).click()
    // Свободното място — веднага (без refresh), при създателя и при премахнатия.
    await wait('free seat right after kick', async () => await occupancy(lh) === '1/2 заети' && await lh.page.locator('[data-table-waiting-free]').count() === 1
      && await lh.page.locator(`[data-table-waiting-occupant="${li.id}"]`).count() === 0, 3_000)
    await li.page.locator('[data-table-waiting]').waitFor({ state: 'detached', timeout: 5_000 })
    await lh.page.locator('[data-table-waiting-invite-open]').click().catch(() => {})
    await lh.page.locator(`[data-table-invite-send="${li.id}"]`).click({ timeout: 5_000 })
    await li.page.locator('[data-table-invite-accept]').waitFor({ timeout: 5_000 })
    await li.page.locator('[data-table-invite-accept]').click()
    await li.page.locator(`[data-ludo-invited-room="${roomId}"] [data-ludo-room-join="${roomId}"]`).click({ timeout: 15_000 })
    await wait('host sees the invitee again', async () => await occupancy(lh) === '2/2 заети', 5_000)
  })

  await check('[LU4] Човече: двойно „Стартирай“ → една заявка → игровият екран и при двамата; вход точно по веднъж, само при старта', async () => {
    assert.equal(balanceOf(lh.id), START_BALANCE, 'still no debit before start'); assert.equal(balanceOf(li.id), START_BALANCE)
    await lh.page.locator('[data-table-invite-picker-close]').click().catch(() => {})
    await wait('start enabled', async () => !(await lh.page.locator('[data-table-waiting-start]').isDisabled()), 5_000)
    await lh.page.locator('[data-table-waiting-start]').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    await wait('game started for both', async () => (await received(lh, 'ludo_game_started')).length > 0 && (await received(li, 'ludo_game_started')).length > 0, 15_000)
    assert.equal((await sent(lh, 'start_ludo_room')).length, 1, 'one start request')
    for (const p of [lh, li]) await p.page.locator('[data-ludo-board="1"]').first().waitFor({ timeout: 15_000 })
    await wait('stake debited once at start', async () => balanceOf(lh.id) === START_BALANCE - stake && balanceOf(li.id) === START_BALANCE - stake, 10_000)
    assert.equal(balanceOf(lj.id), START_BALANCE)
    assert.equal((await received(lh, 'ludo_game_started')).length, 1, 'one game start')
    noErrors(lh, li, lj)
  })
  for (const p of [lh, li, lj]) await p.context.close()
} finally {
  await browser.close()
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

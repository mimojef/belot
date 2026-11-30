/**
 * checkTableCreateFormReal.ts — Етап 4: общата форма „Нова маса“ за „Свара“ и
 * „Не се сърди човече“ (реален Chromium, реален компилиран клиент, изолиран
 * backend и база — svaraRealIntegrationHarness).
 *
 *  [S1] Свара, desktop: полетата (2/3/4, вход, заключена, старт, 5/10/15/30 → 15, 15/20/30 → 15), тъмна тема,
 *       гласът не е поле; наградата = сървърната (prizeByCapacity) за 2/3/4
 *  [S2] Свара: създаване 3 играчи, заключена, ръчен старт, 10 мин, 30 s → записът; без удържане;
 *       двойно изпращане → една заявка; навигация → чакащата маса (заключена, ход 30 s, срок)
 *  [S3] Свара, mobile: светла тема; отказ при недостатъчен баланс (сървърен) → прозорецът „Зареди“, без маса
 *  [S4] Свара: пръстенът на хода — 30 000 ms при 30 s; стара заявка (без нови полета) → 15 000 ms, без срок за изчакване
 *  [L1] Човече, desktop: полетата (2/4, …); наградата = сървърната (/api/rooms → ludoPrizes) за 2/4
 *  [L2] Човече: отказ при недостатъчен баланс → съобщението е във формата, прозорецът остава, бутонът се отключва
 *  [L3] Човече, mobile: създаване 4 играчи, заключена, ръчен старт, 5 мин, 20 s; без удържане; една заявка; навигация
 *  [L4] Човече: лентата на избора на ход — 30 000 ms при 30 s (само в изолираното копие зарът е винаги 6)
 *  [B1] Белот: формата „Нова маса“ е непроменена (своите полета, без общата форма)
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkTableCreateFormReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'
import { computeLudoFormulaPrize } from '../server/src/db/ludoEconomyStore'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

console.log('\ncheckTableCreateFormReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Изходящите/входящите кадри на страницата (за броене на заявки и id-та).
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
  socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/ludo_|svara_table|svara_lobby/.test(f.type)) W.received.push(f); } catch {} });
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
// Само в изолираното копие: зарът в „Човече“ е винаги 6 (за да има избор на ход в [L4]).
const ludoRuntimeJs = join(isolated.serverDir, 'dist/game/ludoMatchRuntime.js')
const ludoRuntimeSource = await readFile(ludoRuntimeJs, 'utf8')
assert(ludoRuntimeSource.includes('Math.floor(Math.random() * 6) + 1'), 'die source not found in isolated copy')
await writeFile(ludoRuntimeJs, ludoRuntimeSource.replace('Math.floor(Math.random() * 6) + 1', '6'))

// Платеният режим на „Свара“ (както в production): истинско удържане при старт и отказ при баланс.
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1' } })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
type Peer = { id: string; cookie: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, viewport: { width: number; height: number }, path: string, readySelector: string): Promise<Peer> {
  const email = `table-create-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'TableCreate1!', displayName: `TC${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  setBalance(body.session.profile.profileId, 1_000_000)
  const context = await browser.newContext({ viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { id: body.session.profile.profileId, cookie, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(readySelector)
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  return p
}
function setBalance(profileId: string, balance: number) {
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(profileId, balance))
}
const balanceOf = (profileId: string) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number }).b)
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const sentOfType = (p: Peer, type: string) => ev<number>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)}).length`)
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const digits = (text: string | null) => Number((text ?? '').replace(/\D/g, ''))
const optionValues = (p: Peer, selector: string) => p.page.locator(selector).evaluateAll((options) => options.map((o) => Number((o as HTMLOptionElement).value)))
const selectedValue = (p: Peer, selector: string) => p.page.locator(selector).inputValue()
const svaraStored = (matchId: string) => db((d) => JSON.parse((d.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { j: string }).j))
const svaraLedgerCount = (matchId: string) => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id = ?').get(matchId) as { n: number }).n)
const ludoLedgerCount = () => db((d) => (d.prepare('SELECT COUNT(*) AS n FROM ludo_match_economy_ledger').get() as { n: number }).n)

async function svaraCreationOptions(p: Peer) {
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/games/svara/access`, { headers: { cookie: p.cookie } })
  const body = await response.json() as { creationOptions: { entries: Array<{ entryFee: number; prizeByCapacity: Record<string, number | null> }> } }
  return body.creationOptions.entries
}
async function openSvaraCreate(p: Peer) {
  await p.page.locator('[data-svara-create-open]').first().click()
  await p.page.locator('[data-svara-create-form]').waitFor({ state: 'attached' })
}

try {
  // ─── Свара ────────────────────────────────────────────────────────────────
  const a = await peer('sa', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
  const entries = await svaraCreationOptions(a)
  let createdMatchId = ''

  await check('[S1] Свара desktop: полетата, стойностите по подразбиране и тъмната тема; гласът не е поле във формата', async () => {
    await openSvaraCreate(a)
    const form = '[data-svara-create-form]'
    assert.deepEqual(await optionValues(a, `${form} [name="capacity"] option`), [2, 3, 4])
    assert.deepEqual(await optionValues(a, `${form} [name="waitMinutes"] option`), [5, 10, 15, 30])
    assert.equal(await selectedValue(a, `${form} [name="waitMinutes"]`), '15')
    assert.deepEqual(await optionValues(a, `${form} [name="turnSeconds"] option`), [15, 20, 30])
    assert.equal(await selectedValue(a, `${form} [name="turnSeconds"]`), '15')
    assert.equal(await a.page.locator(`${form} input[name="startMode"][value="manual"][data-table-create-manual-start]`).isChecked(), false, 'manual start off = auto')
    // Етап 5: „Заключена маса“ се вижда; по подразбиране — изключена.
    assert.equal(await a.page.locator(`${form} input[name="locked"][data-table-create-locked]`).count(), 1, 'locked option visible (Stage 5)')
    assert.equal(await a.page.locator(`${form} input[name="locked"]`).isChecked(), false, 'unlocked by default')
    assert.equal(await a.page.locator(`${form} [name="voiceEnabled"]`).count(), 0, 'voice must not be a form field in Stage 4')
    assert.equal(await a.page.locator('[data-svara-create-panel][data-create-theme="dark"]').count(), 1)
    assert.equal(await a.page.locator(`${form} [data-invite-partner], ${form} [name="invitePartner"]`).count(), 0, 'no partner invite in Svara')
  })

  await check('[S1] Свара: наградата във формата = сървърната (prizeByCapacity) за 2/3/4 играчи', async () => {
    const form = '[data-svara-create-form]'
    const fee = Number(await selectedValue(a, `${form} [name="entryFee"]`))
    const entry = entries.find((e) => e.entryFee === fee)!
    for (const capacity of [2, 3, 4]) {
      await a.page.locator(`${form} [name="capacity"]`).selectOption(String(capacity))
      const shown = digits(await a.page.locator(`${form} [data-entry-picker-field-prize]`).textContent())
      assert.equal(shown, entry.prizeByCapacity[String(capacity)], `capacity ${capacity}`)
    }
  })

  await check('[S2] Свара: създаване (3 играчи, отключена, ръчен старт, 10 мин, 30 s) → записът; без удържане; една заявка при двойно изпращане', async () => {
    const form = '[data-svara-create-form]'
    const fee = entries[1]?.entryFee ?? entries[0]!.entryFee
    const before = balanceOf(a.id)
    await a.page.locator(`${form} [name="capacity"]`).selectOption('3')
    await a.page.locator(`${form} [name="entryFee"]`).selectOption(String(fee))
    await a.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await a.page.locator(`${form} [name="waitMinutes"]`).selectOption('10')
    await a.page.locator(`${form} [name="turnSeconds"]`).selectOption('30')
    const createdAt = Date.now()
    await a.page.locator(form).evaluate((f: HTMLFormElement) => { f.requestSubmit(); f.requestSubmit() })
    await wait('table created', async () => (await received<{ table: { matchId: string } }>(a, 'svara_table_updated')).length > 0, 10_000)
    assert.equal(await sentOfType(a, 'create_svara_table'), 1, 'double submit must send one request')
    const sent = await ev<Record<string, unknown>>(a, `__w.sent.find((m) => m.type === 'create_svara_table')`)
    assert.equal(sent.waitMinutes, 10); assert.equal(sent.turnSeconds, 30); assert.notEqual(sent.locked, true, 'by default the form creates an unlocked table'); assert.equal(sent.startMode, 'manual'); assert.equal(sent.capacity, 3)
    createdMatchId = (await received<{ table: { matchId: string } }>(a, 'svara_table_updated'))[0]!.table.matchId
    const stored = svaraStored(createdMatchId)
    assert.equal(stored.state.config.capacity, 3); assert.equal(stored.state.config.entryFee, fee); assert.equal(stored.state.config.startMode, 'manual')
    assert.equal(stored.state.config.turnSeconds, 30)
    assert.notEqual(stored.access?.locked, true, 'stored table must be unlocked')
    assert.equal(stored.waitingDeadline?.minutes, 10)
    assert(Math.abs(stored.waitingDeadline.expiresAt - (createdAt + 10 * 60_000)) < 15_000, 'wait deadline ~ creation + 10 min')
    assert.equal(svaraLedgerCount(createdMatchId), 0, 'no ledger entry at creation')
    assert.equal(balanceOf(a.id), before, 'no debit at creation')
  })

  await check('[S2] Свара: навигация → чакащата маса (формата е затворена; отключена, ход 30 s, срок за изчакване от сървъра)', async () => {
    await wait('create dialog closed', async () => await a.page.locator('[data-svara-create-form]').count() === 0, 5_000)
    // Етап 5: общата чакалня — времето за ход и срокът са в своите полета.
    assert.equal(await a.page.locator('[data-table-waiting-locked]').count(), 0)
    assert.equal((await a.page.locator('[data-table-waiting-turn] .twr-chip-value').textContent())?.trim(), '30 секунди')
    assert.match((await a.page.locator('[data-table-waiting-countdown]').textContent()) ?? '', /^Остават (10|09):\d\d$/)
    assert.equal(a.errors.length, 0, a.errors.join('; '))
  })

  let s3Peer: Peer | null = null // без маса след отказа — преизползва се в [S5] (лимит на регистрациите)
  await check('[S3] Свара mobile: светлата форма; сървърен отказ (недостатъчен баланс) → прозорецът „Зареди“, без маса', async () => {
    const b = await peer('sb', MOBILE, '/games/svara', '[data-svara-lobby="1"]')
    s3Peer = b
    await openSvaraCreate(b)
    assert.equal(await b.page.locator('[data-svara-create-panel][data-create-theme="dark"]').count(), 0, 'mobile form must be light')
    setBalance(b.id, 0) // клиентът още помни стария баланс — отказва сървърът
    await b.page.locator('[data-svara-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await b.page.locator('[data-svara-insufficient-balance-card]').waitFor({ timeout: 10_000 }).catch(async (error) => {
      const errors = await received(b, 'svara_lobby_error')
      const formError = await b.page.locator('[data-table-create-error]').textContent().catch(() => null)
      throw new Error(`${(error as Error).message.split('\n')[0]} | lobby errors: ${JSON.stringify(errors)} | form error: ${formError} | sent: ${await sentOfType(b, 'create_svara_table')}`)
    })
    assert.equal(await b.page.locator('[data-svara-create-form]').count(), 0, 'create dialog closes for the top-up notice')
    assert.equal((await received(b, 'svara_table_updated')).length, 0, 'no table')
  })

  await check('[S4] Свара: пръстенът на хода е 30 000 ms при избрани 30 s', async () => {
    const c = await peer('sc', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    const d = await peer('sd', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    await openSvaraCreate(c)
    await c.page.locator('[data-svara-create-form] [name="turnSeconds"]').selectOption('30')
    await c.page.locator('[data-svara-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await wait('table created', async () => (await received(c, 'svara_table_updated')).length > 0, 10_000)
    const matchId = (await received<{ table: { matchId: string } }>(c, 'svara_table_updated'))[0]!.table.matchId
    await ev(d, `__sendLive(${JSON.stringify({ type: 'join_svara_table', matchId, requestId: randomUUID() })})`)
    await wait('turn ring with 30 s', async () => (await ev<string>(c, 'document.body.innerHTML')).includes('belot-active-room-cutting-countdown 30000ms'), 20_000)
    assert(!(await ev<string>(c, 'document.body.innerHTML')).includes('belot-active-room-cutting-countdown 15000ms'))
    await c.context.close(); await d.context.close()
  })

  await check('[S4] Свара: стара заявка (без новите полета) → 15 s и без срок за изчакване (съвместимост)', async () => {
    const e = await peer('se', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    const f = await peer('sf', DESKTOP, '/games/svara', '[data-svara-lobby="1"]')
    await ev(e, `__sendLive(${JSON.stringify({ type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: entries[0]!.entryFee, entryPercent: 1, startMode: 'auto' })})`)
    await wait('legacy table created', async () => (await received(e, 'svara_table_updated')).length > 0, 10_000)
    const table = (await received<{ table: { matchId: string; waitExpiresAt?: number; turnSeconds?: number } }>(e, 'svara_table_updated'))[0]!.table
    assert.equal(table.waitExpiresAt, undefined); assert.equal(table.turnSeconds, 15)
    // Етап 5: стара маса без срок — „Без срок“ в общата чакалня, ход 15 s.
    assert.equal(await e.page.locator('[data-table-waiting-no-deadline]').count(), 1)
    assert.equal(await e.page.locator('[data-table-waiting-countdown]').count(), 0)
    assert.equal((await e.page.locator('[data-table-waiting-turn] .twr-chip-value').textContent())?.trim(), '15 секунди')
    await ev(f, `__sendLive(${JSON.stringify({ type: 'join_svara_table', matchId: table.matchId, requestId: randomUUID() })})`)
    await wait('turn ring with 15 s', async () => (await ev<string>(e, 'document.body.innerHTML')).includes('belot-active-room-cutting-countdown 15000ms'), 20_000)
    await e.context.close(); await f.context.close()
  })

  await check('[S5] Свара: заключена маса през съществуващия протокол (locked: true) все още работи (Етап 3А)', async () => {
    const k = s3Peer!
    setBalance(k.id, 1_000_000)
    await ev(k, `__sendLive(${JSON.stringify({ type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: entries[0]!.entryFee, entryPercent: 1, startMode: 'auto', locked: true, waitMinutes: 15, turnSeconds: 15 })})`)
    await wait('locked table created', async () => (await received(k, 'svara_table_updated')).length > 0, 10_000)
    const table = (await received<{ table: { matchId: string; locked?: boolean } }>(k, 'svara_table_updated'))[0]!.table
    assert.equal(table.locked, true)
    assert.equal(svaraStored(table.matchId).access?.locked, true)
    await k.context.close()
  })

  // ─── Не се сърди човече ───────────────────────────────────────────────────
  const rooms = await (await fetch(`http://127.0.0.1:${backend.port}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean; siteCommissionBps: number | null }>; ludoPrizes: Array<{ stakeAmount: number; byPlayerCount: Record<string, number | null> }> }
  const level1Stakes = rooms.rooms.filter((r) => r.isEnabled && r.minLevel <= 1).map((r) => r.stakeAmount)
  assert(level1Stakes.length > 0, 'a level-1 stake is needed')

  await check('[L1] /api/rooms → ludoPrizes = сървърната формула (същата като при изплащането)', async () => {
    for (const room of rooms.rooms.filter((r) => r.isEnabled)) {
      const prizes = rooms.ludoPrizes.find((p) => p.stakeAmount === room.stakeAmount)!
      assert.equal(prizes.byPlayerCount['2'], computeLudoFormulaPrize(room.stakeAmount, 2, room.siteCommissionBps))
      assert.equal(prizes.byPlayerCount['4'], computeLudoFormulaPrize(room.stakeAmount, 4, room.siteCommissionBps))
    }
  })

  const g = await peer('lg', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
  await check('[L1] Човече desktop: полетата и стойностите по подразбиране; наградата = сървърната за 2/4', async () => {
    await g.page.locator('[data-ludo-create-open]').first().click()
    const form = '[data-ludo-create-form]'
    await g.page.locator(form).waitFor({ state: 'attached' })
    assert.deepEqual(await optionValues(g, `${form} [name="playerCount"] option`), [2, 4])
    assert.equal(await selectedValue(g, `${form} [name="waitMinutes"]`), '15')
    assert.equal(await selectedValue(g, `${form} [name="turnSeconds"]`), '15')
    assert.equal(await g.page.locator(`${form} [name="voiceEnabled"]`).count(), 0)
    assert.equal(await g.page.locator('[data-ludo-create-card][data-create-theme="dark"]').count(), 1)
    await g.page.locator(`${form} [name="stake"]`).selectOption(String(level1Stakes[0]))
    const prizes = rooms.ludoPrizes.find((p) => p.stakeAmount === level1Stakes[0])!
    for (const count of [2, 4]) {
      await g.page.locator(`${form} [name="playerCount"]`).selectOption(String(count))
      assert.equal(digits(await g.page.locator(`${form} [data-entry-picker-field-prize]`).textContent()), prizes.byPlayerCount[String(count)], `players ${count}`)
    }
  })

  await check('[L2] Човече: сървърен отказ (недостатъчен баланс) → съобщението е във формата; прозорецът остава; бутонът се отключва', async () => {
    setBalance(g.id, 0)
    await g.page.locator('[data-ludo-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await g.page.locator('[data-table-create-error]').waitFor({ timeout: 10_000 })
    const text = await g.page.locator('[data-table-create-error]').textContent()
    assert(text && text.length > 5, `error: ${text}`)
    assert.equal(await g.page.locator('[data-ludo-create-form] [data-table-create-submit]').isDisabled(), false)
    assert.equal((await received(g, 'ludo_room_updated')).length, 0, 'no room')
    setBalance(g.id, 1_000_000)
    await g.context.close()
  })

  await check('[L3] Човече mobile: създаване (4 играчи, отключена, ръчен старт, 5 мин, 20 s) → стаята; без удържане; една заявка; навигация', async () => {
    const h = await peer('lh', MOBILE, '/games/ludo', '[data-ludo-lobby="1"]')
    await h.page.locator('[data-ludo-create-open]').first().click()
    const form = '[data-ludo-create-form]'
    await h.page.locator(form).waitFor({ state: 'attached' })
    assert.equal(await h.page.locator('[data-ludo-create-card][data-create-theme="dark"]').count(), 0, 'mobile form must be light')
    await h.page.locator(`${form} [name="playerCount"]`).selectOption('4')
    await h.page.locator(`${form} [name="stake"]`).selectOption(String(level1Stakes[0]))
    // Етап 5: „Заключена маса“ се вижда; по подразбиране — изключена.
    assert.equal(await h.page.locator(`${form} input[name="locked"][data-table-create-locked]`).count(), 1, 'locked option visible (Stage 5)')
    assert.equal(await h.page.locator(`${form} input[name="locked"]`).isChecked(), false, 'unlocked by default')
    await h.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await h.page.locator(`${form} [name="waitMinutes"]`).selectOption('5')
    await h.page.locator(`${form} [name="turnSeconds"]`).selectOption('20')
    const ledgerBefore = ludoLedgerCount(), balanceBefore = balanceOf(h.id)
    await h.page.locator(form).evaluate((f: HTMLFormElement) => { f.requestSubmit(); f.requestSubmit() })
    await wait('room created', async () => (await received(h, 'ludo_room_updated')).length > 0, 10_000)
    assert.equal(await sentOfType(h, 'create_ludo_room'), 1, 'double submit must send one request')
    assert.notEqual((await ev<Record<string, unknown>>(h, `__w.sent.find((m) => m.type === 'create_ludo_room')`)).locked, true, 'by default the form creates an unlocked room')
    const room = (await received<{ room: { playerCount: number; manualStart: boolean; locked?: true; turnSeconds: number; waitMinutes?: number; expiresAt?: number } }>(h, 'ludo_room_updated'))[0]!.room
    assert.equal(room.playerCount, 4); assert.equal(room.manualStart, true); assert.equal(room.locked, undefined, 'form must create an unlocked room'); assert.equal(room.turnSeconds, 20); assert.equal(room.waitMinutes, 5)
    assert(typeof room.expiresAt === 'number')
    assert.equal(ludoLedgerCount(), ledgerBefore, 'no debit at creation'); assert.equal(balanceOf(h.id), balanceBefore)
    await wait('create form closed', async () => await h.page.locator(form).count() === 0, 5_000)
    // Етап 5: общата чакалня — времето за ход и срокът са в своите полета.
    assert.match((await h.page.locator('[data-table-waiting-countdown]').textContent()) ?? '', /^Остават 0[45]:\d\d$/)
    assert.equal((await h.page.locator('[data-table-waiting-turn] .twr-chip-value').textContent())?.trim(), '20 секунди')
    assert.equal(h.errors.length, 0, h.errors.join('; '))
    await h.context.close()
  })

  await check('[L4] Човече: лентата на избора на ход е 30 000 ms при избрани 30 s', async () => {
    const p = await peer('lp', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    const q = await peer('lq', DESKTOP, '/games/ludo', '[data-ludo-lobby="1"]')
    await p.page.locator('[data-ludo-create-open]').first().click()
    await p.page.locator('[data-ludo-create-form] [name="stake"]').selectOption(String(level1Stakes[0]))
    await p.page.locator('[data-ludo-create-form] [name="turnSeconds"]').selectOption('30')
    await p.page.locator('[data-ludo-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await wait('room created', async () => (await received(p, 'ludo_room_updated')).length > 0, 10_000)
    const roomId = (await received<{ room: { id: string } }>(p, 'ludo_room_updated'))[0]!.room.id
    await ev(q, `__sendLive(${JSON.stringify({ type: 'join_ludo_room', ludoRoomId: roomId })})`)
    await wait('game started', async () => (await received(p, 'ludo_game_started')).length > 0, 15_000)
    const started = (await received<{ snapshot: { matchId: string; revision: number; turnSeconds?: number; players: Array<{ profileId: string; color: string }>; state: { activeColor: string } } }>(p, 'ludo_game_started'))[0]!.snapshot
    assert.equal(started.turnSeconds, 30)
    const roller = started.players.find((pl) => pl.color === started.state.activeColor)!.profileId === p.id ? p : q
    await ev(roller, `__sendLive(${JSON.stringify({ type: 'ludo_roll_request', matchId: started.matchId, expectedRevision: started.revision })})`)
    await wait('move countdown 30 s', async () => (await ev<string>(roller, 'document.body.innerHTML')).includes('ludo-seat-countdown-drain 30000ms'), 15_000)
    await p.context.close(); await q.context.close()
  })

  await check('[B1] Белот: формата „Нова маса“ е непроменена (своите полета, без общата форма)', async () => {
    // Регистрациите в теста са ограничени — същият профил на нова страница.
    const z = { context: a.context, page: await a.context.newPage() } as Pick<Peer, 'context' | 'page'>
    await z.page.goto(`${origin}/lobby`, { waitUntil: 'domcontentloaded' })
    await z.page.waitForSelector('[data-lobby-private-rooms-card="1"]')
    await z.page.locator('[data-lobby-private-rooms-card="1"]').first().click()
    await z.page.locator('[data-private-rooms-create-open="1"]').first().click()
    const form = '[data-private-room-create-form="1"]'
    await z.page.locator(form).waitFor({ state: 'attached' })
    for (const name of ['stake', 'isLocked', 'manualStart', 'invitePartner', 'waitMinutes', 'humanTurnTimeoutMs']) {
      assert.equal(await z.page.locator(`${form} [name="${name}"]`).count(), 1, `Belot field ${name}`)
    }
    assert.equal(await z.page.locator(`${form}[data-table-create-form], ${form} [name="turnSeconds"], ${form} [name="locked"]`).count(), 0)
    await z.page.close()
  })

  await a.context.close()
} finally {
  await browser.close()
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

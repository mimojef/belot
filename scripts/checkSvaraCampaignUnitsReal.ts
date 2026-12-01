/**
 * checkSvaraCampaignUnitsReal.ts — пълна интеграция: реален компилиран сървър
 * (dist/index.js + game worker) + реален клиентски build + Chromium + SQLite:
 * админ панел → платен мач в „Свара“, изигран през UI → финансово уреждане →
 * кампанийни единици → WebSocket → прозорецът за край на мача.
 *
 *  [R1] кампания през реалния админ панел (настройките по подразбиране)
 *  [R2] 2 играчи: победителят вижда „+1 тиква“, загубилият — нищо
 *  [R3] 3 играчи, правило без „Само при победа“: ВСИЧКИ виждат „+2 тикви“ (и след reload)
 *  [R4] само случайни маси: мачът и изплащането — непроменени; без единици
 *  [R5] грешка при незабавното начисляване: изплащането е непроменено; повторната
 *       обработка довършва (без рестарт → прозорецът; след рестарт → WebSocket)
 *  [R6] архив: units_from_svara
 *  [R7] изключен feature flag: мачът и изплащането — непроменени; без кампанийни записи
 *
 *   --skip-build   без tsc/vite build
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'
import { buildSvaraDeckForHands } from '../server/src/games/svara/engine/svaraMatch'
import { createCampaignCreditStore } from '../server/src/campaigns/campaignCreditStore'
import { reconcileMissingSvaraCampaignCredits } from '../server/src/campaigns/campaignGameHooks'
import { svaraCardCode } from '../server/src/games/svara/engine/svaraCards'

const root = process.cwd(), host = 'svara-integration.localhost'
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
type Frame = Record<string, any>
type Peer = { name: string; id: string; cookie: string; context: BrowserContext; page: Page; frames: Frame[]; faults: string[] }
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}
console.log('Svara campaign units — real backend/WS/SQLite/Chromium')
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const isolated = await createIsolatedSvaraRoot(root)
let backend: Awaited<ReturnType<typeof startIsolatedSvaraBackend>> | undefined
let gateway: Awaited<ReturnType<typeof startSvaraGateway>> | undefined
let origin = '', passed = 0
const peers: Peer[] = []
const ok = (name: string) => { passed++; console.log(`  ✓ ${name}`) }
const db = <T>(fn: (value: DatabaseSync) => T): T => { const value = new DatabaseSync(isolated.dbFile, { timeout: 10_000 }); try { return fn(value) } finally { value.close() } }
const start = async (campaigns: boolean) => {
  backend = await startIsolatedSvaraBackend(isolated, { deckControl: true, extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1', ...(campaigns ? { CAMPAIGNS_FEATURE_ENABLED: '1' } : {}) } })
}
const restart = async (campaigns: boolean) => { const old = backend!; backend = undefined; await old.stop(); await start(campaigns) }
const balance = (p: Peer) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(p.id) as { b: number }).b)
const ledger = (matchId: string) => db((d) => d.prepare(`SELECT profile_id, units_amount, event_at, campaign_id FROM campaign_unit_ledger WHERE source_type = 'svara_win' AND source_id = ? ORDER BY profile_id`).all(matchId) as Array<{ profile_id: string; units_amount: number; event_at: string; campaign_id: string }>)
const finance = (matchId: string) => db((d) => d.prepare('SELECT status, winner_profile_id FROM svara_match_finance WHERE match_id = ?').get(matchId) as { status: string; winner_profile_id: string | null })

async function addPeer(name: string, role: string | null = null): Promise<Peer> {
  const email = `svara-camp-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend!.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraCamp1!', displayName: `SC${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!, id = body.session.profile.profileId
  if (role) db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 100000').run(id))
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const separator = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(`globalThis.__name = (target) => target; globalThis.__svaraSockets = []; const Native = WebSocket;
    globalThis.WebSocket = new Proxy(Native, { construct(target, args) { const socket = new target(...args); globalThis.__svaraSockets.push(socket); return socket } });`)
  const page = await context.newPage(), peer: Peer = { name, id, cookie, context, page, frames: [], faults: [] }
  page.on('pageerror', (e) => peer.faults.push(e.message))
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => { try { peer.frames.push(JSON.parse(String(payload))) } catch { /* binary */ } }))
  peers.push(peer)
  return peer
}
async function open(p: Peer, url: string) {
  const offset = p.frames.length
  await p.page.goto(`${origin}${url}`, { waitUntil: 'domcontentloaded' })
  await wait(`${p.name} connected`, () => p.frames.slice(offset).some((f) => f.type === 'connected'), 20_000)
  await p.page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
}
async function request(p: Peer, message: Frame): Promise<Frame> {
  const requestId = randomUUID(), offset = p.frames.length
  await p.page.evaluate((frame) => { const s = (globalThis as any).__svaraSockets.filter((x: WebSocket) => x.readyState === WebSocket.OPEN); s[s.length - 1].send(JSON.stringify(frame)) }, { ...message, requestId })
  await wait(`${p.name} ${message.type}`, () => p.frames.slice(offset).some((f) => f.requestId === requestId || f.type === 'svara_lobby_error'), 8_000)
  const reply = p.frames.slice(offset).find((f) => f.requestId === requestId || f.type === 'svara_lobby_error')!
  assert.notEqual(reply.type, 'svara_lobby_error', `${p.name} ${message.type}: ${reply.code} ${reply.message}`)
  return reply
}
async function admin(p: Peer, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${backend!.port}/api/admin/campaigns${path}`, { method, headers: { cookie: p.cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const json = await response.json() as any
  assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(json).slice(0, 300)}`)
  return json
}
const revision = (matchId: string) => db((d) => (d.prepare('SELECT revision AS r, match_status AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { r: number; s: string }))
const HANDS = ['AS KS QS', 'AH 8D 9C', 'AD 8H 9S']

/** Реален мач през UI: всички all-in в първото раздаване; печели players[0]. */
async function play(players: Peer[]): Promise<string> {
  for (const p of players) await open(p, '/games/svara')
  const ids = players.map((p) => p.id), order = [...ids.slice(1), ids[0]!]
  await backend!.queueDecks([buildSvaraDeckForHands(order, Object.fromEntries(ids.map((id, i) => [id, HANDS[i]!]))).map(svaraCardCode)])
  const matchId = (await request(players[0]!, { type: 'create_svara_table', capacity: players.length, entryFee: 5000, entryPercent: 1, startMode: 'manual' })).table.matchId as string
  for (const p of players.slice(1)) await request(p, { type: 'join_svara_table', matchId })
  await request(players[0]!, { type: 'start_svara_table', matchId })
  const latest = (p: Peer) => p.frames.findLast((f) => f.type === 'svara_match_snapshot' && f.matchId === matchId)
  const deadline = Date.now() + 90_000
  while (revision(matchId).s !== 'finished') {
    assert(Date.now() < deadline, 'мачът не приключи')
    const actorId = latest(players[0]!)?.seats?.find((s: any) => s.isToAct)?.playerId
    const actor = players.find((p) => p.id === actorId)
    if (actor) {
      const before = revision(matchId).r
      const kind = latest(actor)?.you?.looked ? 'all-in' : 'look'
      const clicked = await actor.page.evaluate((k) => { const b = document.querySelector<HTMLButtonElement>(`[data-svara-action-button="${k}"]`); if (!b || b.disabled || !b.getClientRects().length) return false; b.click(); return true }, kind)
      if (clicked) await wait('сървърът прие действието', () => revision(matchId).r > before, 6_000)
    }
    await pause(150)
  }
  for (const p of players) await p.page.waitForSelector('[data-svara-match-end]', { timeout: 30_000 })
  return matchId
}
const line = async (p: Peer): Promise<string | null> => (await p.page.locator('[data-svara-campaign-unit-line]').count()) ? (await p.page.locator('[data-svara-campaign-unit-line]').innerText()).trim() : null
const waitLine = (p: Peer, expected: string) => wait(`${p.name} вижда ${expected}`, async () => await line(p) === expected, 12_000)
const answered = (p: Peer, matchId: string) => p.frames.filter((f) => f.type === 'campaign_match_credit_result' && f.roomId === matchId)
function paidNormally(matchId: string, players: Peer[], before: number[], prize: number) {
  assert.deepEqual({ ...finance(matchId) }, { status: 'paid', winner_profile_id: players[0]!.id }, 'уредено')
  assert.deepEqual(players.map((p, i) => balance(p) - before[i]!), players.map((_, i) => i === 0 ? prize - 5000 : -5000), 'входове и награда')
}
async function leave(players: Peer[]) { for (const p of players) { await p.page.$eval('[data-svara-result-exit]', (el) => (el as HTMLElement).click()); await p.page.waitForSelector('[data-svara-match-end]', { state: 'detached', timeout: 10_000 }) } }
const campaignBody = (extra: Frame) => ({ name: 'Реална', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 86_400_000).toISOString(), unitNameSingular: 'тиква', unitNamePlural: 'тикви', giftSenderProfileId: null,
  earnRules: [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 1000, rewards: [{ rewardType: 'yellow_coins', amount: 1 }] }], ...extra })

try {
  await start(true)
  gateway = await startSvaraGateway(join(root, 'dist'), () => backend?.port ?? null)
  origin = `http://${host}:${gateway.port}`
  db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
  // Обикновени играчи (без роля): „Свара — Достъпна за всички“.
  db((d) => d.prepare("INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_public_access_enabled', '1') ON CONFLICT(setting_key) DO UPDATE SET setting_value = '1'").run())
  await restart(true)
  const boss = await addPeer('админ', 'admin')
  const [a, b, c] = [await addPeer('А'), await addPeer('Б'), await addPeer('В')] as [Peer, Peer, Peer]

  // [R1] реалният админ панел
  await open(boss, '/admin/campaigns')
  await boss.page.$eval('[data-admin-campaign-create="1"]', (el) => (el as HTMLElement).click())
  const set = (selector: string, value: string) => boss.page.$eval(selector, (el, v) => { (el as HTMLInputElement).value = v; el.dispatchEvent(new Event('change', { bubbles: true })) }, value)
  await set('[data-admin-campaign-name="1"]', 'Реална по подразбиране')
  await set('[data-admin-campaign-unit-singular="1"]', 'тиква')
  await set('[data-admin-campaign-unit-plural="1"]', 'тикви')
  await boss.page.$eval('[data-admin-campaign-add-tier="1"]', (el) => (el as HTMLElement).click())
  await set('[data-admin-campaign-tier-threshold="1"]', '1000')
  await boss.page.$eval('[data-admin-campaign-form="1"] button[type="submit"]', (el) => (el as HTMLElement).click())
  await wait('кампанията е записана', () => db((d) => (d.prepare('SELECT COUNT(*) AS c FROM campaigns').get() as { c: number }).c) === 1, 8_000)
  const first = db((d) => d.prepare('SELECT * FROM campaigns').get() as Frame)
  assert.deepEqual([first.default_rule_enabled, first.default_rule_belot, first.default_rule_ludo, first.default_rule_svara, first.default_rule_units_per_win, first.default_rule_credit_mode, first.include_private_tables, first.include_random_tables],
    [1, 1, 1, 1, 1, 'winner_only', 1, 0])
  const firstId = first.campaign_id as string
  // Началото от формата е след 1 час → през API се премества в миналото, после активиране.
  const row = (await admin(boss, 'GET', '')).campaigns.find((x: any) => x.campaignId === firstId)
  await admin(boss, 'PUT', `/${firstId}`, { ...row, startsAt: new Date(Date.now() - 60_000).toISOString() })
  await admin(boss, 'POST', `/${firstId}/activate`, {})
  ok('[R1] кампания през реалния админ панел: трите игри, 1 единица, само при победа, частни — да, случайни — не')

  // [R2]
  {
    const before = [a, b].map(balance), m = await play([a, b])
    await waitLine(a, '+1 тиква')
    await wait('отговор за загубилия', () => answered(b, m).length > 0, 8_000)
    assert.equal(await line(b), null)
    paidNormally(m, [a, b], before, 8000)
    const rows = ledger(m), finishedAt = db((d) => (d.prepare('SELECT finished_at AS f FROM svara_match_snapshots WHERE match_id = ?').get(m) as { f: string }).f)
    assert.deepEqual(rows.map((r) => [r.profile_id, r.units_amount, r.event_at, r.campaign_id]), [[a.id, 1, new Date(`${finishedAt.replace(' ', 'T')}Z`).toISOString(), firstId]])
    assert.equal(answered(a, m)[0]!.credit.unitsAmount, 1, 'първият отговор вече носи единиците (начислени преди доставката на финала)')
    assert(answered(b, m).every((f) => f.credit === null), 'загубилият не получава чужди единици')
    ok('[R2] 2 играчи: изплащане → начисляване → WS → „+1 тиква“ само за победителя')
    await leave([a, b])
  }

  // [R3]
  await admin(boss, 'POST', `/${firstId}/stop`, {})
  const second = (await admin(boss, 'POST', '', campaignBody({ startsAt: new Date().toISOString(), earnRules: [{ gameKind: 'svara', stakeAmount: 5000, unitsPerWin: 2, creditMode: 'all_participants' }] }))).campaign.campaignId as string
  await admin(boss, 'POST', `/${second}/activate`, {})
  {
    const before = [a, b, c].map(balance), m = await play([a, b, c])
    for (const p of [a, b, c]) await waitLine(p, '+2 тикви')
    assert.deepEqual(await Promise.all([a, b, c].map((p) => p.page.locator('[data-svara-match-end]').getAttribute('data-svara-match-end'))), ['winner', 'loss', 'loss'])
    paidNormally(m, [a, b, c], before, 12_000)
    assert.deepEqual(ledger(m).map((r) => [r.units_amount, r.campaign_id]), [[2, second], [2, second], [2, second]])
    await b.page.reload({ waitUntil: 'domcontentloaded' })
    await waitLine(b, '+2 тикви')
    ok('[R3] 3 играчи, всички участници: победител и загубили виждат „+2 тикви“; и след презареждане')
    await leave([a, b, c])
  }

  // [R4]
  await admin(boss, 'POST', `/${second}/stop`, {})
  const third = (await admin(boss, 'POST', '', campaignBody({ startsAt: new Date().toISOString(), tableKinds: { private: false, random: true } }))).campaign.campaignId as string
  await admin(boss, 'POST', `/${third}/activate`, {})
  {
    const before = [a, b].map(balance), m = await play([a, b])
    await wait('отговор', () => answered(a, m).length > 0, 8_000)
    paidNormally(m, [a, b], before, 8000)
    assert.deepEqual([ledger(m).length, await line(a), await line(b)], [0, null, null])
    ok('[R4] кампания само за случайни маси: частният мач се играе и изплаща нормално, без единици')
    await leave([a, b])
  }
  await admin(boss, 'POST', `/${third}/stop`, {})

  // [R5]
  const fourth = (await admin(boss, 'POST', '', campaignBody({ startsAt: new Date().toISOString() }))).campaign.campaignId as string
  await admin(boss, 'POST', `/${fourth}/activate`, {})
  {
    const block = () => db((d) => d.exec("CREATE TRIGGER e2e_block BEFORE INSERT ON campaign_unit_ledger BEGIN SELECT RAISE(ABORT, 'e2e'); END;"))
    const unblock = () => db((d) => d.exec('DROP TRIGGER e2e_block;'))
    const missed = async () => {
      block()
      const before = [a, b].map(balance), m = await play([a, b])
      await wait('отговор без единици', () => answered(a, m).some((f) => f.credit === null), 8_000)
      paidNormally(m, [a, b], before, 8000)
      assert.deepEqual([ledger(m).length, await line(a)], [0, null])
      unblock()
      return { m, before }
    }
    // а) без рестарт: повторната обработка (същият код) начислява → прозорецът показва единиците след презареждане.
    const late = await missed()
    process.env.CAMPAIGNS_FEATURE_ENABLED = '1'
    const store = await createCampaignCreditStore(isolated.dbFile)
    try { await reconcileMissingSvaraCampaignCredits(isolated.dbFile, store, { useDurableCursor: true }) } finally { store.close() }
    assert.deepEqual(ledger(late.m).map((r) => [r.profile_id, r.units_amount, r.campaign_id]), [[a.id, 1, fourth]])
    await a.page.reload({ waitUntil: 'domcontentloaded' })
    await waitLine(a, '+1 тиква')
    ok('[R5а] грешка при начисляването не пипа изплащането; закъснялото начисление се вижда в прозореца')
    await leave([a, b])
    // б) рестарт: job-ът на сървъра довършва; единиците идват по WebSocket (прегледът на
    //    приключил мач е само в паметта и не оцелява рестарт — без прозорец, както досега).
    const restarted = await missed()
    await restart(true)
    await wait('повторната обработка на сървъра', () => ledger(restarted.m).length === 1, 60_000)
    assert.deepEqual(ledger(restarted.m).map((r) => [r.profile_id, r.units_amount, r.campaign_id]), [[a.id, 1, fourth]])
    await open(a, '/games/svara'); await open(b, '/games/svara')
    for (const p of [a, b]) await p.page.evaluate((id) => { const x = (globalThis as any).__svaraSockets.filter((w: WebSocket) => w.readyState === WebSocket.OPEN); x[x.length - 1].send(JSON.stringify({ type: 'request_campaign_match_credit', gameKind: 'svara', roomId: id })) }, restarted.m)
    await wait('WS отговор с единиците', () => answered(a, restarted.m).some((f) => f.credit?.unitsAmount === 1) && answered(b, restarted.m).some((f) => f.credit === null), 8_000)
    assert(answered(b, restarted.m).every((f) => f.credit === null), 'чуждите единици не се връщат')
    assert.deepEqual([a, b].map((p, i) => balance(p) - restarted.before[i]!), [3000, -5000], 'без второ изплащане')
    ok('[R5б] след рестарт сървърът сам довършва начисляването и го връща по WebSocket само на получилия')
  }

  // [R6]
  {
    for (const [id, expected] of [[firstId, 1], [second, 6], [third, 0]] as const) {
      const response = await fetch(`http://127.0.0.1:${backend!.port}/api/admin/campaigns/${id}/archive`, { method: 'POST', headers: { cookie: boss.cookie, 'Content-Type': 'application/json' }, body: '{}' })
      const json = await response.json() as any
      assert.equal(response.status, 200, JSON.stringify(json))
      const summary = db((d) => d.prepare('SELECT units_from_svara AS s, total_units AS t FROM campaign_archive_summary WHERE campaign_id = ?').get(id) as { s: number; t: number })
      assert.deepEqual([summary.s, summary.t], [expected, expected], `архив ${id}`)
    }
    ok('[R6] архив: units_from_svara = 1 / 6 / 0')
  }

  // [R7]
  {
    await restart(false)
    const rows = () => db((d) => ['campaign_unit_ledger', 'campaign_profile_totals', 'campaign_reward_claims', 'campaign_rule_versions', 'campaign_events', 'campaign_credit_reconciliation_state'].map((t) => (d.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c))
    const untouched = rows(), before = [a, b].map(balance), m = await play([a, b])
    paidNormally(m, [a, b], before, 8000)
    await wait('отговор', () => answered(a, m).length > 0, 8_000)
    assert(answered(a, m).every((f) => f.credit === null))
    assert.deepEqual([rows(), await line(a), await line(b)], [untouched, null, null])
    ok('[R7] изключен флаг: мачът и изплащането са непроменени; нито един кампаниен запис')
  }
  assert.deepEqual(peers.flatMap((p) => p.faults), [], 'грешки в страниците')
  console.log(`\n${passed} passed, 0 failed`)
} catch (error) {
  console.error(error)
  console.error((backend?.output() ?? '').slice(-3000))
  process.exitCode = 1
} finally {
  await browser.close()
  if (gateway) await gateway.close()
  if (backend) await backend.stop()
  await isolated.cleanup()
}

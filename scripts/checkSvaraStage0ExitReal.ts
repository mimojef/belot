/**
 * checkSvaraStage0ExitReal.ts — трите дефекта от Етап 0 (изход от мач на „Свара“,
 * docs/svara-bot-takeover-architecture.md) през реалния клиент: компилиран
 * сървър + клиентски build + Chromium (отделен контекст за всеки играч) +
 * временна SQLite база, платени маси. Двигателят е покрит отделно в
 * server/scripts/checkSvaraExitDefectsStage0.ts.
 *
 *  [D1] 2 играчи: противникът напуска; победителят (телефон) напуска в прозореца
 *       „Покажи/Скрий“
 *  [D2] 2 играчи, ол-ин: победителят напуска, докато картите се показват;
 *       загубилият вижда коректен край
 *  [D3] 3 играчи, равенство в странична банка: равен играч (телефон) напуска по
 *       време на показването; мачът продължава и се доиграва
 *
 * Всеки сценарий: изходът е обработен, докато прозорецът още тече; напусналият
 * е в лобито; крайният резултат се вижда; няма останали карти/анимации/прозорци;
 * наградата е изплатена точно веднъж; всички могат да седнат на нова маса.
 * Масата се създава по WebSocket; игровите действия и изходите — с кликове.
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraStage0ExitReal.ts
 *   --skip-build          без tsc/vite build
 *   --only=D1,D3          само избрани сценарии
 *   --server-root=<dir>   сървър от друго копие на проекта (клиентът е от текущото)
 *   --shots=<dir>         екранни снимки в ключовите моменти
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'
import { buildSvaraDeckForHands } from '../server/src/games/svara/engine/svaraMatch'
import { svaraCardCode } from '../server/src/games/svara/engine/svaraCards'

const root = process.cwd(), host = 'svara-integration.localhost'
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null
const serverRoot = resolve(arg('server-root') ?? root)
const only = arg('only')?.split(',') ?? null
const shots = arg('shots')
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const FEE = 5000, WALLET = 100_000
/** Награда при 20% комисиона. */
const PRIZE: Record<number, number> = { 2: 8000, 3: 12_000 }
const H34 = '7S 7H 7D', TIE1 = 'AC KH QD', TIE2 = 'AH KD QC', LOW = '9C 8S JD'
const DESKTOP = { width: 1366, height: 900 }, PHONE = { width: 390, height: 844 }
type Frame = Record<string, any>
type Peer = { tag: string; id: string; name: string; context: BrowserContext; page: Page; frames: Frame[]; errors: string[] }

console.log(`\ncheckSvaraStage0ExitReal — сървър: ${serverRoot}\n`)
if (!process.argv.includes('--skip-build')) {
  await runNode(serverRoot, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const isolated = await createIsolatedSvaraRoot(serverRoot)
const startBackend = () => startIsolatedSvaraBackend(isolated, { deckControl: true, extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1' } })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 10_000 }); try { return fn(d) } finally { d.close() } }
let backend = await startBackend()
// Обикновени играчи: „Свара — достъпна за всички“; регистрация без потвърждение.
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
db((d) => d.prepare("INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_public_access_enabled', '1') ON CONFLICT(setting_key) DO UPDATE SET setting_value = '1'").run())
await backend.stop()
backend = await startBackend()
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const peers: Peer[] = []

// ── Участници ───────────────────────────────────────────────────────────────

async function addPeer(tag: string, viewport: { width: number; height: number }): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-stage0-${randomUUID()}@example.test`, name = `S0${tag}${randomUUID().slice(0, 5)}`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraStage0!', displayName: name, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, WALLET))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!, separator = cookie.indexOf('=')
  const mobile = viewport.width < 600
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile })
  await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript('globalThis.__name = (t) => t; globalThis.__sockets = []; const N = WebSocket; globalThis.WebSocket = new Proxy(N, { construct(t, a) { const s = new t(...a); globalThis.__sockets.push(s); return s } });')
  const page = await context.newPage()
  const peer: Peer = { tag, id, name, context, page, frames: [], errors: [] }
  page.on('pageerror', (error) => peer.errors.push(error.message))
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => { try { peer.frames.push(JSON.parse(String(payload))) } catch { /* binary */ } }))
  peers.push(peer)
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await wait(`${tag} connected`, () => peer.frames.some((f) => f.type === 'connected'), 20_000)
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.locator('[data-svara-lobby="1"]').waitFor({ timeout: 20_000 })
  return peer
}
async function send(p: Peer, frame: Frame): Promise<void> {
  await p.page.evaluate((f) => { const s = (globalThis as any).__sockets.filter((x: WebSocket) => x.readyState === 1); s[s.length - 1].send(JSON.stringify(f)) }, frame)
}
async function request(p: Peer, frame: Frame): Promise<Frame> {
  const requestId = randomUUID(), offset = p.frames.length
  await send(p, { ...frame, requestId })
  const match = () => p.frames.slice(offset).find((f) => f.requestId === requestId || f.type === 'svara_lobby_error')
  await wait(`${p.tag} ${frame.type}`, () => !!match(), 8_000)
  const reply = match()!
  assert.notEqual(reply.type, 'svara_lobby_error', `${p.tag} ${frame.type}: ${reply.code} ${reply.message}`)
  return reply
}
async function shot(p: Peer, label: string): Promise<void> {
  if (shots) await p.page.screenshot({ path: join(resolve(shots), `${label}-${p.tag}.png`) })
}

// ── Сървърното състояние и парите ───────────────────────────────────────────

const stored = (matchId: string) => db((d) => {
  const row = d.prepare('SELECT revision, snapshot_json AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; s: string } | undefined
  return row ? { revision: row.revision, state: JSON.parse(row.s).state as any } : null
})
const state = (matchId: string) => stored(matchId)!.state
const finance = (matchId: string) => db((d) => ({ ...(d.prepare('SELECT status, winner_profile_id AS winner, held_reason AS held, ledger_scope AS scope FROM svara_match_finance WHERE match_id = ?').get(matchId) as { status: string; winner: string | null; held: string | null; scope: string }) }))
const balance = (p: Peer) => db((d) => (d.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(p.id) as { b: number }).b)
const payouts = (matchId: string) => db((d) => d.prepare("SELECT profile_id AS id, amount FROM svara_match_economy_ledger WHERE entry_type = 'svara_winner_payout' AND match_id = ?").all(finance(matchId).scope).map((r) => ({ ...(r as { id: string; amount: number }) })))
function describe(matchId: string, players: Peer[]): string {
  const s = state(matchId), who = (id: string | null) => players.find((p) => p.id === id)?.tag ?? id
  return JSON.stringify({ phase: s.phase, round: s.round?.kind ?? null, winner: who(s.winnerId), status: players.map((p) => `${p.tag}:${s.status[p.id]}`),
    lockedPots: s.lockedPots.length, finance: finance(matchId).status, held: finance(matchId).held, payouts: payouts(matchId).length, coins: players.map((p) => `${p.tag}:${balance(p) - WALLET}`) })
}

function expectPaidOnce(matchId: string, players: Peer[], winner: Peer): void {
  const info = describe(matchId, players)
  assert.deepEqual({ status: finance(matchId).status, winner: finance(matchId).winner }, { status: 'paid', winner: winner.id }, `наградата не е изплатена на ${winner.tag}: ${info}`)
  assert.deepEqual(payouts(matchId), [{ id: winner.id, amount: PRIZE[players.length]! }], `изплащанията не са точно едно: ${info}`)
  assert.deepEqual(players.map((p) => balance(p) - WALLET), players.map((p) => p === winner ? PRIZE[players.length]! - FEE : -FEE), `грешни жълтици: ${info}`)
}

// ── Масата през клиента ─────────────────────────────────────────────────────

/** Платена маса; местата са по реда на подаване, първият дилър е players[0] (подредено тесте). */
async function startTable(players: Peer[]): Promise<string> {
  const matchId = (await request(players[0]!, { type: 'create_svara_table', capacity: players.length, entryFee: FEE, entryPercent: 1, startMode: 'auto' })).table.matchId as string
  for (const p of players.slice(1)) await request(p, { type: 'join_svara_table', matchId })
  for (const p of players) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  await waitBetting(matchId)
  assert.deepEqual(state(matchId).seats, players.map((p) => p.id), 'редът на местата')
  return matchId
}
const bettingRound = (matchId: string) => { const r = state(matchId).round; return r && (r.kind === 'ordinary' || r.kind === 'svara') && !r.dealing ? r : null }
const waitBetting = (matchId: string) => wait('залагателен кръг', () => !!stored(matchId) && !!bettingRound(matchId), 30_000)

const actionButton = (p: Peer, kind: string) => p.page.locator(`[data-svara-action-button="${kind}"]:not([disabled])`)
async function click(p: Peer, matchId: string, kind: string): Promise<void> {
  await wait(`ред на ${p.tag}`, () => bettingRound(matchId)?.betting?.toAct === p.id, 20_000)
  const before = stored(matchId)!.revision
  await actionButton(p, kind).click({ timeout: 10_000 })
  await wait(`${p.tag} ${kind} е приет`, () => stored(matchId)!.revision > before, 8_000)
}
/** Поглежда, ако още не е (след ол-ин сървърът сам открива картите), и действа. */
async function lookThen(p: Peer, matchId: string, kind: string): Promise<void> {
  await wait(`ред на ${p.tag}`, () => bettingRound(matchId)?.betting?.toAct === p.id, 20_000)
  if (!bettingRound(matchId).betting.looked.includes(p.id)) await click(p, matchId, 'look')
  await click(p, matchId, kind)
}

/**
 * Лентата „… създаде маса за Свара“ стои най-горе до 8 s. Ако покрива бутона за
 * изход, се отбелязва и се затваря с ✕ (както би направил играчът).
 */
async function closeCoveringNotice(p: Peer): Promise<void> {
  const covered = await p.page.evaluate(() => {
    const box = document.querySelector('[data-svara-table-leave]')?.getBoundingClientRect()
    const hit = box ? document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null
    return !!hit?.closest('#global-private-room-created-notifications')
  })
  if (!covered) return
  console.log(`    ! ${p.tag}: известието „създаде маса“ покрива бутона за изход — затворено с ✕`)
  await p.page.locator('#private-room-created-close-btn').click({ timeout: 1_500 })
}

/** Изход през бутона на масата и потвърждението (обикновени кликове — покрит бутон проваля теста). */
async function leaveViaUi(p: Peer, matchId: string, stillOpen: () => void, label: string): Promise<void> {
  const offset = p.frames.length
  await closeCoveringNotice(p)
  await p.page.locator('[data-svara-table-leave]').first().click({ timeout: 2_500 })
  await p.page.locator('[data-svara-exit-confirm]').waitFor({ timeout: 1_500 })
  await shot(p, `${label}-confirm`)
  stillOpen()
  await p.page.locator('[data-svara-exit-confirm]').click({ timeout: 1_500 })
  await wait(`${p.tag} svara_table_left`, () => p.frames.slice(offset).some((f) => f.type === 'svara_table_left'), 8_000)
  assert.equal(state(matchId).status[p.id], 'exited', `${p.tag}: изходът не е обработен по време на мача — ${state(matchId).status[p.id]}`)
}

async function expectLobby(p: Peer): Promise<void> {
  await p.page.locator('[data-svara-lifecycle-tab="waiting"]').first().waitFor({ timeout: 10_000 })
  await wait(`${p.tag} без маса и прозорци`, async () => await p.page.locator('[data-svara-table="1"], [data-svara-waiting="1"], [data-svara-match-end], [data-svara-exit-confirm], [data-svara-decision-window], [data-svara-sprite^="card-"]').count() === 0, 10_000)
}
/** Крайният резултат за напусналия: „Приключили“ в лобито показва победителя. */
async function expectFinishedResult(p: Peer, winner: Peer): Promise<void> {
  await p.page.locator('[data-svara-lifecycle-tab="finished"]').first().click({ timeout: 5_000 })
  await p.page.locator('[data-svara-finished-winner="1"]', { hasText: winner.name }).first().waitFor({ timeout: 10_000 })
  await shot(p, 'finished-tab')
}

/** Седналият на масата след края: правилният прозорец и никакви останали карти/анимации/избори. */
async function expectEndScreen(p: Peer, kind: 'winner' | 'loss', prize: number | null, label: string): Promise<void> {
  await p.page.locator(`[data-svara-match-end="${kind}"]`).waitFor({ timeout: 20_000 })
  if (prize !== null) await p.page.locator(`[data-svara-match-end-prize="${prize}"]`).waitFor({ timeout: 10_000 })
  else assert.equal(await p.page.locator('[data-svara-match-end-prize]').count(), 0, `${p.tag}: награда при загуба`)
  const leftovers = () => p.page.evaluate(() => ({
    cards: document.querySelectorAll('[data-svara-sprite^="card-"]').length,
    collecting: document.querySelectorAll('[data-svara-card-collecting="1"]').length,
    moving: document.querySelectorAll('[data-svara-sprite][data-moving="1"]').length,
    points: document.querySelectorAll('[data-svara-compare-points]').length,
    choices: document.querySelectorAll('[data-svara-decision-window]').length,
    actions: document.querySelectorAll('[data-svara-action-button]:not([disabled])').length,
  }))
  const clean = { cards: 0, collecting: 0, moving: 0, points: 0, choices: 0, actions: 0 }
  await wait(`${p.tag} анимациите приключват`, async () => JSON.stringify(await leftovers()) === JSON.stringify(clean), 10_000).catch(() => {})
  await pause(1_500)
  await shot(p, `${label}-end`)
  assert.deepEqual(await leftovers(), clean, `${p.tag}: останали елементи след края`)
}
async function exitResult(p: Peer): Promise<void> {
  await p.page.locator('[data-svara-result-exit]').click({ timeout: 5_000 })
  await expectLobby(p)
}

/** След края: без второ изплащане, без възстановена стара маса и без останал ангажимент. */
async function expectNothingStuck(matchId: string, players: Peer[], winner: Peer): Promise<void> {
  await pause(6_000) // по-дълго от всеки прозорец на раздаването
  expectPaidOnce(matchId, players, winner)
  const s = state(matchId)
  assert.deepEqual([s.phase, s.round, s.lockedPots.length, s.carried.length], ['finished', null, 0, 0], describe(matchId, players))
  for (const p of players) {
    const offset = p.frames.length
    await p.page.reload({ waitUntil: 'domcontentloaded' })
    await wait(`${p.tag} connected`, () => p.frames.slice(offset).some((f) => f.type === 'svara_tables_list'), 20_000)
    await pause(500)
    await expectLobby(p)
  }
  expectPaidOnce(matchId, players, winner)
  for (const p of players) {
    const coins = balance(p)
    const next = (await request(p, { type: 'create_svara_table', capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'manual' })).table.matchId as string
    const offset = p.frames.length
    await send(p, { type: 'leave_svara_table', matchId: next, requestId: randomUUID() })
    await wait(`${p.tag} напуска новата маса`, () => p.frames.slice(offset).some((f) => f.type === 'svara_table_left'), 8_000)
    assert.equal(balance(p), coins, `${p.tag}: новата маса промени жълтиците`)
  }
}

// ── Сценарии ────────────────────────────────────────────────────────────────

let passed = 0, failed = 0
async function scenario(id: string, title: string, run: (ok: (text: string) => void, track: (matchId: string, players: Peer[]) => void) => Promise<void>): Promise<void> {
  if (only && !only.includes(id)) return
  const started = Date.now(), logOffset = backend.output().length
  let tracked: { matchId: string; players: Peer[] } | null = null
  console.log(`[${id}] ${title}`)
  try {
    await run((text) => console.log(`    ✓ ${text}`), (matchId, players) => { tracked = { matchId, players } })
    assert.deepEqual(peers.flatMap((p) => p.errors.map((e) => `${p.tag}: ${e}`)), [], 'грешки в страниците')
    assert.deepEqual(backend.output().slice(logOffset).split('\n').filter((l) => /svara/i.test(l) && /error|fail|exception/i.test(l)), [], 'грешки в сървърния лог')
    passed++
    console.log(`  PASS  ${id} (${Math.round((Date.now() - started) / 1000)} s)`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${id}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`)
    const t = tracked as { matchId: string; players: Peer[] } | null
    if (t) console.log(`        сървър: ${describe(t.matchId, t.players)}`)
    for (const p of t?.players ?? []) await shot(p, `${id}-failure`).catch(() => {})
  } finally {
    for (const p of peers.splice(0)) await p.context.close().catch(() => {})
  }
}

try {
  await scenario('D1', '2 играчи: победителят напуска в прозореца „Покажи/Скрий“', async (ok, track) => {
    const loser = await addPeer('A', DESKTOP), winner = await addPeer('B', PHONE), players = [loser, winner]
    const matchId = await startTable(players)
    track(matchId, players)
    await leaveViaUi(loser, matchId, () => {}, 'D1-first')
    await expectLobby(loser)
    await winner.page.locator('[data-svara-decision-window="reveal"]').waitFor({ timeout: 10_000 })
    await shot(winner, 'D1-reveal-window')
    await leaveViaUi(winner, matchId, () => {
      assert.deepEqual([state(matchId).round?.kind, state(matchId).round?.winnerId], ['reveal-choice', winner.id], 'прозорецът вече е изтекъл')
    }, 'D1-winner')
    ok('бутонът за изход работи, докато прозорецът „Покажи/Скрий“ е отворен (телефон)')
    await expectLobby(winner)
    ok('победителят е в лобито, без заседнала маса или прозорец')
    await wait('край на мача', () => state(matchId).phase === 'finished', 15_000)
    expectPaidOnce(matchId, players, winner)
    ok(`наградата ${PRIZE[2]} е изплатена веднъж на победителя`)
    for (const p of players) await expectFinishedResult(p, winner)
    ok('„Приключили“ показва победителя при двамата')
    await expectNothingStuck(matchId, players, winner)
    ok('след презареждане: без второ изплащане, без стара маса; и двамата могат да създадат нова')
  })

  await scenario('D2', '2 играчи, ол-ин: победителят напуска, докато картите се показват', async (ok, track) => {
    const loser = await addPeer('A', DESKTOP), winner = await addPeer('B', DESKTOP), players = [loser, winner]
    await backend.queueDecks([buildSvaraDeckForHands([winner.id, loser.id], { [winner.id]: H34, [loser.id]: LOW }).map(svaraCardCode)])
    const matchId = await startTable(players)
    track(matchId, players)
    await lookThen(winner, matchId, 'all-in')
    await lookThen(loser, matchId, 'pay')
    await wait('показване', () => state(matchId).round?.kind === 'showdown-display', 10_000)
    await winner.page.locator('[data-svara-compare-points]').first().waitFor({ timeout: 4_000 })
    await shot(winner, 'D2-showdown')
    await leaveViaUi(winner, matchId, () => {
      assert.equal(state(matchId).round?.kind, 'showdown-display', 'показването вече е приключило')
    }, 'D2-winner')
    ok('бутонът за изход работи, докато картите се показват')
    await expectLobby(winner)
    ok('победителят е в лобито')
    await wait('край на мача', () => state(matchId).phase === 'finished', 15_000)
    expectPaidOnce(matchId, players, winner)
    ok(`наградата ${PRIZE[2]} е изплатена веднъж на напусналия победител`)
    await expectEndScreen(loser, 'loss', null, 'D2')
    ok('загубилият вижда „Играта завърши!“; без останали карти, анимации или бутони')
    await exitResult(loser)
    for (const p of players) await expectFinishedResult(p, winner)
    ok('„Към лобито“ връща загубилия; „Приключили“ показва победителя при двамата')
    await expectNothingStuck(matchId, players, winner)
    ok('след презареждане: без второ изплащане, без стара маса; и двамата могат да създадат нова')
  })

  await scenario('D3', '3 играчи: равен в странична банка напуска по време на показването', async (ok, track) => {
    const leaver = await addPeer('A', PHONE), tied = await addPeer('B', DESKTOP), winner = await addPeer('C', DESKTOP)
    const players = [leaver, tied, winner]
    const deck = (order: Peer[], hands: string[]) => buildSvaraDeckForHands(order.map((p) => p.id), Object.fromEntries(order.map((p, i) => [p.id, hands[i]!]))).map(svaraCardCode)
    await backend.queueDecks([
      deck([tied, winner, leaver], [H34, LOW, '']), // 1: неравни стекове
      deck([winner, leaver, tied], [H34, TIE1, TIE2]), // 2: основна банка + равна странична
      deck([tied, winner], [LOW, H34]), // 3: решаващото раздаване след изхода
    ])
    const matchId = await startTable(players)
    track(matchId, players)
    await lookThen(tied, matchId, 'pay')
    await lookThen(winner, matchId, 'pay')
    await lookThen(leaver, matchId, 'fold')
    await wait('второ раздаване', () => state(matchId).history.length === 1 && !!bettingRound(matchId), 30_000)
    await lookThen(winner, matchId, 'all-in')
    await lookThen(leaver, matchId, 'all-in')
    await lookThen(tied, matchId, 'pay')
    await wait('показване', () => state(matchId).round?.kind === 'showdown-display', 10_000)
    assert.deepEqual(state(matchId).lockedPots.map((p: any) => [...p.eligible].sort()), [[leaver.id, tied.id].sort()], 'очакваната равна странична банка')
    await leaver.page.locator('[data-svara-compare-points]').first().waitFor({ timeout: 4_000 })
    await shot(leaver, 'D3-showdown')
    await leaveViaUi(leaver, matchId, () => {
      assert.equal(state(matchId).round?.kind, 'showdown-display', 'показването вече е приключило')
    }, 'D3-leaver')
    assert.equal(state(matchId).round?.kind, 'showdown-display', 'изходът не е в рамките на показването')
    ok('бутонът за изход работи по време на показването (телефон)')
    await expectLobby(leaver)
    ok('напусналият е в лобито')

    await wait('мачът продължава с ново раздаване', () => state(matchId).phase === 'finished' || (state(matchId).history.length >= 2 && !!bettingRound(matchId)), 30_000)
    assert.equal(state(matchId).phase, 'in-progress', describe(matchId, players))
    assert.equal(state(matchId).lockedPots.length, 0, 'страничната банка не е присъдена')
    for (const p of [tied, winner]) await wait(`${p.tag} вижда 6 карти за двамата`, async () => await p.page.locator('[data-svara-sprite^="card-"]').count() === 6, 10_000)
    ok('мачът продължава: ново раздаване при двамата останали, банката е присъдена')
    const deadline = Date.now() + 90_000
    while (state(matchId).phase === 'in-progress') {
      assert(Date.now() < deadline, `мачът не приключи: ${describe(matchId, players)}`)
      const actor = [tied, winner].find((p) => p.id === bettingRound(matchId)?.betting?.toAct)
      if (actor) {
        if (!bettingRound(matchId).betting.looked.includes(actor.id)) await click(actor, matchId, 'look')
        // Изборът на бутон — след като клиентът е показал възможните действия.
        let kind = ''
        await wait(`бутон за ${actor.tag}`, async () => {
          for (const candidate of ['all-in', 'pay', 'fold']) if (await actionButton(actor, candidate).count()) { kind = candidate; return true }
          return false
        }, 10_000)
        await click(actor, matchId, kind)
      }
      await pause(150)
    }
    expectPaidOnce(matchId, players, winner)
    ok(`мачът приключи; наградата ${PRIZE[3]} е изплатена веднъж`)
    await expectEndScreen(winner, 'winner', PRIZE[3]!, 'D3')
    await expectEndScreen(tied, 'loss', null, 'D3')
    ok('победителят и загубилият виждат правилните прозорци; без останали карти или анимации')
    await exitResult(winner)
    await exitResult(tied)
    for (const p of players) await expectFinishedResult(p, winner)
    ok('„Към лобито“ работи; „Приключили“ показва победителя и при тримата')
    await expectNothingStuck(matchId, players, winner)
    ok('след презареждане: без второ изплащане, без стара маса; и тримата могат да създадат нова')
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

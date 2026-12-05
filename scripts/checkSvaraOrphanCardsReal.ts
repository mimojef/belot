/**
 * checkSvaraOrphanCardsReal.ts — „осиротели“ карти в Свара (05.12.2026).
 *
 * Дефект: collectHand() маха ръката от `hands` веднага, а спрайтовете — с
 * отложен таймер след анимацията. settle() (resize, промяна на височината,
 * изместване на масата от съобщение, обновяване) спира анимациите и таймерите
 * и махаше само ръцете в `hands` → прибиращите се карти оставаха завинаги и
 * се натрупваха при следващите раздавания.
 *
 * Реален Chromium, реален компилиран клиент, изолиран backend и база
 * (svaraRealIntegrationHarness). След всяко раздаване (когато анимациите са
 * приключили — междинните фази не се броят) при всеки клиент:
 *   • картите = 3 × местата с карти в текущия рунд, всички от текущия рунд,
 *     по 3 на място, без „прибиращи се“ и без движещи се спрайтове;
 *   • лице само на собствените карти след „Виж“ (зрителят — никакви лица);
 *   • „Банка“ на масата = сървърната банка; еднаква при всички.
 *
 *  [O0] 2 места, последователни раздавания без смущения (анимациите работят)
 *  [O1] 2 места, desktop: resize по време на прибиране при „Бягам“ (след „Виж“)
 *  [O2] 3 места: stale_action по време на прибиране (без промяна на залозите)
 *  [O3] 2 места, телефон: височина 844↔780 по време на прибиране
 *  [O4] 4 места: resize по време на прибирането при новото раздаване
 *  [O5] 3 места: презареждане (remount) по време на прибиране
 *  [O6] 2 места: прекъсната WS връзка (reconnect) по време на прибиране
 *  [O7] наблюдател: resize при зрителя по време на прибиране
 *  [O8] без JS грешки
 *  [O9] отсъстващ играч (изтекло време → „Липсва“; §8 — участник, но автоматично
 *       отказал още при раздаването, без карти): 2 поредни раздавания без карти
 *       на мястото му (дефект D2: startDeal раздаваше и на него), „Върни се“ →
 *       нормални 3 карти; лица само при собственика; чиповете в мача постоянни
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraOrphanCardsReal.ts [--skip-build] [--only=O1,O5]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null
async function check(label: string, run: () => Promise<void>) {
  if (only && !only.some((o) => label.startsWith('[' + o + ']'))) return
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1400) : String(error)}`) }
}

console.log('\ncheckSvaraOrphanCardsReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// WS журнал + „остаряла ревизия“ при поискване (реалната надпревара: клик по
// вече остарял snapshot) + брояч на анимациите на картите.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [], staleNext: false }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args);
  if (String(args[0]).includes('/ws')) {
    W.sockets.push(socket);
    const realSend = socket.send.bind(socket);
    socket.send = (data) => { try { const m = JSON.parse(data);
      if (m.type === 'submit_svara_command' && W.staleNext) { W.staleNext = false; m.expectedRevision -= 1; data = JSON.stringify(m) }
      W.sent.push(m) } catch {} realSend(data); };
    socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_/.test(f.type)) W.received.push(f); } catch {} });
  }
  return socket;
} });
const A = globalThis.__anim = { moving: 0, collecting: 0 };
new MutationObserver((records) => { for (const r of records) {
  const el = r.target; if (!(el instanceof HTMLElement) || !(el.dataset.svaraSprite || '').startsWith('card-')) continue
  if (r.attributeName === 'data-moving' && el.dataset.moving === '1') A.moving++
  if (r.attributeName === 'data-svara-card-collecting' && el.dataset.svaraCardCollecting === '1') A.collecting++
} }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-moving', 'data-svara-card-collecting'] });
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, {})
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const DESKTOP = { width: 1366, height: 900 }, PHONE = { width: 390, height: 844 }
type Peer = { tag: string; id: string; context: BrowserContext; page: Page; errors: string[] }
const peers: Peer[] = []
const allErrors: string[] = []
async function peer(tag: string, opts: { mobile?: boolean; role?: string; vip?: boolean } = {}): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-orphan-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraOrphan1!', displayName: `SO${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (opts.role) db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(opts.role!, email))
  if (opts.vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 5000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 5000000').run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext(opts.mobile ? { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { viewport: DESKTOP })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id, context, page, errors: [] }
  page.on('pageerror', (e) => { p.errors.push(e.message); allErrors.push(`${tag}: ${e.message}`) })
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.waitForSelector('[data-svara-lobby="1"]', { timeout: 20_000 })
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  peers.push(p)
  return p
}
async function closeAll(): Promise<void> { for (const p of peers.splice(0)) await p.context.close().catch(() => {}) }
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>

type Seat = { playerId: string; seatIndex: number; status: string; isToAct: boolean; folded: boolean; cardCount: number; stack: number }
type Round = { kind: string; roundId: string; dealing?: boolean; participants?: string[]; potTotal?: number; actions?: unknown[] }
type Snap = { matchId: string; revision: number; seats: Seat[]; round: Round | null; lockedPots: Array<{ amount: number }>; carriedTotal?: number; you?: { seatIndex: number; cards: string[] | null; returnPending?: boolean } }
// Страница по време на презареждане (O5) няма контекст — като празен журнал.
const lastSnap = async (p: Peer, matchId: string) => (await ev<Snap[]>(p, `__w.received.filter((m) => m.type === 'svara_match_snapshot' && m.matchId === ${JSON.stringify(matchId)})`).catch(() => [] as Snap[])).at(-1) ?? null

async function startTable(owner: Peer, joiners: Peer[], turnSeconds = 30): Promise<string> {
  const form = '[data-svara-create-form]'
  for (let attempt = 1; ; attempt += 1) {
    if (await owner.page.locator(form).count() === 0) await owner.page.locator('[data-svara-create-open]').first().click()
    await owner.page.locator(`${form} [name="capacity"]`).waitFor({ state: 'attached', timeout: 10_000 })
    await owner.page.locator(`${form} [name="capacity"]`).selectOption(String(joiners.length + 1))
    await owner.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await owner.page.locator(`${form} [name="turnSeconds"]`).selectOption(String(turnSeconds)).catch(() => {})
    await owner.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
    if (await owner.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 20_000 }).then(() => true, () => false)) break
    const errors = await ev<Array<{ code: string; message: string }>>(owner, `__w.received.filter((m) => m.type === 'svara_lobby_error')`)
    console.log(`    създаване на маса (опит ${attempt}) не успя: ${JSON.stringify(errors.slice(-2))}`)
    if (attempt >= 2) throw new Error('масата не беше създадена')
  }
  const matchId = (await ev<Array<{ table: { matchId: string } }>>(owner, `__w.received.filter((m) => m.type === 'svara_table_updated')`)).at(-1)!.table.matchId
  for (const [index, joiner] of joiners.entries()) await joiner.page.locator(`[data-svara-seat-join="${matchId}:${index + 1}"]`).click({ timeout: 10_000 })
  await owner.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of [owner, ...joiners]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  return matchId
}

const button = (p: Peer, text: string) => p.page.locator('[data-svara-action-button]:not([disabled])', { hasText: text })
async function actorOf(players: Peer[], matchId: string): Promise<Peer> {
  let actor: Peer | undefined
  await wait('играч на ход с „Бягам“', async () => {
    const snap = await lastSnap(players[0]!, matchId)
    actor = players.find((p) => p.id === snap?.seats.find((s) => s.isToAct)?.playerId)
    return !!actor && await button(actor, 'Бягам').count() > 0
  }, 30_000)
  return actor!
}
const fold = (p: Peer) => button(p, 'Бягам').first().click({ timeout: 3_000 }).then(() => true, () => false)
const COLLECTING = `!!document.querySelector('[data-svara-sprite^="card-"][data-svara-card-collecting="1"]')`
const waitCollecting = (p: Peer, timeout = 20_000) => p.page.waitForFunction(COLLECTING, null, { polling: 16, timeout })
const waitNoCollecting = (p: Peer) => p.page.waitForFunction(`!(${COLLECTING})`, null, { polling: 50, timeout: 10_000 })

/** Изчаква нов залагателен рунд след раздаването + време за всички анимации. */
async function settledRound(players: Peer[], matchId: string, notRoundId: string | null): Promise<Snap> {
  let snap: Snap | null = null
  await wait('нов залагателен рунд', async () => {
    snap = await lastSnap(players[0]!, matchId)
    const r = snap?.round
    return !!r && (r.kind === 'ordinary' || r.kind === 'svara') && !r.dealing && r.roundId !== notRoundId
  }, 60_000)
  await players[0]!.page.waitForTimeout(2500)
  return snap!
}

type CardInfo = { id: string; seat: string | null; collecting: boolean; moving: boolean; front: boolean; visible: boolean }
const CARDS = `[...document.querySelectorAll('[data-svara-sprite^="card-"]')].map((e) => { const r = e.getBoundingClientRect();
  return { id: e.dataset.svaraSprite, seat: e.dataset.svaraCardSeat ?? null, collecting: e.dataset.svaraCardCollecting === '1', moving: e.dataset.moving === '1',
    front: e.querySelectorAll('img').length > 1, visible: r.width > 0 && Number(getComputedStyle(e).opacity) > 0.05 } })`

/** Валидност на картите и банката при всеки клиент след приключени анимации. */
async function verifyTable(viewers: Peer[], matchId: string, reference: Peer, label: string): Promise<void> {
  const ref = (await lastSnap(reference, matchId))!
  const round = ref.round!
  assert(round.kind === 'ordinary' || round.kind === 'svara', `${label}: залагателен рунд`)
  const inHand = ref.seats.filter((s) => round.participants!.includes(s.playerId) && !s.folded && s.cardCount > 0)
  const pot = (round.potTotal ?? 0) + ref.lockedPots.reduce((sum, p) => sum + p.amount, 0) + (ref.carriedTotal ?? 0)
  for (const v of viewers) {
    const own = await lastSnap(v, matchId)
    const cards = await ev<CardInfo[]>(v, CARDS)
    const summary = `${label} @${v.tag}: ${JSON.stringify({ total: cards.length, expected: inHand.length * 3, collecting: cards.filter((c) => c.collecting).length, stray: cards.filter((c) => !c.id.startsWith(`card-${round.roundId}-`)).map((c) => c.id), seats: ref.seats.map((s) => [s.seatIndex, s.folded, s.cardCount, round.participants!.includes(s.playerId)]), cardSeats: cards.map((c) => c.seat) })}`
    assert.equal(cards.length, inHand.length * 3, `осиротели/липсващи карти — ${summary}`)
    assert(cards.every((c) => !c.collecting), `„прибиращи се“ карти — ${summary}`)
    assert(cards.every((c) => !c.moving), `спрайт още се движи — ${summary}`)
    assert(cards.every((c) => c.id.startsWith(`card-${round.roundId}-`)), `карти от предишен рунд — ${summary}`)
    assert(cards.every((c) => c.visible), `невидима карта — ${summary}`)
    for (const seat of inHand) assert.equal(cards.filter((c) => c.seat === String(seat.seatIndex)).length, 3, `3 карти на място ${seat.seatIndex} — ${summary}`)
    // Лице: само собствените карти след „Виж“; зрителят (без own snapshot) — никакви.
    const allowedSeat = own?.you?.cards ? String(own.you.seatIndex) : null
    const faces = cards.filter((c) => c.front)
    assert(faces.every((c) => c.seat === allowedSeat), `лице на непозволена карта — ${summary} ${JSON.stringify(faces)}`)
    const hud = await v.page.locator('[data-svara-scene-pot]').first().textContent() ?? ''
    if (pot > 0) assert.equal(Number(hud.replace(/\D+/g, '')), pot, `${label} @${v.tag}: „Банка“ на масата (${hud}) = сървърната ${pot}`)
    console.log(`    OK  ${summary}`)
  }
}

/** До края на рунда: всеки на ход бяга (остава един); `skip` не действат (изтича им времето). */
async function finishRound(players: Peer[], matchId: string, roundId: string, skip: Peer[]): Promise<void> {
  const deadline = Date.now() + (skip.length ? 45_000 : 25_000)
  while (Date.now() < deadline) {
    await players[0]!.page.waitForTimeout(600)
    // Презаредена страница започва с празен журнал — snapshot от някой, който го има.
    let s: Snap | null = null
    for (const p of players) { s = await lastSnap(p, matchId); if (s) break }
    if (!s) continue
    if (!s.round || s.round.roundId !== roundId || (s.round.kind !== 'ordinary' && s.round.kind !== 'svara')) return
    const next = players.find((p) => p.id === s.seats.find((x) => x.isToAct)?.playerId)
    if (next && !skip.includes(next)) await fold(next)
  }
}

type Disturb = { at: 'fold' | 'newdeal'; targets: (players: Peer[], actor: Peer) => Peer[]; apply: (p: Peer, matchId: string) => Promise<void> }
async function scenario(name: string, players: Peer[], opts: { disturb?: Disturb; look?: boolean; spectator?: Peer; rounds?: number; turnSeconds?: number; onFold?: (actor: Peer, players: Peer[], matchId: string, ctx: { revisionBefore: number; collecting: Map<Peer, Promise<unknown>> }) => Promise<void> } = {}): Promise<void> {
  const matchId = await startTable(players[0]!, players.slice(1), opts.turnSeconds ?? 30)
  const viewers = [...players]
  if (opts.spectator) {
    const v = opts.spectator
    await v.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
    await v.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
    await v.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
    viewers.push(v)
  }
  let snap = await settledRound(players, matchId, null)
  await verifyTable(viewers, matchId, players[0]!, `${name} / раздаване 1`)
  for (let deal = 2; deal <= (opts.rounds ?? 3); deal += 1) {
    const actor = await actorOf(players, matchId)
    if (opts.look && await button(actor, 'Виж').count()) { await button(actor, 'Виж').first().click(); await actor.page.waitForTimeout(900) }
    const disturbed: Array<Promise<void>> = []
    const arm = (targets: Peer[]) => { for (const t of targets) disturbed.push(waitCollecting(t).then(() => opts.disturb!.apply(t, matchId))) }
    if (opts.disturb?.at === 'fold') arm(opts.disturb.targets(viewers, actor))
    // Наблюдението на прибирането започва ПРЕДИ „Бягам“ (иначе може да се изпусне).
    const foldCtx = { revisionBefore: (await lastSnap(players[0]!, matchId))!.revision, collecting: new Map(players.filter((p) => p !== actor).map((p) => [p, waitCollecting(p).catch(() => null)] as const)) }
    assert(await fold(actor), `${name}: „Бягам“ от ${actor.tag}`)
    if (opts.onFold) await opts.onFold(actor, players, matchId, foldCtx)
    await finishRound(players, matchId, snap.round!.roundId, [])
    if (opts.disturb?.at === 'newdeal') {
      const targets = opts.disturb.targets(viewers, actor)
      for (const t of targets) await waitNoCollecting(t)
      arm(targets)
    }
    snap = await settledRound(players, matchId, snap.round!.roundId)
    await Promise.all(disturbed)
    // Без изтекло време за ход (иначе отсъстващ играч — отделен случай, виж [O9]).
    assert(snap.seats.every((s) => s.status === 'active'), `${name}: всички активни ${JSON.stringify(snap.seats.map((s) => s.status))}`)
    await verifyTable(viewers, matchId, players[0]!, `${name} / раздаване ${deal}`)
  }
}

const toggleHeight = async (p: Peer, a: number, b: number) => {
  const size = p.page.viewportSize()!
  await p.page.setViewportSize({ width: size.width, height: size.height === a ? b : a })
}

/** Всички чипове в мача (стекове + банка + заключени + пренесени) — без такса, остават постоянни. */
const chipsInMatch = (s: Snap) => s.seats.reduce((sum, seat) => sum + seat.stack, 0) + (s.round?.potTotal ?? 0) + s.lockedPots.reduce((sum, p) => sum + p.amount, 0) + (s.carriedTotal ?? 0)

/**
 * [O9] На първия на ход изтича времето → „Липсва“ (status 'absent'). В следващите
 * раздавания той е участник, но автоматично отказал още при раздаването (§8:
 * плаща Вход; сървърът не му дава карти) — на мястото му не трябва да има карти.
 * След „Върни се“ — отново нормално раздаване с 3 карти (без остарели).
 */
async function absentScenario(name: string, players: Peer[], viewer: Peer): Promise<void> {
  const matchId = await startTable(players[0]!, players.slice(1), 15)
  await viewer.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
  await viewer.page.locator(`[data-svara-watch-match="${matchId}"]`).click({ timeout: 10_000 })
  await viewer.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
  const viewers = [...players, viewer]
  let snap = await settledRound(players, matchId, null)
  const chips = chipsInMatch(snap)
  await verifyTable(viewers, matchId, players[0]!, `${name} / раздаване 1`)
  const victim = await actorOf(players, matchId)
  await finishRound(players, matchId, snap.round!.roundId, [victim])
  for (let deal = 2; deal <= 4; deal += 1) {
    snap = await settledRound(players, matchId, snap.round!.roundId)
    const seat = snap.seats.find((s) => s.playerId === victim.id)!
    if (deal <= 3) {
      assert(seat.status === 'absent' && seat.folded && seat.cardCount === 0 && snap.round!.participants!.includes(victim.id),
        `${name} / раздаване ${deal}: ${victim.tag} отсъстващ, участник, отказал от началото ${JSON.stringify(seat)}`)
    } else {
      assert(seat.status === 'active' && !seat.folded && seat.cardCount === 3, `${name} / раздаване ${deal}: ${victim.tag} се върна ${JSON.stringify(seat)}`)
    }
    assert.equal(chipsInMatch(snap), chips, `${name} / раздаване ${deal}: чиповете в мача непроменени`)
    await verifyTable(viewers, matchId, players[0]!, `${name} / раздаване ${deal}${deal <= 3 ? ` (отсъстващ ${victim.tag})` : ` (${victim.tag} се върна)`}`)
    if (deal === 3) {
      await victim.page.locator('[data-svara-action-button="request-return"]:not([disabled])').click({ timeout: 10_000 })
      await wait('заявено връщане', async () => (await lastSnap(victim, matchId))?.you?.returnPending === true, 10_000)
    }
    if (deal === 4) {
      // Върналият се поглежда: лице само при него, не при другите и зрителя.
      if (await button(victim, 'Виж').count()) { await button(victim, 'Виж').first().click(); await victim.page.waitForTimeout(1200) }
      await verifyTable(viewers, matchId, players[0]!, `${name} / раздаване ${deal} след „Виж“ на ${victim.tag}`)
      const faces = await ev<CardInfo[]>(victim, CARDS)
      assert.equal(faces.filter((c) => c.front).length, (await lastSnap(victim, matchId))?.you?.cards ? 3 : 0, `${name}: точно собствените 3 лица при ${victim.tag}`)
      break
    }
    await finishRound(players, matchId, snap.round!.roundId, [])
  }
}

try {
  const admin = await peer('adm', { role: 'admin' })
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await closeAll()

  await check('[O0] 2 места: последователни раздавания без смущения; анимациите на картите работят', async () => {
    const players = [await peer('A0'), await peer('B0')]
    await scenario('O0', players, { look: true })
    for (const p of players) {
      const anim = await ev<{ moving: number; collecting: number }>(p, '__anim')
      assert(anim.moving >= 18, `${p.tag}: картите летят (раздаване/прибиране): ${JSON.stringify(anim)}`)
      assert(anim.collecting >= 6, `${p.tag}: прибиране при бягство и при ново раздаване: ${JSON.stringify(anim)}`)
    }
    await closeAll()
  })

  await check('[O1] 2 места, desktop: resize по време на прибиране при „Бягам“ (след „Виж“)', async () => {
    const players = [await peer('A1'), await peer('B1')]
    await scenario('O1', players, { look: true, disturb: { at: 'fold', targets: (all) => all, apply: (p) => toggleHeight(p, 900, 860) } })
    await closeAll()
  })

  await check('[O2] 3 места: stale_action по време на прибиране; залозите и банката непроменени', async () => {
    const players = [await peer('A2'), await peer('B2'), await peer('C2')]
    let staleSeen = 0, staleDuringCollect = 0
    await scenario('O2', players, {
      onFold: async (actor, all, matchId, ctx) => {
        // Следващият на ход натиска бутон с остаряла ревизия, докато картите на избягалия се прибират.
        let next: Peer | undefined
        await wait('следващ на ход', async () => {
          const s = await lastSnap(all[0]!, matchId)
          next = all.find((p) => p !== actor && p.id === s?.seats.find((x) => x.isToAct)?.playerId)
          return !!next && (s?.revision ?? 0) > ctx.revisionBefore
        }, 10_000)
        await ctx.collecting.get(next!)
        const before = (await lastSnap(next!, matchId))!
        if (await ev<boolean>(next!, COLLECTING)) staleDuringCollect++
        await ev(next!, '__w.staleNext = true')
        await button(next!, 'Виж').first().click({ timeout: 3_000 }).catch(async () => { await ev(next!, '__w.staleNext = false') })
        await wait('stale_action', async () => (await ev<Array<{ code: string }>>(next!, `__w.received.filter((m) => m.type === 'svara_command_error')`)).some((e) => e.code === 'stale_action'), 5_000)
        assert(await next!.page.getByText('Играта вече е обновена').count() > 0, 'съобщението е на екрана')
        await next!.page.waitForTimeout(600)
        const after = (await lastSnap(next!, matchId))!
        assert.equal(after.revision, before.revision, 'отхвърлената команда не мести играта')
        assert.equal(after.round?.potTotal, before.round?.potTotal, 'банката непроменена')
        assert.equal(after.round?.actions?.length, before.round?.actions?.length, 'няма ново действие')
        assert.deepEqual(after.seats.map((s) => s.stack), before.seats.map((s) => s.stack), 'стековете непроменени')
        staleSeen++
      },
    })
    assert.equal(staleSeen, 2, 'stale_action при всяко раздаване')
    assert(staleDuringCollect >= 1, `stale_action докато картите се прибират: ${staleDuringCollect}/2`)
    console.log(`    stale_action по време на прибиране: ${staleDuringCollect}/2`)
    await closeAll()
  })

  await check('[O3] 2 места, телефон: височина 844↔780 по време на прибиране', async () => {
    const players = [await peer('A3', { mobile: true }), await peer('B3', { mobile: true })]
    await scenario('O3', players, { look: true, disturb: { at: 'fold', targets: (all) => all, apply: (p) => toggleHeight(p, 844, 780) } })
    await closeAll()
  })

  await check('[O4] 4 места: resize по време на прибирането при новото раздаване', async () => {
    const players = [await peer('A4'), await peer('B4'), await peer('C4', { mobile: true }), await peer('D4')]
    await scenario('O4', players, { disturb: { at: 'newdeal', targets: (all) => all, apply: (p) => toggleHeight(p, p.page.viewportSize()!.width < 500 ? 844 : 900, p.page.viewportSize()!.width < 500 ? 780 : 860) } })
    await closeAll()
  })

  await check('[O5] 3 места: презареждане (remount) по време на прибиране', async () => {
    const players = [await peer('A5'), await peer('B5'), await peer('C5')]
    await scenario('O5', players, { disturb: { at: 'fold', targets: (all, actor) => [all.find((p) => p !== actor)!], apply: async (p) => {
      await p.page.reload({ waitUntil: 'domcontentloaded' })
      await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    } } })
    await closeAll()
  })

  await check('[O6] 2 места: прекъсната WS връзка (reconnect) по време на прибиране', async () => {
    const players = [await peer('A6'), await peer('B6')]
    await scenario('O6', players, { look: true, disturb: { at: 'fold', targets: (all) => all, apply: async (p) => {
      const before = await ev<number>(p, '__w.sockets.length')
      await ev(p, '__w.sockets.forEach((s) => { if (s.readyState === 1) s.close() })')
      await wait(`${p.tag} нова WS връзка`, async () => await ev<boolean>(p, `__w.sockets.length > ${before} && __w.sockets.at(-1).readyState === 1`), 20_000)
    } } })
    await closeAll()
  })

  await check('[O7] наблюдател: resize при зрителя по време на прибиране; без лица', async () => {
    const players = [await peer('A7'), await peer('B7')]
    const viewer = await peer('V7', { vip: true })
    await scenario('O7', players, { look: true, spectator: viewer, disturb: { at: 'fold', targets: (all) => [all.at(-1)!], apply: (p) => toggleHeight(p, 900, 860) } })
    await closeAll()
  })

  await check('[O9] отсъстващ играч: 2 поредни раздавания без карти на мястото му, завръщане с нормални карти; чипове и банка', async () => {
    const players = [await peer('A9'), await peer('B9'), await peer('C9')]
    const viewer = await peer('V9', { vip: true })
    await absentScenario('O9', players, viewer)
    await closeAll()
  })

  await check('[O8] без JS грешки', async () => { assert.deepEqual(allErrors, []) })
} catch (error) {
  failed++
  console.error('  FAIL  setup:', error instanceof Error ? error.stack : error)
} finally {
  await browser.close().catch(() => {})
  await (gateway as { close?: () => Promise<void> }).close?.().catch?.(() => {})
  await (backend as { stop?: () => Promise<void> }).stop?.().catch?.(() => {})
  await (isolated as { cleanup?: () => Promise<void> }).cleanup?.().catch?.(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

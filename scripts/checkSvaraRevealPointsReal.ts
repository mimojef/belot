/**
 * Свара — бройките при доброволно „Покажи картите“ (реален backend/WS/SQLite/Chromium).
 *
 * Маса с 3 играчи: A (desktop), B (mobile), C (desktop) + VIP зрител S (mobile).
 *  [1] Всички други бягат → победителят (A, на тъмно) „Покажи“: значката с бройките
 *      се появява върху показаната ръка при A, B, C и зрителя; стойността =
 *      сървърното handPoints = evaluateSvaraHand(картите) (същата оценка като в двигателя).
 *      Преди решението никой друг не получава карти/бройки.
 *  [2] При следващото раздаване не остава значка.
 *  [3] Победител (B, погледнал предварително) — „Покажи“: значката и при него (mobile).
 *  [4] „Скрий картите“: никой друг не получава карти/бройки; няма значка никъде.
 *  [5] Нормално сравняване (A и B, C бяга): две значки = comparisonPoints при всички.
 *  [6] Без грешки в страниците.
 *
 *   npx tsx scripts/checkSvaraRevealPointsReal.ts
 * Изисква dist и server/dist.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'
import { evaluateSvaraHand } from '../server/src/games/svara/engine/svaraHandEvaluation'
import { parseSvaraCardCode } from '../server/src/games/svara/engine/svaraCards'

const root = process.cwd(), host = 'svara-integration.localhost'
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
type Frame = Record<string, any>
type Peer = { name: string; id: string; context: BrowserContext; page: Page; frames: Frame[]; errors: string[] }
let passed = 0, failed = 0
async function check(label: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (error) { failed++; console.log(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1' } })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
// SVARA_E2E_BROWSER_CHANNEL=chrome — инсталираният Chrome, ако няма изтеглени Playwright браузъри.
const browser = await chromium.launch({ headless: true, channel: process.env.SVARA_E2E_BROWSER_CHANNEL || undefined, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }

async function addPeer(name: string, viewport: { width: number; height: number }, vip = false): Promise<Peer> {
  const email = `svara-reveal-${randomUUID()}@example.test`
  const r = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraReveal1!', displayName: `${name}${randomUUID().slice(0, 6)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(r.status, 200)
  const body = await r.json() as any
  const cookie = r.headers.getSetCookie()[0]!.split(';')[0]!, id = body.session.profile.profileId as string
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 100000').run(id))
  if (vip) {
    const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
  }
  const mobile = viewport.width < 600
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript('globalThis.__name = (t) => t; globalThis.__sockets = []; const N = WebSocket; globalThis.WebSocket = new Proxy(N, { construct(t, a) { const s = new t(...a); globalThis.__sockets.push(s); return s } });')
  const page = await context.newPage()
  const peer: Peer = { name, id, context, page, frames: [], errors: [] }
  page.on('pageerror', (e) => peer.errors.push(e.message))
  page.on('websocket', (s) => s.on('framereceived', ({ payload }) => { try { peer.frames.push(JSON.parse(String(payload))) } catch {} }))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await wait(`${name} connected`, () => peer.frames.some((f) => f.type === 'connected'), 15_000)
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await pause(800)
  return peer
}
async function send(p: Peer, frame: Record<string, unknown>) {
  await p.page.evaluate((f) => { const s = (globalThis as any).__sockets.filter((x: WebSocket) => x.readyState === 1); s[s.length - 1].send(JSON.stringify(f)) }, frame)
}
async function request(p: Peer, frame: Record<string, unknown>) {
  const requestId = randomUUID(), off = p.frames.length
  await send(p, { ...frame, requestId })
  await wait(`${p.name} ${String(frame.type)}`, () => p.frames.slice(off).some((f) => f.requestId === requestId || f.type === 'svara_lobby_error'), 8_000)
  const reply = p.frames.slice(off).find((f) => f.requestId === requestId || f.type === 'svara_lobby_error')!
  assert.notEqual(reply.type, 'svara_lobby_error', `${p.name}: ${reply.code}`)
  return reply
}
/** Snapshot-ите, които peer е получил (играч — svara_match_snapshot; зрител — svara_spectator_update.snapshot). */
const snaps = (p: Peer, m: string) => p.frames.flatMap((f) => f.type === 'svara_match_snapshot' && f.matchId === m ? [f] : f.type === 'svara_spectator_update' && f.matchId === m ? [f.snapshot] : [])
const lastSnap = (p: Peer, m: string) => snaps(p, m).at(-1)
async function command(p: Peer, m: string, cmd: Record<string, unknown>) {
  const s = lastSnap(p, m)
  await send(p, { type: 'submit_svara_command', matchId: m, commandId: randomUUID(), expectedRevision: s.revision, command: cmd })
}
const bettingRound = (s: any) => s?.round && (s.round.kind === 'ordinary' || s.round.kind === 'svara') && !s.round.dealing ? s.round : null

/**
 * Играе раздаването: `folders` бягат при свой ред; останалите залагат минимално
 * (погледнат при нужда). `lookFirst` поглежда преди първото си действие.
 * Връща първия кръг след залагането (reveal-choice или showdown-display).
 */
async function playRound(players: Peer[], m: string, folders: Set<Peer>, lookFirst: Peer | null): Promise<any> {
  const looked = new Set<Peer>()
  const startRev = lastSnap(players[0]!, m).revision
  for (let step = 0; step < 40; step++) {
    let actor: Peer | null = null, snap: any = null, end: any = null
    await wait('ход или край', () => {
      for (const p of players) {
        const s = lastSnap(p, m)
        if (s.revision < startRev) continue
        if (s.round && (s.round.kind === 'reveal-choice' || s.round.kind === 'showdown-display')) { end = s; return true }
        if (bettingRound(s) && s.you?.betting?.canAct) { actor = p; snap = s; return true }
      }
      return false
    }, 30_000)
    if (end) return end
    const b = snap.you.betting
    const rev = snap.revision
    if (actor === lookFirst && !looked.has(actor!) && !snap.you.looked) {
      looked.add(actor!)
      await command(actor!, m, { type: 'look' })
      await wait('look', () => lastSnap(actor!, m).revision > rev, 10_000)
      continue
    }
    let action: Record<string, unknown>
    if (folders.has(actor!)) action = { kind: 'fold' }
    else if (b.lookRequired) { await command(actor!, m, { type: 'look' }); await wait('look', () => lastSnap(actor!, m).revision > rev, 10_000); continue }
    else if (b.call !== null) action = { kind: 'call' }
    else if (b.bet) action = { kind: 'bet', total: b.bet.min }
    else if (b.blindBet) action = { kind: 'blind-bet', total: b.blindBet.min }
    else if (b.noBet) action = { kind: 'no-bet' }
    else action = { kind: 'fold' }
    await command(actor!, m, { type: 'act', action })
    await wait('applied', () => lastSnap(actor!, m).revision > rev, 10_000)
  }
  throw new Error('раздаването не приключи')
}

/** Видимите значки с бройки в сцената (стойност, непрозрачност, в екрана ли е). */
async function badges(p: Peer) {
  return p.page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-svara-compare-points]')).map((el) => {
    const r = el.getBoundingClientRect()
    return { points: Number(el.dataset.svaraComparePoints), text: el.textContent, opacity: Number(getComputedStyle(el).opacity),
      inView: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }
  }))
}
async function expectBadges(p: Peer, expected: number[]) {
  const want = [...expected].sort((x, y) => x - y)
  await wait(`${p.name} значки ${want}`, async () => {
    const list = (await badges(p)).filter((b) => b.opacity > 0.95)
    return JSON.stringify(list.map((b) => b.points).sort((x, y) => x - y)) === JSON.stringify(want)
  }, 6_000)
  for (const b of await badges(p)) {
    assert.equal(b.text, String(b.points), `${p.name}: текст`)
    assert(b.inView, `${p.name}: значката е извън екрана`)
  }
}
/** Никой друг освен победителя не е получил карти/бройки за този кръг преди/без „Покажи“. */
function assertNoLeak(peers: Peer[], m: string, roundId: string, allowRevealed: boolean) {
  for (const p of peers) for (const s of snaps(p, m)) {
    const r = s.round
    if (!r || r.roundId !== roundId) continue
    if (r.decision === 'revealed' && allowRevealed) continue
    assert.equal(r.cards, null, `${p.name}: карти преди/без „Покажи“`)
    assert.equal(r.handPoints, null, `${p.name}: бройки преди/без „Покажи“`)
  }
}
async function nextDeal(players: Peer[], m: string, afterRound: string) {
  await wait('следващо раздаване', () => players.every((p) => { const r = bettingRound(lastSnap(p, m)); return !!r && r.roundId !== afterRound }), 30_000)
}

try {
  const a = await addPeer('A', DESKTOP), b = await addPeer('B', MOBILE), c = await addPeer('C', DESKTOP)
  const s = await addPeer('S', MOBILE, true)
  const created = await request(a, { type: 'create_svara_table', capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
  const m = created.table.matchId as string
  await request(b, { type: 'join_svara_table', matchId: m })
  await request(c, { type: 'join_svara_table', matchId: m })
  for (const p of [a, b, c]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  const players = [a, b, c]
  await wait('първо раздаване', () => !!bettingRound(lastSnap(a, m)), 30_000)
  await s.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
  await s.page.locator(`[data-svara-watch-match="${m}"]`).click({ timeout: 10_000 })
  await s.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })

  let revealRound = ''
  await check('[1] всички бягат → A (на тъмно) „Покажи“ → значката с бройките при A, B, C и зрителя (desktop + mobile)', async () => {
    const end = await playRound(players, m, new Set([b, c]), null)
    assert.equal(end.round.kind, 'reveal-choice'); assert.equal(end.round.winnerId, a.id)
    revealRound = end.round.roundId
    await wait('A вижда избора', () => lastSnap(a, m).round?.kind === 'reveal-choice' && lastSnap(a, m).round.decision === 'pending', 5_000)
    await command(a, m, { type: 'reveal-cards' })
    await wait('revealed при всички', () => [a, b, c, s].every((p) => lastSnap(p, m)?.round?.roundId === revealRound && lastSnap(p, m).round.decision === 'revealed'), 5_000)
    const r = lastSnap(b, m).round
    const expected = evaluateSvaraHand(r.cards.map(parseSvaraCardCode)).points
    assert.equal(r.handPoints, expected, 'сървърното handPoints ≠ оценката на двигателя')
    for (const p of [a, b, c, s]) assert.equal(lastSnap(p, m).round.handPoints, expected, `${p.name}: различни бройки`)
    await Promise.all([a, b, c, s].map((p) => expectBadges(p, [expected])))
    assertNoLeak([b, c, s], m, revealRound, true)
  })

  await check('[2] следващото раздаване — без стара значка', async () => {
    await nextDeal(players, m, revealRound)
    await pause(1500)
    for (const p of [a, b, c, s]) assert.equal((await badges(p)).length, 0, `${p.name}: остана значка`)
  })

  await check('[3] B поглежда, другите бягат → „Покажи“ → значката и при победителя (mobile), и при другите', async () => {
    const end = await playRound(players, m, new Set([a, c]), b)
    assert.equal(end.round.kind, 'reveal-choice'); assert.equal(end.round.winnerId, b.id)
    const roundId = end.round.roundId
    await wait('B вижда избора', () => lastSnap(b, m).round?.kind === 'reveal-choice', 5_000)
    await command(b, m, { type: 'reveal-cards' })
    await wait('revealed', () => [a, b, c, s].every((p) => lastSnap(p, m)?.round?.roundId === roundId && lastSnap(p, m).round.decision === 'revealed'), 5_000)
    const r = lastSnap(a, m).round
    const expected = evaluateSvaraHand(r.cards.map(parseSvaraCardCode)).points
    assert.equal(r.handPoints, expected)
    await Promise.all([b, a, c, s].map((p) => expectBadges(p, [expected])))
    assertNoLeak([a, c, s], m, roundId, true)
    await nextDeal(players, m, roundId)
    await pause(1500)
    for (const p of [a, b, c, s]) assert.equal((await badges(p)).length, 0, `${p.name}: остана значка`)
  })

  await check('[4] „Скрий картите“ → никой друг не получава карти/бройки; няма значка никъде', async () => {
    const end = await playRound(players, m, new Set([a, b]), null)
    assert.equal(end.round.kind, 'reveal-choice'); assert.equal(end.round.winnerId, c.id)
    const roundId = end.round.roundId
    await wait('C вижда избора', () => lastSnap(c, m).round?.kind === 'reveal-choice', 5_000)
    await command(c, m, { type: 'hide-cards' })
    const until = Date.now() + 1500
    while (Date.now() < until) {
      for (const p of [a, b, c, s]) assert.equal((await badges(p)).length, 0, `${p.name}: значка при „Скрий“`)
      await pause(150)
    }
    await nextDeal(players, m, roundId)
    assertNoLeak([a, b, s], m, roundId, false)
    for (const p of [a, b, s]) assert(!snaps(p, m).some((x) => x.round?.roundId === roundId && x.round.decision === 'revealed'), `${p.name}: revealed при „Скрий“`)
  })

  await check('[5] нормално сравняване (A и B, C бяга) → две значки = comparisonPoints при всички', async () => {
    const end = await playRound(players, m, new Set([c]), null)
    assert.equal(end.round.kind, 'showdown-display', `кръг ${end.round.kind}`)
    const roundId = end.round.roundId
    await wait('сравняване при всички', () => [a, b, c, s].every((p) => lastSnap(p, m)?.round?.roundId === roundId), 5_000)
    const r = lastSnap(c, m).round
    const expected = r.comparedPlayers.map((id: string) => r.comparisonPoints[id] as number)
    for (const id of r.comparedPlayers) assert.equal(r.comparisonPoints[id], evaluateSvaraHand(r.cards[id].map(parseSvaraCardCode)).points)
    await Promise.all([a, b, c, s].map((p) => expectBadges(p, expected)))
  })

  await check('[6] без грешки в страниците', async () => {
    for (const p of [a, b, c, s]) assert.deepEqual(p.errors, [], p.name)
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

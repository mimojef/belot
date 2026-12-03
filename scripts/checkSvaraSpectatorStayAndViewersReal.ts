/**
 * Свара — „Гледай“ остава стабилно + индикатор за зрители (реален backend/WS/SQLite/Chromium).
 *
 *  [1] Без зрители участниците нямат индикатор.
 *  [2] Зрител (VIP) гледа → участниците (създател — desktop, присъединил се — mobile)
 *      виждат иконата горе вдясно на масата; зрителят — не.
 *  [3] Натискане → списък с гледащите; втори зрител (mobile) → списъкът се обновява.
 *  [4] Нормални ходове на живо → зрителят остава и получава обновявания.
 *  [5] Несвързан пълен render на лобито при зрителя (заявка за приятелство) →
 *      контролерът на Свара се монтира наново, но гледането продължава
 *      (без връщане в списъка, без svara_spectator_ended, следващите ходове идват).
 *  [6] Зрител натиска „Назад“ → излиза (left); списъкът при участниците се обновява.
 *  [7] Мачът приключва → зрителят излиза (finished); индикаторът при участника изчезва.
 *
 *   npx tsx scripts/checkSvaraSpectatorStayAndViewersReal.ts [--only-stay]
 *   --only-stay — само [4]/[5] (за сравнение с версия без индикатора).
 * Изисква dist и server/dist.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const ONLY_STAY = process.argv.includes('--only-stay')
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
type Frame = Record<string, any>
type Peer = { name: string; id: string; cookie: string; displayName: string; context: BrowserContext; page: Page; frames: Frame[]; errors: string[] }
let passed = 0, failed = 0
async function check(label: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (error) { failed++; console.log(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { SVARA_PAID_MATCHES_ENABLED: '1' } })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 420, height: 900 }

async function addPeer(name: string, viewport: { width: number; height: number }, vip = false): Promise<Peer> {
  const email = `svara-spec-${randomUUID()}@example.test`
  const displayName = `${name}${randomUUID().slice(0, 6)}`
  const r = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraSpec1!', displayName, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(r.status, 200)
  const body = await r.json() as any
  const cookie = r.headers.getSetCookie()[0]!.split(';')[0]!, id = body.session.profile.profileId as string
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 100000').run(id))
  if (vip) {
    const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until').run(id, until))
  }
  const context = await browser.newContext({ viewport, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript('globalThis.__name = (t) => t; globalThis.__sockets = []; const N = WebSocket; globalThis.WebSocket = new Proxy(N, { construct(t, a) { const s = new t(...a); globalThis.__sockets.push(s); return s } });')
  const page = await context.newPage()
  const peer: Peer = { name, id, cookie, displayName, context, page, frames: [], errors: [] }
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
const lastSnap = (p: Peer, m: string) => [...p.frames].reverse().find((f) => f.type === 'svara_match_snapshot' && f.matchId === m)
/** Ход на играча на ход (на тъмно / „Плати“), изчаква новата ревизия. */
async function act(players: Peer[], m: string) {
  let actor: Peer | null = null, snap: any = null
  await wait('turn', () => {
    for (const p of players) {
      const s = lastSnap(p, m), r = s?.round
      if (s?.you?.betting?.canAct && r && (r.kind === 'ordinary' || r.kind === 'svara') && !r.dealing) { actor = p; snap = s; return true }
    }
    return false
  }, 30_000)
  const b = snap.you.betting
  const action = b.blindBet ? { kind: 'blind-bet', total: b.blindBet.min } : b.call !== null ? { kind: 'call' } : { kind: 'fold' }
  await send(actor!, { type: 'submit_svara_command', matchId: m, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'act', action } })
  await wait('applied', () => (lastSnap(players[0]!, m)?.revision ?? 0) > snap.revision, 10_000)
}
const spectatorBar = (p: Peer) => p.page.locator('[data-svara-spectator-bar="1"]')
const toggle = (p: Peer) => p.page.locator('[data-svara-spectator-viewers-toggle="1"]')
const rows = (p: Peer) => p.page.locator('[data-svara-spectator-viewer-row="1"]')
const ended = (p: Peer) => p.frames.filter((f) => f.type === 'svara_spectator_ended')
const updates = (p: Peer, m: string) => p.frames.filter((f) => f.type === 'svara_spectator_update' && f.matchId === m).length
async function watch(p: Peer, m: string) {
  await p.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
  await p.page.locator(`[data-svara-watch-match="${m}"]`).click({ timeout: 10_000 })
  await spectatorBar(p).waitFor({ timeout: 10_000 })
}

try {
  const a = await addPeer('A', DESKTOP), b = await addPeer('B', MOBILE)
  const s1 = await addPeer('S', DESKTOP, true), s2 = await addPeer('T', MOBILE, true)
  const created = await request(a, { type: 'create_svara_table', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
  const m = created.table.matchId as string
  await request(b, { type: 'join_svara_table', matchId: m })
  for (const p of [a, b]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })

  if (!ONLY_STAY) await check('[1] без зрители участниците нямат индикатор', async () => {
    await pause(800)
    assert.equal(await toggle(a).count(), 0); assert.equal(await toggle(b).count(), 0)
  })

  await watch(s1, m)
  if (!ONLY_STAY) {
    await check('[2] зрител гледа → иконата при създателя (desktop) и присъединилия се (mobile), горе вдясно на масата; зрителят я няма', async () => {
      for (const p of [a, b]) {
        await toggle(p).waitFor({ timeout: 10_000 })
        const icon = await toggle(p).boundingBox(), felt = await p.page.locator('[data-svara-felt="1"]').boundingBox(), bar = await p.page.locator('[data-svara-top-bar="1"]').boundingBox()
        assert(icon && felt && bar, 'липсва геометрия')
        assert(icon.x + icon.width <= felt.x + felt.width + 1 && icon.x + icon.width >= felt.x + felt.width - 20, `${p.name}: не е вдясно`)
        assert(icon.y >= bar.y + bar.height - 1 && icon.y <= felt.y + 20, `${p.name}: не е горе под лентата`)
        assert.equal(await p.page.locator('[data-svara-spectator-viewers-toggle] img').getAttribute('src'), '/images/belot/belot-spectator-viewer.webp')
      }
      assert.equal(await toggle(s1).count(), 0)
    })
    await check('[3] натискане → списък с гледащите; втори зрител → списъкът се обновява (desktop + mobile)', async () => {
      await toggle(a).click(); await toggle(b).click()
      for (const p of [a, b]) {
        await wait(`${p.name} 1 ред`, async () => await rows(p).count() === 1, 5_000)
        assert.match(await rows(p).first().innerText(), new RegExp(`${s1.displayName} гледа вашата игра`))
      }
      await watch(s2, m)
      for (const p of [a, b]) await wait(`${p.name} 2 реда`, async () => await rows(p).count() === 2, 8_000)
      const text = await p_text(a)
      assert(text.includes(s1.displayName) && text.includes(s2.displayName), text)
      // Клик извън списъка го затваря; иконата остава.
      await a.page.locator('[data-svara-spectator-viewers-backdrop="1"]').click({ position: { x: 5, y: 400 } })
      await wait('затворен', async () => await rows(a).count() === 0, 3_000)
      assert.equal(await toggle(a).count(), 1)
    })
  }

  await check('[4] нормални ходове на живо → зрителят остава и получава обновявания', async () => {
    const before = updates(s1, m)
    await act([a, b], m); await act([a, b], m)
    await pause(800)
    assert(updates(s1, m) > before, 'няма обновявания')
    assert.equal(await spectatorBar(s1).count(), 1, 'зрителят не е на масата')
    assert.equal(ended(s1).length, 0, JSON.stringify(ended(s1)))
  })

  await check('[5] несвързан пълен render (заявка за приятелство) → remount, но гледането продължава', async () => {
    await s1.page.evaluate(() => { (document.querySelector('[data-svara-lobby-mount="1"]') as any).__marker = 1 })
    const r = await fetch(`${api}/api/friends/request`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: a.cookie }, body: JSON.stringify({ profileId: s1.id }) })
    assert(r.ok, `friend request ${r.status}`)
    await wait('friend_request_received', () => s1.frames.some((f) => f.type === 'friend_request_received'), 5_000)
    await pause(1500)
    const remounted = await s1.page.evaluate(() => (document.querySelector('[data-svara-lobby-mount="1"]') as any)?.__marker !== 1)
    assert(remounted, 'контролерът не беше монтиран наново (тригерът не сработи)')
    assert.equal(ended(s1).length, 0, `svara_spectator_ended: ${JSON.stringify(ended(s1))}`)
    assert.equal(await spectatorBar(s1).count(), 1, 'зрителят е върнат в списъка с масите')
    assert.equal(await s1.page.locator(`[data-svara-watch-match="${m}"]`).count(), 0, 'показва се списъкът')
    const before = updates(s1, m)
    await act([a, b], m)
    await wait('обновяване след remount', () => updates(s1, m) > before, 8_000)
    await pause(500)
    assert.equal(await spectatorBar(s1).count(), 1)
    const rev = await s1.page.locator('[data-svara-diagnostics]').innerText()
    assert.match(rev, new RegExp(`rev ${lastSnap(a, m).revision}`), `изгледът не следва мача: ${rev}`)
    if (!ONLY_STAY) { await toggle(a).click(); await wait('A все още вижда 2', async () => await rows(a).count() === 2, 5_000); await toggle(a).click() }
  })

  if (!ONLY_STAY) {
    await check('[6] зрител натиска „Назад“ → излиза (left); списъкът при участниците се обновява', async () => {
      await s2.page.locator('[data-svara-table-leave="1"]').click()
      await spectatorBar(s2).waitFor({ state: 'detached', timeout: 10_000 })
      // Списъкът при B е отворен от [3] — остава отворен и се обновява на живо.
      if (await rows(b).count() === 0) await toggle(b).click()
      await wait('B 1 ред', async () => await rows(b).count() === 1, 8_000)
      assert.match(await rows(b).first().innerText(), new RegExp(s1.displayName))
      assert.equal(await spectatorBar(s1).count(), 1, 'другият зрител също излезе')
    })
    await check('[7] мачът приключва → зрителят излиза (finished); индикаторът изчезва', async () => {
      const snap = lastSnap(a, m)
      await send(a, { type: 'submit_svara_command', matchId: m, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'exit' } })
      await wait('finished', () => ended(s1).some((f) => f.reason === 'finished'), 20_000)
      await wait('без индикатор', async () => await toggle(b).count() === 0, 8_000)
    })
    await check('без грешки в страниците', async () => {
      for (const p of [a, b, s1, s2]) assert.deepEqual(p.errors, [], p.name)
    })
  }
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
}
async function p_text(p: Peer) { return (await rows(p).allInnerTexts()).join(' | ') }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

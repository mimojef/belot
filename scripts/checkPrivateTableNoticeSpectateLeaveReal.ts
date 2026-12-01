/**
 * checkPrivateTableNoticeSpectateLeaveReal.ts — известието „създаде маса“ при
 * НАБЛЮДЕНИЕ, при ИЗЛИЗАНЕ от игра/наблюдение и при СМЯНА на настройката
 * „Известия за частни маси по време на игра“ по време на игра (Белот, „Свара“,
 * „Не се сърди човече“). Реален Chromium, реален компилиран клиент, изолиран
 * backend и база (svaraRealIntegrationHarness). Позиционирането е проверено в
 * checkPrivateTableNoticeInGameReal.ts — тук само логиката (desktop).
 *
 * За всяка игра (започнал мач Б+Е):
 *  [v1] скриване: видимо известие → „Гледай“ → изчезва; ново по време на
 *       наблюдението — не се показва
 *  [v2] скриване: изход от наблюдението → новото известие се показва (лоби, „Виж“)
 *  [v3] позволени: видимо известие → „Гледай“ → компактната лента горе
 *  [v4] позволени: изход от наблюдението докато лентата е видима → обратно
 *       голямото известие с „Виж“
 *  [c1] по време на наблюдение: „Изключи в игра“ → лентата изчезва, ново не се показва
 *  [c2] настройката включена от друг таб → новото известие се показва (лента)
 *  [c3] настройката изключена от друг таб, докато лентата е видима → изчезва
 *  [p1] участник (скриване) напуска играта → новото известие се показва (лоби)
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkPrivateTableNoticeSpectateLeaveReal.ts [--skip-build]
 *   ONLY=belot|svara|ludo
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const GAMES = (process.env.ONLY ?? 'belot,svara,ludo').split(',') as Array<'belot' | 'svara' | 'ludo'>
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1200) : String(error)}`) }
}

console.log('\ncheckPrivateTableNoticeSpectateLeaveReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], received: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) { const s = new target(...args); W.sockets.push(s);
  s.addEventListener('message', (e) => { try { const f = JSON.parse(e.data); if (/svara_|ludo_|private_room|room_snapshot|belot_spectat|^error$/.test(f.type)) W.received.push(f); } catch {} }); return s; } });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { BELOT_SPECTATOR_ENABLED: '1' } })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
async function peer(tag: string, path: string, opts: { setting?: 'hide' | 'allow'; vip?: boolean; role?: string } = {}): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `nsl-${tag}-${randomUUID()}@example.test`
  const r = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'Notice1!x', displayName: `S${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(r.status, 200, await r.clone().text())
  const id = (await r.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (opts.role) db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(opts.role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (opts.vip) db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')))
  const cookie = r.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  // Настройката се задава САМО при първото зареждане (иначе init скриптът би я върнал при всяка нова страница в контекста).
  if (opts.setting) await context.addInitScript(`try { if (!sessionStorage.getItem('__set')) { sessionStorage.setItem('__set', '1'); localStorage.setItem('pika.privateRoomInGameNotificationsEnabled', '${opts.setting === 'hide' ? 'false' : 'true'}') } } catch {}`)
  const page = await context.newPage()
  const p: Peer = { id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const send = (p: Peer, message: unknown) => ev(p, `__sendLive(${JSON.stringify(message)})`)
const received = <T>(p: Peer, type: string) => ev<T[]>(p, `__w.received.filter((m) => m.type === ${JSON.stringify(type)})`)
const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
const stake = rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount
const CARD = '.private-room-created-card'
const IN_GAME = (game: string) => `${CARD}[data-private-room-created-in-game="${game}"]`
const LOBBY_CARD = `${CARD}:not([data-private-room-created-in-game])`
const cleanup: Peer[] = []

async function createNotice(): Promise<void> {
  const c = await peer('c', '/lobby'); cleanup.push(c)
  await send(c, { type: 'create_private_room', stake, isLocked: false, waitMinutes: 5, manualStart: true, humanTurnTimeoutMs: 15000, invitePartner: false })
}
async function expectNone(p: Peer, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 400) { assert.equal(await p.page.locator(CARD).count(), 0, `известие след ${t} ms`); await p.page.waitForTimeout(400) }
}
const visible = (p: Peer, sel: string, timeout = 8_000) => p.page.locator(sel).waitFor({ timeout })
const gone = (p: Peer, timeout = 1_500) => p.page.locator(CARD).waitFor({ state: 'detached', timeout })
async function inView(p: Peer, sel: string): Promise<void> {
  await p.page.waitForFunction((s) => [...document.querySelectorAll(s)].some((el) => el.getBoundingClientRect().width > 0), sel, { timeout: 20_000 })
}

type Match = { id: string; player: Peer; inGame: string }
/** Започнал мач (Б + Е); Б е с „скриване“ (за [p1]). */
async function startMatch(game: 'belot' | 'svara' | 'ludo'): Promise<Match> {
  if (game === 'belot') {
    const b = await peer('b', '/lobby', { setting: 'hide' }); const e = await peer('e', '/lobby'); cleanup.push(b, e)
    await send(b, { type: 'create_private_room', stake, isLocked: false, waitMinutes: 5, manualStart: true, humanTurnTimeoutMs: 15000, invitePartner: false })
    await wait('белот маса', async () => (await received(b, 'private_room_updated')).length > 0, 10_000)
    const prId = (await received<{ room: { id: string } }>(b, 'private_room_updated')).at(-1)!.room.id
    await send(e, { type: 'join_private_room', privateRoomId: prId, team: 'B', slotIndex: 0 })
    await b.page.waitForTimeout(600)
    await send(b, { type: 'add_bot_to_private_room_team', team: 'A' })
    await send(e, { type: 'add_bot_to_private_room_team', team: 'B' })
    await b.page.waitForTimeout(600)
    await send(b, { type: 'start_private_room' })
    await wait('room_snapshot', async () => (await received(b, 'room_snapshot')).length > 0, 15_000)
    const roomId = (await received<{ roomId: string }>(b, 'room_snapshot')).at(-1)!.roomId
    return { id: roomId, player: b, inGame: '[data-active-room-score-hud] *' }
  }
  if (game === 'ludo') {
    const b = await peer('b', '/games/ludo', { setting: 'hide' }); const e = await peer('e', '/games/ludo'); cleanup.push(b, e)
    await send(b, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: false })
    await wait('стая', async () => (await received(b, 'ludo_room_updated')).length > 0, 10_000)
    const roomId = (await received<{ room: { id: string } }>(b, 'ludo_room_updated')).at(-1)!.room.id
    await send(e, { type: 'join_ludo_room', ludoRoomId: roomId })
    await wait('старт', async () => (await received(b, 'ludo_game_started')).length > 0, 15_000)
    return { id: (await received<{ snapshot: { matchId: string } }>(b, 'ludo_game_started')).at(-1)!.snapshot.matchId, player: b, inGame: '[data-ludo-screen="1"]' }
  }
  const b = await peer('b', '/games/svara', { setting: 'hide' }); const e = await peer('e', '/games/svara'); cleanup.push(b, e)
  await b.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
  await b.page.locator('[data-svara-create-open]').first().click()
  const form = '[data-svara-create-form]'
  await b.page.locator(`${form} [name="capacity"]`).selectOption('2')
  await b.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
  await b.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
  await b.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
  const matchId = (await received<{ table: { matchId: string } }>(b, 'svara_table_updated')).at(-1)!.table.matchId
  await e.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
  await e.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
  await b.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  await b.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  return { id: matchId, player: b, inGame: '[data-svara-table="1"]' }
}

/** Наблюдател: страницата на играта; „Гледай“; изход. */
function viewerOps(game: 'belot' | 'svara' | 'ludo', match: Match) {
  return {
    path: game === 'belot' ? '/lobby' : `/games/${game}`,
    async ready(v: Peer) {
      if (game === 'svara') await v.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
      if (game === 'ludo') await v.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 15_000 })
    },
    async watch(v: Peer) {
      if (game === 'belot') {
        // „Гледай“ на Белот — същото съобщение като бутона (списъкът „Частни маси“ няма собствен адрес).
        await send(v, { type: 'watch_belot_room', roomId: match.id })
        await inView(v, '[data-active-room-score-hud] *')
        return
      }
      if (game === 'svara') {
        await v.page.locator('[data-svara-lifecycle-tab="playing"]').first().click()
        await v.page.locator(`[data-svara-watch-match="${match.id}"]`).click({ timeout: 10_000 })
        await v.page.locator('[data-svara-spectator-bar="1"]').waitFor({ timeout: 10_000 })
        return
      }
      await v.page.locator('[data-ludo-lifecycle-tab="playing"]').first().click()
      await v.page.locator(`[data-ludo-watch-match="${match.id}"]`).click({ timeout: 10_000 })
      await v.page.locator('[data-ludo-screen="1"]').waitFor({ timeout: 10_000 })
    },
    async exit(v: Peer) {
      if (game === 'belot') {
        await v.page.locator('[data-active-room-leave-button="1"]').click()
        await v.page.waitForFunction(() => ![...document.querySelectorAll('[data-active-room-score-hud] *')].some((el) => el.getBoundingClientRect().width > 0), undefined, { timeout: 10_000 })
        return
      }
      if (game === 'svara') {
        await v.page.locator('[data-svara-table-leave]').click()
        await v.page.locator('[data-svara-spectator-bar="1"]').waitFor({ state: 'detached', timeout: 10_000 })
        return
      }
      await v.page.locator('[data-ludo-exit-button]').click()
      await v.page.locator('[data-ludo-exit-confirm-submit]').click({ timeout: 1_500 }).catch(() => {})
      await v.page.locator('[data-ludo-screen="1"]').waitFor({ state: 'detached', timeout: 10_000 })
    },
  }
}

async function participantLeave(game: 'belot' | 'svara' | 'ludo', b: Peer): Promise<void> {
  if (process.env.SHOT_DIR) await b.page.screenshot({ path: join(process.env.SHOT_DIR, `leave-${game}.png`) })
  if (game === 'belot') {
    await b.page.locator('[data-bot-takeover-dismiss]').click({ timeout: 1_000 }).catch(() => {})
    await b.page.locator('[data-active-room-leave-button="1"]').click()
    await b.page.locator('[data-active-room-leave-confirm]').click({ timeout: 5_000 })
    await b.page.waitForFunction(() => ![...document.querySelectorAll('[data-active-room-score-hud] *')].some((el) => el.getBoundingClientRect().width > 0), undefined, { timeout: 15_000 })
    return
  }
  if (game === 'svara') {
    await b.page.locator('[data-svara-table-leave]').click()
    await b.page.locator('[data-svara-exit-confirm]').click({ timeout: 5_000 })
    await b.page.locator('[data-svara-table="1"]').waitFor({ state: 'detached', timeout: 15_000 })
    return
  }
  // Бездействащият участник е поет от робот — прозорецът „Върни се“ закрива долната лента.
  await b.page.locator('[data-ludo-bot-takeover-dismiss]').click({ timeout: 1_000 }).catch(() => {})
  await b.page.locator('[data-ludo-exit-button]').click()
  await b.page.locator('[data-ludo-exit-confirm-submit]').click({ timeout: 5_000 })
  await b.page.locator('[data-ludo-screen="1"]').waitFor({ state: 'detached', timeout: 15_000 })
}

try {
  const admin = await peer('adm', '/games/svara', { role: 'admin' })
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()

  for (const game of GAMES) {
    try {
      const match = await startMatch(game)
      const ops = viewerOps(game, match)
      // „Свара“ свършва „поради отсъствие“, ако никой не действа — играчите действат (само за теста).
      let keepAlive = game === 'svara'
      const players = cleanup.slice(-2)
      void (async () => {
        while (keepAlive) {
          for (const p of players) await p.page.locator('[data-svara-action-button]:visible').first().click({ timeout: 300 }).catch(() => {})
          await new Promise((r) => setTimeout(r, 700))
        }
      })()

      // ── скриване: наблюдение и изход ────────────────────────────────
      const v1 = await peer('v1', ops.path, { setting: 'hide', vip: true }); cleanup.push(v1)
      await ops.ready(v1)
      await createNotice()
      await visible(v1, LOBBY_CARD)
      await check(`[v1] ${game}: скриване — „Гледай“ при видимо известие → изчезва; ново по време на наблюдението не се показва`, async () => {
        await ops.watch(v1)
        await gone(v1)
        await createNotice()
        await expectNone(v1, 3_000)
      })
      await check(`[v2] ${game}: скриване — изход от наблюдението → новото известие се показва (лоби, „Виж“)`, async () => {
        await ops.exit(v1)
        await createNotice()
        await visible(v1, LOBBY_CARD)
        assert.equal(await v1.page.locator('#private-room-created-enter-btn').count(), 1, '„Виж“')
      })

      // ── позволени: наблюдение и изход при видима лента ───────────────
      const v2 = await peer('v2', ops.path, { setting: 'allow', vip: true }); cleanup.push(v2)
      await ops.ready(v2)
      await createNotice()
      await visible(v2, LOBBY_CARD)
      await check(`[v3] ${game}: позволени — „Гледай“ при видимо известие → компактната лента горе`, async () => {
        await ops.watch(v2)
        await visible(v2, IN_GAME(game), 1_500)
        const top = await v2.page.locator(CARD).evaluate((el) => el.getBoundingClientRect().top)
        assert(top <= 70, `лентата е горе (top ${Math.round(top)})`)
      })
      await check(`[v4] ${game}: позволени — изход от наблюдението докато лентата е видима → голямото известие с „Виж“`, async () => {
        if (await v2.page.locator(CARD).count() === 0) { await createNotice(); await visible(v2, IN_GAME(game)) }
        await ops.exit(v2)
        await visible(v2, LOBBY_CARD, 2_000)
        assert.equal(await v2.page.locator('#private-room-created-enter-btn').count(), 1, '„Виж“')
      })

      // ── смяна на настройката по време на наблюдение ─────────────────
      const v3 = await peer('v3', ops.path, { setting: 'allow', vip: true }); cleanup.push(v3)
      await ops.ready(v3)
      await ops.watch(v3)
      await check(`[c1] ${game}: „Изключи в игра“ → лентата изчезва, ново известие не се показва`, async () => {
        await createNotice()
        await visible(v3, IN_GAME(game))
        await v3.page.locator('#private-room-created-disable-in-game-btn').click()
        await gone(v3)
        assert.equal(await ev<string | null>(v3, "localStorage.getItem('pika.privateRoomInGameNotificationsEnabled')"), 'false')
        await createNotice()
        await expectNone(v3, 3_000)
      })
      const tab2 = await v3.context.newPage()
      // Друг таб на същия сайт, без приложението (статичен файл) — само localStorage → събитие storage.
      await tab2.goto(`${origin}/robots.txt`, { waitUntil: 'domcontentloaded' })
      await check(`[c2] ${game}: настройката включена от друг таб → новото известие се показва (лента)`, async () => {
        await tab2.evaluate(() => localStorage.setItem('pika.privateRoomInGameNotificationsEnabled', 'true'))
        await v3.page.waitForTimeout(300)
        await createNotice()
        await visible(v3, IN_GAME(game))
      })
      await check(`[c3] ${game}: настройката изключена от друг таб, докато лентата е видима → изчезва`, async () => {
        if (await v3.page.locator(CARD).count() === 0) { await createNotice(); await visible(v3, IN_GAME(game)) }
        await tab2.evaluate(() => localStorage.setItem('pika.privateRoomInGameNotificationsEnabled', 'false'))
        await gone(v3)
      })

      // ── участник напуска играта ─────────────────────────────────────
      keepAlive = false
      await check(`[p1] ${game}: участник (скриване) напуска играта → новото известие се показва (лоби)`, async () => {
        await inView(match.player, match.inGame)
        await createNotice()
        await expectNone(match.player, 2_000)
        await participantLeave(game, match.player)
        await createNotice()
        await visible(match.player, LOBBY_CARD)
      })
      await check(`[e] ${game}: без JS грешки`, async () => {
        const errors = [match.player, v1, v2, v3].flatMap((p) => p.errors)
        assert.equal(errors.length, 0, errors.join('; '))
      })
    } catch (error) {
      failed++
      console.error(`  FAIL  ${game}: подготовка — ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 600) : String(error)}`)
    } finally {
      for (const p of cleanup.splice(0)) await p.context.close().catch(() => {})
    }
  }
} finally {
  await browser.close().catch(() => {})
  await gateway.close()
  await backend.stop()
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * checkPrivateTableNoticeInGameReal.ts — известието „създаде маса“ и активната
 * игра (Белот, „Свара“, „Не се сърди човече“), реален Chromium, реален
 * компилиран клиент, изолиран backend и база (svaraRealIntegrationHarness).
 *
 * За всяка игра × desktop/mobile × настройка „Известия за частни маси по
 * време на игра“ (скриване / позволени):
 *   получателят Б е в ЧАКАЩА маса; В1 създава маса → известието е видимо
 *   (лоби); В2 създава маса → чака на опашката; Б влиза в игра (старт).
 *
 *  скриване:
 *   [h1] видимото известие изчезва веднага при влизане в игра
 *   [h2] чакащото на опашката НЕ се появява по-късно върху играта
 *   [h3] ново известие по време на игра — не се показва
 *  позволени:
 *   [a1] видимото известие минава към компактната лента за играта
 *   [a2] лентата не застъпва аватари/обяви/действия/контроли на играта
 *   [a3] чакащото на опашката се показва (решение при показване) — пак лентата
 *  и в двата режима:
 *   [s]  игровите анимации (и звуци) продължават, докато известието е видимо/скрито
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkPrivateTableNoticeInGameReal.ts [--skip-build]
 *   ONLY=belot|svara|ludo  VIEWS=desktop,mobile  MODES=hide,allow  SHOT_DIR=…
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
const SHOT_DIR = process.env.SHOT_DIR ?? null
const GAMES = (process.env.ONLY ?? 'belot,svara,ludo').split(',') as Array<'belot' | 'svara' | 'ludo'>
const VIEWS = (process.env.VIEWS ?? 'desktop,mobile').split(',') as Array<'desktop' | 'mobile'>
const MODES = (process.env.MODES ?? 'hide,allow').split(',') as Array<'hide' | 'allow'>
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}

console.log('\ncheckPrivateTableNoticeInGameReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], received: [], plays: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) { const s = new target(...args); W.sockets.push(s);
  s.addEventListener('message', (e) => { try { const f = JSON.parse(e.data); if (/svara_|ludo_|private_room|room_snapshot|^error$/.test(f.type)) W.received.push(f); } catch {} }); return s; } });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
const origPlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function () { W.plays.push({ t: Date.now(), src: String(this.src).split('/').slice(-1)[0] }); return origPlay.call(this); };
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, {})
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { id: string; context: BrowserContext; page: Page; errors: string[] }
const VIEWPORTS = { desktop: { width: 1366, height: 900 }, mobile: { width: 390, height: 844 } }
async function peer(tag: string, path: string, view: 'desktop' | 'mobile' = 'desktop', inGameSetting: 'hide' | 'allow' | null = null, role = 'user'): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `notice-${tag}-${randomUUID()}@example.test`
  const r = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'Notice1!x', displayName: `N${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(r.status, 200, await r.clone().text())
  const id = (await r.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  const cookie = r.headers.getSetCookie()[0]!.split(';')[0]!
  const viewport = VIEWPORTS[view]
  const context = await browser.newContext(view === 'mobile' ? { viewport, hasTouch: true, isMobile: true } : { viewport })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  if (inGameSetting !== null) await context.addInitScript(`try { localStorage.setItem('pika.privateRoomInGameNotificationsEnabled', '${inGameSetting === 'hide' ? 'false' : 'true'}') } catch {}`)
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

/** Нов създател на Белот маса (през WS) — общото известие отива до всички останали. */
async function createNotice(tag: string): Promise<Peer> {
  const c = await peer(tag, '/lobby')
  await send(c, { type: 'create_private_room', stake, isLocked: false, waitMinutes: 5, manualStart: true, humanTurnTimeoutMs: 15000, invitePartner: false })
  return c
}

/** Елементите на играта, които лентата не бива да застъпва. */
const OBSTACLES: Record<'belot' | 'svara' | 'ludo', string> = {
  belot: '[data-active-room-score-hud] *, [data-active-room-seat-anchor] *, [data-active-room-gift-icon]',
  svara: '[data-svara-scene-host], [data-svara-top-bar], [data-svara-action-bar], [data-svara-seat-index]',
  ludo: '[data-ludo-board-frame], [data-ludo-player-panel], [data-ludo-dice-roll-button], [data-ludo-gift-icon]',
}
async function overlap(p: Peer, selector: string): Promise<{ card: number[] | null; hits: string[] }> {
  return p.page.evaluate((sel) => {
    const n = document.querySelector('.private-room-created-card')?.getBoundingClientRect()
    if (!n) return { card: null, hits: [] }
    const hits: string[] = []
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (el.closest('#global-private-room-created-notifications')) continue
      const r = el.getBoundingClientRect()
      if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === 'hidden') continue
      if (r.left < n.right && r.right > n.left && r.top < n.bottom && r.bottom > n.top) {
        hits.push(`${el.tagName.toLowerCase()}[${[...el.attributes].filter((a) => a.name.startsWith('data-')).map((a) => a.name).join(',')}] ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`)
      }
    }
    return { card: [Math.round(n.left), Math.round(n.top), Math.round(n.width), Math.round(n.height)], hits: hits.slice(0, 6) }
  }, selector)
}
/** Работещи игрови анимации (CSS/WAAPI), без тези на самото известие. */
async function runningGameAnimations(p: Peer): Promise<number> {
  return p.page.evaluate(() => document.getAnimations().filter((a) => {
    const target = (a.effect as KeyframeEffect | null)?.target as Element | null
    return a.playState === 'running' && !(target?.closest('#global-private-room-created-notifications'))
  }).length)
}
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }

/** Б в чакаща маса на играта; връща функция „старт“ и селектора на игровия екран. */
async function enterWaiting(game: 'belot' | 'svara' | 'ludo', b: Peer, partners: Peer[]): Promise<{ start: () => Promise<void>; inGame: string }> {
  if (game === 'belot') {
    const e = await peer('be', '/lobby'); partners.push(e)
    await send(b, { type: 'create_private_room', stake, isLocked: false, waitMinutes: 5, manualStart: true, humanTurnTimeoutMs: 15000, invitePartner: false })
    await wait('белот маса', async () => (await received(b, 'private_room_updated')).length > 0, 10_000)
    const roomId = (await received<{ room: { id: string } }>(b, 'private_room_updated')).at(-1)!.room.id
    await send(e, { type: 'join_private_room', privateRoomId: roomId, team: 'B', slotIndex: 0 })
    await b.page.waitForTimeout(600)
    await send(b, { type: 'add_bot_to_private_room_team', team: 'A' })
    await send(e, { type: 'add_bot_to_private_room_team', team: 'B' })
    await b.page.waitForTimeout(600)
    return { start: () => send(b, { type: 'start_private_room' }).then(() => undefined), inGame: '[data-active-room-score-hud] *' }
  }
  if (game === 'ludo') {
    const e = await peer('le', '/games/ludo'); partners.push(e)
    await b.page.waitForSelector('[data-ludo-lobby="1"]', { timeout: 15_000 })
    await send(b, { type: 'create_ludo_room', stake, playerCount: 2, manualStart: true })
    await wait('стая', async () => (await received(b, 'ludo_room_updated')).length > 0, 10_000)
    const roomId = (await received<{ room: { id: string } }>(b, 'ludo_room_updated')).at(-1)!.room.id
    await send(e, { type: 'join_ludo_room', ludoRoomId: roomId })
    await b.page.waitForTimeout(600)
    return { start: () => send(b, { type: 'start_ludo_room' }).then(() => undefined), inGame: '[data-ludo-screen="1"]' }
  }
  const e = await peer('se', '/games/svara'); partners.push(e)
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
  await b.page.waitForTimeout(600)
  return { start: () => b.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 }), inGame: '[data-svara-table="1"]' }
}

try {
  const admin = await peer('adm', '/games/svara', 'desktop', null, 'admin')
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()

  for (const view of VIEWS) {
    for (const game of GAMES) {
      for (const mode of MODES) {
        const tag = `${game}/${view}/${mode === 'hide' ? 'скриване' : 'позволени'}`
        const others: Peer[] = []
        const b = await peer('b', game === 'belot' ? '/lobby' : `/games/${game}`, view, mode)
        try {
          const { start, inGame } = await enterWaiting(game, b, others)
          // В1 -> видимо известие (лоби); В2 -> на опашката.
          others.push(await createNotice('c1'))
          await b.page.locator(CARD).waitFor({ timeout: 8_000 })
          const lobbyVariant = await b.page.locator(`${CARD}[data-private-room-created-in-game]`).count() === 0
          others.push(await createNotice('c2'))
          await b.page.waitForTimeout(400)
          const playsBefore = await ev<number>(b, '__w.plays.length')
          await start()
          await b.page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((el) => el.getBoundingClientRect().width > 0), inGame, { timeout: 20_000 }).catch(async (error) => { console.log('DIAG', JSON.stringify(await ev(b, `({ types: __w.received.slice(-10).map((m) => m.type + ':' + (m.message ?? '')), huds: [...document.querySelectorAll('[data-active-room-score-hud]')].map((e) => { const r = e.getBoundingClientRect(); return [r.width, r.height, getComputedStyle(e).display] }), path: location.pathname })`))); await b.page.screenshot({ path: (process.env.SHOT_DIR ?? '.') + '/belot-fail.png' }); throw error })
          const enteredAt = Date.now()

          if (mode === 'hide') {
            await check(`[h1] ${tag}: видимото известие (лоби: ${lobbyVariant}) изчезва веднага при влизане в игра`, async () => {
              await b.page.locator(CARD).waitFor({ state: 'detached', timeout: 1_500 })
            })
            let maxAnimations = 0
            await check(`[h2] ${tag}: чакащото на опашката не се появява по-късно върху играта`, async () => {
              for (let i = 0; i < 20; i++) {
                assert.equal(await b.page.locator(CARD).count(), 0, `известие след ${Date.now() - enteredAt} ms`)
                maxAnimations = Math.max(maxAnimations, await runningGameAnimations(b))
                await b.page.waitForTimeout(500)
              }
            })
            await check(`[h3] ${tag}: ново известие по време на игра — не се показва`, async () => {
              others.push(await createNotice('c3'))
              for (let i = 0; i < 6; i++) { assert.equal(await b.page.locator(CARD).count(), 0); await b.page.waitForTimeout(500) }
            })
            const plays = (await ev<Array<{ src: string }>>(b, '__w.plays')).slice(playsBefore).filter((p) => !/notification/.test(p.src)).length
            await check(`[s] ${tag}: игровите анимации вървят (макс. ${maxAnimations} едновременно; звуци: ${plays})`, async () => {
              assert(maxAnimations > 0, 'няма работещи игрови анимации')
              if (game === 'svara') assert(plays > 0, 'няма игрови звуци в „Свара“')
            })
          } else {
            let maxAnimations = 0
            await check(`[a1] ${tag}: видимото известие (лоби: ${lobbyVariant}) минава към компактната лента за играта`, async () => {
              await b.page.locator(`${CARD}[data-private-room-created-in-game="${game}"]`).waitFor({ timeout: 1_500 })
              assert.equal(await b.page.locator('#private-room-created-enter-btn').count(), 0, 'без „Виж“ в игра')
              assert.equal(await b.page.locator('#private-room-created-disable-in-game-btn').count(), 1, '„Изключи в игра“')
            })
            await check(`[a2] ${tag}: лентата не застъпва аватари/обяви/действия/контроли`, async () => {
              // Няколко момента (раздаване, ходове): позицията е стабилна спрямо играта.
              for (let i = 0; i < 4; i++) {
                const o = await overlap(b, OBSTACLES[game])
                assert(o.card !== null, 'лентата изчезна преждевременно')
                assert.deepEqual(o.hits, [], `застъпва (лента ${o.card}): ${o.hits.join(' | ')}`)
                maxAnimations = Math.max(maxAnimations, await runningGameAnimations(b))
                await b.page.waitForTimeout(400)
              }
              await shot(b, `notice-${game}-${view}-allow`)
            })
            await check(`[a3] ${tag}: чакащото на опашката се показва след затваряне — пак като лента за играта`, async () => {
              await b.page.locator('#private-room-created-close-btn').click()
              await b.page.locator(`${CARD}[data-private-room-created-in-game="${game}"]`).waitFor({ timeout: 2_000 })
              const o = await overlap(b, OBSTACLES[game])
              assert.deepEqual(o.hits, [], `застъпва: ${o.hits.join(' | ')}`)
              maxAnimations = Math.max(maxAnimations, await runningGameAnimations(b))
              await b.page.waitForTimeout(1_500)
              maxAnimations = Math.max(maxAnimations, await runningGameAnimations(b))
            })
            const plays = (await ev<Array<{ src: string }>>(b, '__w.plays')).slice(playsBefore).filter((p) => !/notification/.test(p.src)).length
            await check(`[s] ${tag}: игровите анимации вървят при видимо известие (макс. ${maxAnimations}; звуци: ${plays})`, async () => {
              assert(maxAnimations > 0, 'няма работещи игрови анимации')
              if (game === 'svara') assert(plays > 0, 'няма игрови звуци в „Свара“')
            })
          }
          await check(`[e] ${tag}: без JS грешки`, async () => { assert.equal(b.errors.length, 0, b.errors.join('; ')) })
        } catch (error) {
          failed++
          console.error(`  FAIL  ${tag}: подготовка — ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 600) : String(error)}`)
        } finally {
          for (const p of [b, ...others]) await p.context.close().catch(() => {})
        }
      }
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

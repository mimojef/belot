/**
 * checkSvaraCommandRecoveryReal.ts — Етап 13.1/13.2: игрова команда с изгубен
 * отговор и остаряла команда (реален Chromium, реален компилиран клиент,
 * изолиран backend и база — svaraRealIntegrationHarness). Само в изолираното
 * копие времето за ход е 10 мин; правилата в repo-то не се пипат.
 *
 *  [C1] командата не стига до сървъра → след reconnect бутоните се освобождават; без повторно изпращане
 *  [C2] командата е приета, отговорът се губи → една команда, едно удържане, бутоните не остават заключени
 *  [C3] закъснял отговор от старата връзка / с чужд commandId не освобождава нова чакаща команда
 *  [C4] остаряла revision → съобщение върху масата (без изместване и прерисуване), изчезва само
 *  [C5] snapshot след отказ не пристига → най-много 3 автоматични заявки; съобщението изчезва
 *  [C6] reconnect по време на раздаването → следващият ход е с активни бутони
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraCommandRecoveryReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

console.log('\ncheckSvaraCommandRecoveryReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Обвивка на WebSocket: „мъртъв“ socket (OPEN, нищо не минава), задържане на
// избрани входящи съобщения, запис на изпратените и умишлено остаряла команда.
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], dead: new Set(), sent: [], holdTypes: null, held: [], staleNext: false, inject: new Map() };
globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args); W.sockets.push(socket);
  const realSend = socket.send.bind(socket);
  socket.send = (data) => {
    let frame = null; try { frame = JSON.parse(data); } catch {}
    if (frame) W.sent.push(frame);
    if (W.dead.has(socket)) return;
    if (frame && frame.type === 'submit_svara_command' && W.staleNext) { W.staleNext = false; frame.expectedRevision -= 1; data = JSON.stringify(frame); }
    realSend(data);
  };
  const listen = socket.addEventListener.bind(socket);
  socket.addEventListener = (type, listener, options) => {
    if (type !== 'message') return listen(type, listener, options);
    const deliver = (ev) => typeof listener === 'function' ? listener.call(socket, ev) : listener.handleEvent(ev);
    W.inject.set(socket, deliver);
    return listen(type, (event) => {
      if (W.dead.has(socket)) return;
      let frame = null; try { frame = JSON.parse(event.data); } catch {}
      if (frame && W.holdTypes && W.holdTypes.includes(frame.type)) { W.held.push(() => deliver(event)); return; }
      deliver(event);
    }, options);
  };
  return socket;
} });
const live = () => W.sockets.findLast((s) => s.readyState === 1 && !W.dead.has(s));
globalThis.__halfOpen = () => { for (const s of W.sockets) if (s.readyState === 1) W.dead.add(s); };
globalThis.__closeLive = () => { for (const s of W.sockets) if (s.readyState === 1 && !W.dead.has(s)) s.close(); };
globalThis.__liveOpen = () => W.sockets.filter((s) => s.readyState === 1 && !W.dead.has(s)).length;
globalThis.__sendLive = (m) => live().send(JSON.stringify(m));
globalThis.__injectLive = (m) => W.inject.get(live())(new MessageEvent('message', { data: JSON.stringify(m) }));
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const REPLIES = `['svara_command_result','svara_command_error','svara_match_snapshot','svara_match_timing','svara_table_updated']`
const STALE_TEXT = 'Играта вече е обновена. Опитай отново.'

const isolated = await createIsolatedSvaraRoot(root)
const deadlinesJs = join(isolated.serverDir, 'dist/games/svara/runtime/svaraDeadlines.js')
const deadlinesSource = await readFile(deadlinesJs, 'utf8')
const TURN_FN = /(export function svaraTurnMs\(state\) \{\s*)return [^;]+;/
assert(TURN_FN.test(deadlinesSource), 'svaraTurnMs not found in isolated copy')
await writeFile(deadlinesJs, deadlinesSource.replace(TURN_FN, '$1return 600_000;'))

const backend = await startIsolatedSvaraBackend(isolated)
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { tag: string; id: string; page: Page; errors: string[] }
async function peer(tag: string): Promise<Peer> {
  const email = `svara-command-${tag}-${randomUUID()}@example.test`
  const response = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraCommand1!', displayName: `SC${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const body = await response.json() as { session: { profile: { profileId: string } } }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email))
  const context = await browser.newContext({ viewport: { width: 420, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id: body.session.profile.profileId, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-svara-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  return p
}

let matchId = ''
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
const stored = () => db((d) => {
  const row = d.prepare('SELECT revision, snapshot_json FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; snapshot_json: string }
  const state = JSON.parse(row.snapshot_json).state as { stacks: Record<string, number>
    round: { kind?: string; roundId?: string; dealing?: boolean; betting?: { toAct?: string | null } } | null }
  return { revision: row.revision, stacks: state.stacks, round: state.round }
})
const turnOwner = (): string | null => {
  const round = stored().round
  return (round?.kind === 'ordinary' || round?.kind === 'svara') && !round.dealing ? round.betting?.toAct ?? null : null
}
const clientRev = async (p: Peer) => Number(/rev (\d+)/.exec(await ev<string>(p, `document.querySelector('[data-svara-diagnostics]')?.textContent ?? ''`))?.[1] ?? NaN)
const buttons = (p: Peer) => ev<string[]>(p, `[...document.querySelectorAll('[data-svara-action-button]')].map((b) => b.dataset.svaraActionButton + (b.disabled ? ':off' : ''))`)
const payEnabled = async (p: Peer) => (await buttons(p)).includes('pay')
const allDisabled = async (p: Peer) => { const list = await buttons(p); return list.length > 0 && list.every((b) => b.endsWith(':off')) }
const sentCount = (p: Peer, type: string) => ev<number>(p, `__w.sent.filter((m) => m.type === ${JSON.stringify(type)}).length`)
const sockets = (p: Peer) => ev<number>(p, '__w.sockets.length')
const notice = (p: Peer) => ev<string | null>(p, `document.querySelector('[data-svara-table-notice]')?.textContent ?? null`)
const synced = (p: Peer, timeoutMs = 30_000) => wait('client revision = database revision', async () =>
  await ev<number>(p, '__liveOpen()') === 1 && await clientRev(p) === stored().revision, timeoutMs)
const reconnected = async (p: Peer, before: number) => {
  await wait('new socket', async () => await sockets(p) > before, 30_000)
  await synced(p)
}
async function command(p: Peer, cmd: Record<string, unknown>): Promise<boolean> {
  const before = stored().revision
  await ev(p, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: before, command: cmd })})`)
  try { await wait('applied', () => stored().revision > before, 1500); return true } catch { return false }
}

const A = await peer('a'), B = await peer('b')
/** Паднала проверка не оставя задържани съобщения за следващите. */
const releaseAll = () => Promise.all([A, B].map((p) => ev(p, '__w.holdTypes = null; __w.staleNext = false; for (const f of __w.held.splice(0)) f()')))
const byId = (id: string) => (id === A.id ? A : B)
const otherThan = (p: Peer) => (p === A ? B : A)
async function currentActor(): Promise<Peer> {
  await wait('a betting turn is open', () => turnOwner() !== null, 60_000)
  const p = byId(turnOwner()!)
  await synced(p)
  await wait('the actor has an enabled bet button', () => payEnabled(p), 20_000)
  return p
}
/** Другият играч играе, докато ходът (с активен бутон за залог) стигне до p. */
async function handTurnTo(p: Peer, needLook = false) {
  await wait(`turn of ${p.tag}`, async () => {
    const turn = turnOwner()
    if (turn === null) return false
    if (turn === p.id) {
      if (!needLook || (await buttons(p)).includes('look')) return true
      // Вече е погледнал в това раздаване — сгъва се за ново раздаване.
      await command(p, { type: 'act', action: { kind: 'fold' } })
      return false
    }
    const q = otherThan(p)
    for (const kind of ['no-bet', 'call', 'stay-blind', 'fold']) if (await command(q, { type: 'act', action: { kind } })) break
    return false
  }, 90_000)
  await synced(p)
  await wait('enabled bet button', () => payEnabled(p), 20_000)
}

try {
  await A.page.click('[data-svara-create-open]')
  await A.page.click('[data-svara-create-form] button[type="submit"]')
  await A.page.waitForSelector('[data-svara-table-leave]')
  matchId = db((d) => (d.prepare("SELECT match_id AS m FROM svara_match_snapshots WHERE match_status = 'lobby' ORDER BY created_at DESC LIMIT 1").get() as { m: string }).m)
  await B.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click()
  for (const p of [A, B]) await p.page.waitForSelector('[data-svara-diagnostics]')

  await releaseAll()
  await check('[C1] командата не стига до сървъра → след reconnect бутоните се освобождават, без повторно изпращане', async () => {
    const p = await currentActor()
    const before = stored(), submits = await sentCount(p, 'submit_svara_command'), created = await sockets(p)
    await ev(p, '__halfOpen()')
    await p.page.click('[data-svara-action-button="pay"]')
    assert(await allDisabled(p), `buttons are not locked while pending: ${await buttons(p)}`)
    await reconnected(p, created)
    await wait('buttons restored without reload', () => payEnabled(p), 5_000)
    await pause(2_000)
    assert.equal(stored().revision, before.revision, 'the lost bet was replayed')
    assert.equal(await sentCount(p, 'submit_svara_command'), submits + 1, 'the client re-sent the command')
    await p.page.click('[data-svara-action-button="pay"]') // ново решение на играча
    await wait('new bet applied', () => stored().revision > before.revision, 5_000)
    assert(stored().stacks[p.id]! < before.stacks[p.id]!, 'chips were not debited')
    await synced(p)
  })

  await releaseAll()
  await check('[C2] командата е приета, отговорът се губи → една команда, едно удържане, без заключени бутони', async () => {
    const p = await currentActor()
    const before = stored(), submits = await sentCount(p, 'submit_svara_command'), created = await sockets(p)
    await ev(p, `__w.holdTypes = ${REPLIES}`)
    await p.page.click('[data-svara-action-button="pay"]')
    await wait('server applied the bet', () => stored().revision > before.revision, 5_000)
    await ev(p, '__w.holdTypes = null; __w.held = []; __closeLive()') // отговорите се губят с връзката
    await reconnected(p, created)
    assert.equal(await sentCount(p, 'submit_svara_command'), submits + 1, 'the client re-sent the command')
    await handTurnTo(p) // следващият ход на същия играч трябва да е с активни бутони
  })

  await releaseAll()
  await check('[C3] закъснял отговор от старата връзка или с чужд commandId не освобождава нова чакаща команда', async () => {
    const p = await currentActor()
    await handTurnTo(p, true)
    const created = await sockets(p), first = stored().revision
    await ev(p, `__w.holdTypes = ${REPLIES}`)
    await p.page.click('[data-svara-action-button="look"]')
    await wait('server applied look', () => stored().revision > first, 5_000)
    await wait('the replies of the old connection are held', async () =>
      await ev<number>(p, '__w.held.length') >= 2, 5_000)
    await ev(p, 'window.__old = __w.held.splice(0); __w.holdTypes = null; __closeLive()')
    await reconnected(p, created)
    await wait('buttons restored', () => payEnabled(p), 5_000)
    const second = stored().revision
    await ev(p, `__w.holdTypes = ${REPLIES}`)
    await p.page.click('[data-svara-action-button="pay"]')
    await wait('server applied the second command', () => stored().revision > second, 5_000)
    assert(await allDisabled(p))
    const released = await ev<number>(p, 'window.__old.forEach((f) => f()); window.__old.length')
    assert(released >= 1, 'no old frames were held')
    await ev(p, `__injectLive({ type: 'svara_command_result', matchId: ${JSON.stringify(matchId)}, commandId: ${JSON.stringify(randomUUID())}, status: 'applied', revision: 1, phase: 'in-progress' })`)
    await pause(500)
    assert(await allDisabled(p), `a late reply released the new command: ${await buttons(p)}`)
    await ev(p, '__w.holdTypes = null; for (const f of __w.held.splice(0)) f()')
    await synced(p)
  })

  await releaseAll()
  await check('[C4] остаряла revision → съобщение върху масата без изместване и прерисуване; изчезва само', async () => {
    const p = await currentActor()
    const geometry = () => ev<string>(p, `(() => { const r = document.querySelector('[data-svara-scene-host]').getBoundingClientRect(); return Math.round(r.top) + 'x' + Math.round(r.height) })()`)
    const before = stored(), place = await geometry()
    const submits = await sentCount(p, 'submit_svara_command'), requests = await sentCount(p, 'request_svara_table_state')
    await ev(p, `window.__host = document.querySelector('[data-svara-scene-host]'); __w.staleNext = true`)
    await p.page.click('[data-svara-action-button="pay"]')
    await wait('notice shown', async () => await notice(p) === STALE_TEXT, 5_000)
    assert.equal(await geometry(), place, 'the notice moved or resized the table')
    await wait('buttons restored', () => payEnabled(p), 2_000)
    await wait('notice disappears after the state is confirmed', async () => await notice(p) === null, 5_000)
    assert.equal(await geometry(), place)
    assert.equal(await ev<boolean>(p, `window.__host === document.querySelector('[data-svara-scene-host]')`), true, 'the table was rebuilt')
    assert.equal(stored().revision, before.revision, 'the rejected command changed the match')
    assert.equal(await sentCount(p, 'submit_svara_command'), submits + 1)
    assert.equal(await sentCount(p, 'request_svara_table_state'), requests, 'the server snapshot was enough')
  })

  await releaseAll()
  await check('[C5] snapshot след отказ не пристига → най-много 3 автоматични заявки; съобщението изчезва', async () => {
    const p = await currentActor()
    const before = stored(), requests = await sentCount(p, 'request_svara_table_state'), submits = await sentCount(p, 'submit_svara_command')
    await ev(p, `__w.staleNext = true; __w.holdTypes = ['svara_match_snapshot']`)
    await p.page.click('[data-svara-action-button="pay"]')
    await wait('notice shown', async () => await notice(p) === STALE_TEXT, 5_000)
    await pause(14_000)
    assert.equal(await sentCount(p, 'request_svara_table_state') - requests, 3)
    assert.equal(await notice(p), null, 'the notice never expired')
    await pause(4_000)
    assert.equal(await sentCount(p, 'request_svara_table_state') - requests, 3, 'unbounded resync')
    assert.equal(await sentCount(p, 'submit_svara_command'), submits + 1)
    assert.equal(stored().revision, before.revision)
    assert(await payEnabled(p))
    await ev(p, '__w.holdTypes = null; __w.held = []')
  })

  await releaseAll()
  await check('[C6] reconnect по време на раздаването → следващият ход е с активни бутони', async () => {
    const p = await currentActor()
    const roundId = stored().round!.roundId
    assert(await command(p, { type: 'act', action: { kind: 'fold' } }), 'fold was not applied')
    await wait('next dealing', () => { const round = stored().round; return round?.kind === 'ordinary' && round.roundId !== roundId && round.dealing === true }, 60_000)
    const created = await sockets(A)
    await ev(A, '__closeLive()')
    await reconnected(A, created)
    const next = await currentActor()
    const before = stored().revision
    await next.page.click('[data-svara-action-button="pay"]')
    await wait('bet applied', () => stored().revision > before, 5_000)
    await synced(next)
  })

  await releaseAll()
  await check('[C7] без грешки в страниците', async () => {
    assert.deepEqual(A.errors, [])
    assert.deepEqual(B.errors, [])
  })
} finally {
  await browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch((error) => console.error('backend stop:', error))
  await isolated.cleanup().catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

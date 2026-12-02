/**
 * checkBelotLagDiagnosticsE2E.ts — диагностика на лаг в „Белот“ (Етап 2) с реален
 * компилиран сървър + worker, реален build на клиента и Chromium; маса с 5 s ход.
 * Мрежовите смущения са само между браузъра и изолирания сървър.
 *
 * Изисква `npm run build` и `npm run build` в server/. Около 20 минути.
 *   npx tsx scripts/checkBelotLagDiagnosticsE2E.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, connect } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness.js'

const root = process.cwd()
const WebSocket = createRequire(join(root, 'server/package.json'))('ws')
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
let passed = 0
let failed = 0
function ok(condition: unknown, label: string, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) } else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`) }
}
const TURN_MS = 5_000
const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, {})
const db = (f: (d: DatabaseSync) => any): any => { const d = new DatabaseSync(isolated.dbFile, { timeout: 8000 } as any); try { return f(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

// „Кран“ браузър ↔ сървър; може да засяга само WebSocket (HTTP остава жив).
const tap = { up: true, down: true, wsOnly: false }
type Pair = { c: any; s: any; ws: boolean; upQ: any[]; downQ: any[] }
const pairs = new Set<Pair>()
const proxy = createServer((c) => {
  const s = connect(backend.port, '127.0.0.1')
  const p: Pair = { c, s, ws: false, upQ: [], downQ: [] }
  pairs.add(p)
  const open = (dir: 'up' | 'down'): boolean => tap[dir] || (tap.wsOnly && !p.ws)
  c.on('data', (x) => { if (!p.ws && /upgrade: websocket/i.test(x.toString('latin1'))) p.ws = true; if (open('up')) s.write(x); else p.upQ.push(x) })
  s.on('data', (x) => { if (open('down')) c.write(x); else p.downQ.push(x) })
  const end = (): void => { c.destroy(); s.destroy(); pairs.delete(p) }
  for (const x of [c, s]) { x.on('close', end); x.on('error', end) }
})
await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()))
const release = (): void => { tap.up = tap.down = true; tap.wsOnly = false; for (const p of pairs) { for (const x of p.upQ.splice(0)) p.s.write(x); for (const x of p.downQ.splice(0)) p.c.write(x) } }
const gateway = await startSvaraGateway(join(root, 'dist'), (proxy.address() as any).port)
const host = 'svara-integration.localhost'
const origin = `http://${host}:${gateway.port}`
const reg = async (): Promise<{ id: string; cookie: string }> => {
  const r = await fetch(`http://127.0.0.1:${backend.port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `lag-${randomUUID()}@example.test`, password: 'LagTest1!', displayName: `L${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
  const id = ((await r.json()) as any).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 900000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 900000').run(id))
  return { id, cookie: r.headers.getSetCookie()[0]!.split(';')[0]! }
}
const act = (m: any, send: (x: any) => void, memo: any): void => {
  const g = m.game
  if (!g) return
  const key = JSON.stringify([g.authoritativePhase, g.timerDeadlineAt, g.bidding?.entries?.length, g.playing?.currentTrickPlays?.length])
  if (memo.k === key) return
  if (g.cutting?.canSubmitCut) { memo.k = key; send({ type: 'submit_cut_index', roomId: m.roomId, cutIndex: 12 }) }
  else if (g.authoritativePhase === 'bidding' && g.bidding?.canSubmitBid) { memo.k = key; send({ type: 'submit_bid_action', roomId: m.roomId, action: g.bidding.validActions?.suits?.clubs ? { type: 'suit', suit: 'clubs' } : { type: 'pass' } }) }
  else if (g.playing?.sweepOffer) { memo.k = key; send({ type: 'submit_sweep_decision', roomId: m.roomId, decision: 'decline' }) }
  else if (g.authoritativePhase === 'playing' && g.playing?.currentTurnSeat === m.yourSeat && g.playing?.validCardIds?.length) { memo.k = key; send({ type: 'submit_play_card', roomId: m.roomId, cardId: g.playing.validCardIds[0] }) }
}
const bots: any[] = []
for (let i = 0; i < 3; i++) {
  const u = await reg()
  const ws = new WebSocket(`ws://127.0.0.1:${backend.port}/ws`, { headers: { Cookie: u.cookie } })
  const memo: any = {}
  ws.on('message', (d: any) => { const m = JSON.parse(d.toString()); if (m.type === 'connected') ws.hello = m; if (m.type === 'room_snapshot') setTimeout(() => act(m, (x) => ws.send(JSON.stringify(x)), memo), 350) })
  await new Promise((r) => ws.on('open', r))
  bots.push(ws)
}
const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server', '--js-flags=--expose-gc'] })

// Лимитът на регистрациите: няколко профила се редуват.
const players: Array<{ id: string; cookie: string }> = []
for (let i = 0; i < 4; i++) players.push(await reg())
let nextPlayer = 0
async function openMatch() {
  const me = players[nextPlayer++ % players.length]!
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const eq = me.cookie.indexOf('=')
  await ctx.addCookies([{ name: me.cookie.slice(0, eq), value: me.cookie.slice(eq + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await ctx.route('**/*', (r) => new URL(r.request().url()).origin === origin ? r.continue() : r.abort())
  await ctx.addInitScript(`globalThis.__name=(t)=>t;(()=>{const L=globalThis.__L={ws:[],snap:null,auto:true,room:null,hello:null,snaps:0};
const N=WebSocket;globalThis.WebSocket=new Proxy(N,{construct(T,a){const s=new T(...a);L.ws.push(s);s.addEventListener('message',e=>{try{const m=JSON.parse(e.data);if(m.type==='room_snapshot'){L.snap=m;L.snaps++}if(m.type==='connected')L.hello=m;if(m.type==='private_room_updated')L.room=m}catch{}});return s}})})();`)
  const page = await ctx.newPage()
  const errors: string[] = []
  const lagRequests: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => { if (r.url().includes('/api/belot-lag/')) lagRequests.push(r.url().split('/').pop()!) })
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
  await wait('ws', async () => page.evaluate(() => (globalThis as any).__L.hello !== null), 20_000)
  await page.evaluate(`(()=>{const L=globalThis.__L;const open=()=>L.ws.filter(s=>s.readyState===1).at(-1);let memo='';
setInterval(()=>{const m=L.snap,g=m&&m.game;if(!g||!open()||!L.auto)return;const key=JSON.stringify([g.authoritativePhase,g.timerDeadlineAt,g.bidding&&g.bidding.entries&&g.bidding.entries.length]);
const back=[...document.querySelectorAll('[data-bot-takeover-overlay] button')].find(b=>/Върни се/.test(b.textContent||''));if(back){back.click();return}
if(memo!==key&&g.cutting&&g.cutting.canSubmitCut){memo=key;open().send(JSON.stringify({type:'submit_cut_index',roomId:m.roomId,cutIndex:9}))}
else if(memo!==key&&g.authoritativePhase==='bidding'&&g.bidding&&g.bidding.canSubmitBid){memo=key;const v=g.bidding.validActions;open().send(JSON.stringify({type:'submit_bid_action',roomId:m.roomId,action:v&&v.suits&&v.suits.hearts?{type:'suit',suit:'hearts'}:{type:'pass'}}))}
else if(memo!==key&&g.playing&&g.playing.sweepOffer&&g.playing.sweepOffer.seat===m.yourSeat){memo=key;open().send(JSON.stringify({type:'submit_sweep_decision',roomId:m.roomId,decision:'decline'}))}
else if(g.authoritativePhase==='playing'){const c=document.querySelector('[data-declaration-continue]');if(c)c.click();else{const b=document.querySelector('.play-hand-card--active');if(b&&!document.querySelector('[data-playing-input-notice]'))b.click()}}},400)})()`)
  await page.evaluate((turn) => { const s = (globalThis as any).__L.ws.filter((x: any) => x.readyState === 1).at(-1); s.send(JSON.stringify({ type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, manualStart: false, humanTurnTimeoutMs: turn, invitePartner: false })) }, TURN_MS)
  await wait('room', async () => page.evaluate(() => (globalThis as any).__L.room !== null), 10_000)
  const privateRoomId = await page.evaluate(() => { const r = (globalThis as any).__L.room.room ?? (globalThis as any).__L.room; return r.privateRoomId ?? r.id ?? r.roomId })
  const spots = [['A', 1], ['B', 0], ['B', 1]] as const
  for (const [i, [team, slotIndex]] of spots.entries()) { bots[i].send(JSON.stringify({ type: 'join_private_room', privateRoomId, team, slotIndex })); await pause(250) }
  await wait('match', async () => page.evaluate(() => (globalThis as any).__L.snap?.game?.authoritativePhase === 'playing'), 60_000)
  return { ctx, page, errors, lagRequests }
}
const lagLines = (since = 0): any[] => backend.output().slice(since).split('\n').filter((l) => l.startsWith('[belot-lag] ')).map((l) => JSON.parse(l.slice(12)))
type Match = Awaited<ReturnType<typeof openMatch>>
const myTurn = (m: Match): Promise<void> => wait('мой ход', async () => m.page.evaluate(() => document.querySelectorAll('.play-hand-card--active').length > 0 && !document.querySelector('[data-active-room-connection-banner]') && (globalThis as any).__L.snap.game.playing?.currentTurnSeat === (globalThis as any).__L.snap.yourSeat), 120_000) as any
const click = (m: Match, after = ''): Promise<unknown> => m.page.evaluate(`document.querySelector('.play-hand-card--active').click();(document.querySelector('[data-declaration-continue]')||{click(){}}).click();${after}`)
const setAuto = (m: Match, on: boolean): Promise<unknown> => m.page.evaluate((v) => { (globalThis as any).__L.auto = v }, on)
async function waitLine(mark: number, ms = 45_000): Promise<any> { const end = Date.now() + ms; while (Date.now() < end) { const l = lagLines(mark); if (l.length > 0) return l[0]; await pause(300) } return null }
/** Всеки сценарий е в нова страница и нов мач: без влияние от предишните лимити. */
async function scenario(name: string, run: (m: Match, mark: number) => Promise<void>, only = process.argv[2]): Promise<void> {
  if (only && !name.startsWith(only)) return
  console.log(`\n${name}`)
  const m = await openMatch()
  try {
    await pause(4_000)
    await setAuto(m, false)
    await run(m, backend.output().length)
    ok(m.errors.length === 0, 'без грешки в страницата', m.errors.slice(0, 2))
  } catch (error) { ok(false, 'сценарият завърши', String(error)) } finally {
    release()
    await m.page.evaluate(() => { const L = (globalThis as any).__L; L.ws.filter((s: any) => s.readyState === 1).at(-1)?.send(JSON.stringify({ type: 'leave_active_room', roomId: L.snap.roomId, acceptPenalty: true })) }).catch(() => {})
    const roomId = await m.page.evaluate(() => (globalThis as any).__L.snap.roomId).catch(() => '')
    for (const b of bots) b.send(JSON.stringify({ type: 'leave_active_room', roomId, acceptPenalty: true }))
    await pause(1_500)
    await m.ctx.close()
  }
}
const names = (line: any): string[] => String(line?.ev ?? '').split('|').map((x: string) => x.split(' ')[1]!)

try {
  await scenario('1. нормална игра 60 s', async (m, mark) => {
    await setAuto(m, true)
    await pause(60_000)
    const snaps = await m.page.evaluate(() => (globalThis as any).__L.snaps)
    ok(snaps > 20, `реална игра: ${snaps} състояния`)
    ok(m.lagRequests.length === 0 && lagLines(mark).length === 0, 'нито една диагностична заявка и ред в лога', m.lagRequests)
  })
  await scenario('2. заседнал WebSocket (двете посоки 9 s), HTTP жив', async (m, mark) => {
    await myTurn(m)
    tap.wsOnly = true; tap.down = tap.up = false
    await click(m)
    await pause(9_000); release()
    const line = await waitLine(mark)
    ok(line?.trigger === 'watchdog' && line.cls === 'ws_stuck', 'отчет watchdog / ws_stuck', line)
    ok(line?.turnMs === 5000 && line.thr === 1500 && line.sum.probe === 1, 'ход 5 s, праг 1,5 s, HTTP пробата мина', line?.sum)
    ok(['click', 'sent', 'watchdog1', 'watchdog2', 'explicitResume', 'closeCalled', 'socketClosed', 'connectStart', 'open', 'silentResume', 'recovered', 'probe'].every((n) => names(line).includes(n)), 'пълната последователност на прекъсването', names(line))
    ok(m.lagRequests.join() === 'probe,report', 'точно една проба и един отчет, след възстановяването', m.lagRequests)
    ok(/"mode":"explicit"/.test(backend.output().slice(mark)) && /submit_watchdog/.test(backend.output().slice(mark)) && /silent_reconnect/.test(backend.output().slice(mark)), 'watchdog/resume/reconnect работят както досега')
    console.log('        ' + JSON.stringify(line))
  })
  await scenario('3. спрян само поток сървър→клиент за цялата мрежа', async (m, mark) => {
    await myTurn(m); tap.down = false; await click(m); await pause(9_000); release()
    const line = await waitLine(mark)
    ok(line?.trigger === 'watchdog' && line.cls === 'network' && line.sum.probe >= 2, 'HTTP пробата също изтича → network', line && [line.trigger, line.cls, line.sum])
  })
  await scenario('4. забавен WebSocket поток 2,5 s без клик', async (m, mark) => {
    await wait('чужд ход', async () => m.page.evaluate(() => { const s = (globalThis as any).__L.snap; return s.game.authoritativePhase === 'playing' && s.game.playing.currentTurnSeat !== s.yourSeat }), 60_000)
    tap.wsOnly = true; tap.down = false; await pause(2_500); release(); await setAuto(m, true)
    const line = await waitLine(mark)
    ok(line?.cls === 'ws_delay' && line.sum.deliveryMs >= 1_500 && line.sum.probe === undefined, 'ws_delay без проба', line && [line.trigger, line.cls, line.sum])
  })
  await scenario('5. блокиран JavaScript 4 s', async (m, mark) => {
    await myTurn(m); await click(m, 'const e=performance.now()+4000;while(performance.now()<e);'); await setAuto(m, true)
    const line = await waitLine(mark)
    ok(line?.cls === 'js_block' && Math.max(line.sum.stallMs ?? 0, line.sum.longTaskMs ?? 0) >= 2_500, 'js_block, не мрежа', line && [line.trigger, line.cls, line.sum])
  })
  await scenario('6. забавено рисуване 3,5 s при жив JavaScript', async (m, mark) => {
    await m.page.evaluate(() => { const G = globalThis as any; G.__raf = G.requestAnimationFrame; G.requestAnimationFrame = (f: any) => setTimeout(() => f(performance.now()), 3500) as any })
    await pause(8_000)
    await m.page.evaluate(() => { const G = globalThis as any; G.requestAnimationFrame = G.__raf })
    await setAuto(m, true)
    const line = await waitLine(mark)
    ok(line?.cls === 'render_delay' && line.sum.renderMs >= 3_000, 'render_delay', line && [line.trigger, line.cls, line.sum])
    ok(!/submit_watchdog/.test(backend.output().slice(mark)), 'без намеса в игровите механизми')
  })
  await scenario('7. пропуснат ход без клик при спрян поток', async (m, mark) => {
    await setAuto(m, true); await myTurn(m)
    await wait('чужд ход', async () => m.page.evaluate(() => { const s = (globalThis as any).__L.snap; return s.game.authoritativePhase === 'playing' && s.game.playing.currentTurnSeat !== s.yourSeat }), 60_000)
    await setAuto(m, false); tap.wsOnly = true; tap.down = false
    await pause(9_000); release()
    const line = await waitLine(mark)
    const n = names(line)
    ok(line !== null && n.lastIndexOf('missedTurn') > n.lastIndexOf('click') && n.includes('missedTurn'), 'пропуснатият ход е уловен, без клик за него', line && [line.trigger, line.cls, line.ev])
  })
  await scenario('8. отсъстващ играч при здрава връзка', async (m, mark) => {
    await pause(25_000)
    ok(/human_timeout_auto/.test(backend.output().slice(mark)), 'контрола: ходът наистина е изтекъл')
    ok(m.lagRequests.length === 0 && lagLines(mark).length === 0, 'без отчет', m.lagRequests)
  })
  await scenario('9. масово: 1000 отчета към реалния сървър', async (m, mark) => {
    await setAuto(m, true)
    const body = (): string => JSON.stringify({ connectionId: bots[0].hello.clientId, proof: bots[0].hello.attemptProof, report: { v: 1, build: 'b', roomId: 'r', connectionId: 'c', trigger: 'connection_lost', cls: 'ws_delay', turnMs: 5000, thresholdMs: 1500, serverAt: Date.now(), sum: { deliveryMs: 0, renderMs: 0, stallMs: 0, ackMs: 0, watchdog1LateMs: 0, watchdog2LateMs: 0, longTaskMs: 0, probe: 0, pointerDowns: 0, closed: true, hidden: false }, ev: Array(56).fill([-1000, 1, 30, 1]) } })
    const statuses: Record<number, number> = {}
    const pings: number[] = []
    const pong = setInterval(() => { const t = performance.now(); bots[1].once('message', () => pings.push(performance.now() - t)); bots[1].send('{"type":"ping"}') }, 100)
    const t0 = performance.now()
    for (let i = 0; i < 20; i++) await Promise.all(Array.from({ length: 50 }, async () => { const r = await fetch(`http://127.0.0.1:${backend.port}/api/belot-lag/report`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body() }); statuses[r.status] = (statuses[r.status] ?? 0) + 1 }))
    const took = performance.now() - t0
    clearInterval(pong)
    ok((statuses[204] ?? 0) === 2 && (statuses[429] ?? 0) === 998, 'един профил: 2 приети, 998 отказани', statuses)
    ok(lagLines(mark).length === 2, 'два реда в лога', lagLines(mark).length)
    console.log(`        ${took.toFixed(0)} ms за 1000 заявки; най-бавен WS отговор през това време ${Math.max(0, ...pings).toFixed(0)} ms`)
    ok(await m.page.evaluate(() => (globalThis as any).__L.ws.at(-1).readyState === 1), 'играта продължава')
    const bad = await fetch(`http://127.0.0.1:${backend.port}/api/belot-lag/probe`)
    ok(bad.status === 204, 'пробата е независима от лимита на отчетите')
  })
  const measureLoad = async (m: Match): Promise<void> => {
    const measure = async (): Promise<{ script: number; task: number; heap: number; snaps: number }> => {
      const cdp = await m.ctx.newCDPSession(m.page)
      await cdp.send('Performance.enable')
      const read = async (): Promise<Record<string, number>> => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x: any) => [x.name, x.value]))
      const s0 = await m.page.evaluate(() => (globalThis as any).__L.snaps)
      const a = await read(); await pause(45_000); await cdp.send('HeapProfiler.collectGarbage'); const b = await read()
      return { script: (b.ScriptDuration! - a.ScriptDuration!) * 1000, task: (b.TaskDuration! - a.TaskDuration!) * 1000, heap: b.JSHeapUsedSize! / 1048576, snaps: (await m.page.evaluate(() => (globalThis as any).__L.snaps)) - s0 }
    }
    await setAuto(m, true)
    const on = await m.page.evaluate(() => (globalThis as any).__L.hello.lagDiagnostics === true)
    const result = await measure()
    console.log(`        ${on ? 'включена ' : 'изключена'} `, JSON.stringify({ ...result, msScriptPerState: +(result.script / result.snaps).toFixed(3) }))
    ok(m.lagRequests.length === 0, 'без диагностични заявки')
  }
  const offFile = join(isolated.serverDir, 'database/diagnostics/belot-lag.off')
  for (let round = 1; round <= 2; round++) {
    await scenario(`A${round}. натоварване — включена`, measureLoad)
    await mkdir(dirname(offFile), { recursive: true }); await writeFile(offFile, '')
    if (!process.argv[2] || process.argv[2].startsWith('A')) await pause(31_000)
    await scenario(`A${round}. натоварване — изключена`, measureLoad)
    await rm(offFile)
    if (!process.argv[2] || process.argv[2].startsWith('A')) await pause(31_000)
  }
  await scenario('B. изключвател без рестарт', async (m, mark) => {
    ok(await m.page.evaluate(() => (globalThis as any).__L.hello.lagDiagnostics === true), 'контрола: обявена е като включена')
    await mkdir(dirname(offFile), { recursive: true }); await writeFile(offFile, '')
    await setAuto(m, true); await pause(31_000); await setAuto(m, false)
    await myTurn(m); tap.wsOnly = true; tap.down = tap.up = false; await click(m); await pause(9_000); release()
    await setAuto(m, true); await pause(25_000)
    ok(lagLines(mark).length === 0 && !m.lagRequests.includes('report'), 'изключена → без отчет', m.lagRequests)
    ok(await m.page.evaluate(() => (globalThis as any).__L.hello.lagDiagnostics === false), 'новата връзка получава lagDiagnostics: false')
    ok(/submit_watchdog/.test(backend.output().slice(mark)) && await m.page.evaluate(() => (globalThis as any).__L.snap.game !== null), 'играта и възстановяването работят без нея')
    await rm(offFile)
  })
} finally {
  await browser.close()
  await gateway.close()
  proxy.close()
  for (const w of bots) w.terminate()
  await backend.stop().catch((e) => console.log(String(e)))
  await isolated.cleanup()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

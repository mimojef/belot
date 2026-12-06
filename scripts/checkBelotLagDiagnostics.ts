/**
 * checkBelotLagDiagnostics.ts — диагностика на лаг в „Белот“ (Етап 2): записващият
 * модул на клиента с изкуствен часовник + сървърният приемник. Без браузър/база.
 *
 *  [C] клиент: нормална игра, забавен поток, заседнал WS, блокиран JS, рисуване,
 *      пропуснат ход, отсъстващ играч, скрит таб, прагове, буфери, изключване
 *  [S] сървър: валидация, удостоверяване, лимити, размер, изключвател
 *  [M] масово прекъсване: 1000 клиента
 *  [I] игровите файлове не са променени; огледалните константи съвпадат
 *
 *   npx tsx scripts/checkBelotLagDiagnostics.ts
 */
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { createBelotLagDiagnostics, observeBelotLagClient, observeBelotLagClientOptions, getLagThresholdMs, LAG_EVENT, LAG_TAP, LAG_TRIGGERS, LAG_WATCHDOG2_MS, type BelotLagListeners, type BelotLagReport } from '../src/app/diagnostics/belotLagDiagnostics.js'
import { classifyBelotTapTarget } from '../src/app/diagnostics/belotLagBrowserDeps.js'
import * as server from '../server/src/diagnostics/belotLagDiagnostics.js'

let passed = 0
let failed = 0
function ok(condition: unknown, label: string, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) } else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve() }

type World = ReturnType<typeof createWorld>
/** Изкуствен свят: един часовник, таймери, кадри; блокът премества времето без да изпълнява таймери. */
function createWorld(options: { turnMs?: number; probe?: true | 'timeout' | 'failed'; status?: number; lag?: boolean; throwing?: boolean; rtt?: number } = {}) {
  let t = 1_000
  let nextId = 1
  const turnMs = options.turnMs ?? 15_000
  const serverBase = 1_800_000_000_000
  let timers: Array<{ id: number; at: number; run: () => void }> = []
  let frames: Array<() => void> = []
  let framesPaused = false
  let timersCreated = 0
  const w = {
    posts: [] as BelotLagReport[], auths: [] as Array<{ connectionId: string; proof: string }>, probes: 0, status: options.status ?? 204,
    connected: true, hidden: false, listeners: null as BelotLagListeners | null, attached: 0, detached: 0, buffered: 0,
    get now() { return t }, get timersCreated() { return timersCreated }, get pendingTimers() { return timers.length },
    setFramesPaused(value: boolean) { framesPaused = value; if (!value) runFrames() },
  }
  function runFrames(): void { const list = frames; frames = []; for (const run of list) run() }
  const diag = createBelotLagDiagnostics({
    now: () => t,
    build: 'test-build',
    isHidden: () => w.hidden,
    isConnected: () => w.connected,
    getBufferedAmount: () => { if (options.throwing) throw new Error('diag'); return w.buffered },
    getInputDelayMs: () => 5,
    setTimeout: (run, ms) => { timersCreated++; const id = nextId++; timers.push({ id, at: t + ms, run }); return id },
    clearTimeout: (id) => { timers = timers.filter((x) => x.id !== id) },
    requestFrame: (run) => { frames.push(run) },
    random: () => 0.5,
    probe: async () => { w.probes++; return options.probe ?? true },
    post: async (report, auth) => { w.posts.push(structuredClone(report)); w.auths.push(auth); return w.status },
    attachListeners: (handlers) => { w.listeners = handlers; w.attached++; return () => { w.detached++; w.listeners = null } },
  })
  async function advance(ms: number): Promise<void> {
    const end = t + ms
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]
      const frameAt = frames.length > 0 && !framesPaused ? t + 16 : Infinity
      if (due === undefined && frameAt > end) break
      if (due !== undefined && due.at <= frameAt) { timers = timers.filter((x) => x !== due); t = Math.max(t, due.at); due.run() } else { t = frameAt; runFrames() }
      await flush()
    }
    t = end
    await flush()
  }
  /** Главната нишка е заета: времето тече, нищо не се изпълнява. */
  function block(ms: number): void { t += ms }
  let deadline = 0
  const snapshot = (over: { myTurn?: boolean; bot?: boolean; sentAgo?: number; phase?: string; roomId?: string; status?: string; guest?: boolean } = {}): any => {
    const sentAgo = over.sentAgo ?? 30
    return { type: 'room_snapshot', roomId: over.roomId ?? 'room-1', roomStatus: over.status ?? 'playing', yourSeat: 'right', isGuestTrial: over.guest ?? false,
      seats: [{ seat: 'bottom', isControlledByBot: false }, { seat: 'right', isControlledByBot: over.bot ?? false }],
      game: { authoritativePhase: over.phase ?? 'playing', humanTurnTimeoutMs: turnMs, serverNow: serverBase + t - sentAgo, timerDeadlineAt: deadline, ownHand: [{ id: 'SECRET-CARD' }],
        playing: { currentTurnSeat: over.myTurn ? 'right' : 'bottom' }, bidding: null, cutting: null } }
  }
  const deliver = (message: any): void => { diag.onMessageBefore(message); diag.onMessageAfter(message) }
  const state = (over: Parameters<typeof snapshot>[0] & { newTurn?: boolean; remaining?: number } = {}): void => {
    if (over.myTurn || over.newTurn) deadline = over.newTurn === false ? deadline : serverBase + t + (over.remaining ?? turnMs)
    deliver(snapshot(over))
  }
  const connectedMessage = (id = 'conn-1', lag = options.lag ?? true): any => ({ type: 'connected', clientId: id, message: '', attemptProof: `proof-${id}`, lagDiagnostics: lag })
  return Object.assign(w, { diag, advance, block, state, deliver, connectedMessage, serverBase })
}
/** Нормален старт: връзка и няколко бързи състояния (отправна точка за доставката). */
async function start(w: World): Promise<void> {
  w.deliver(w.connectedMessage())
  for (let i = 0; i < 4; i++) { w.state(); await w.advance(700) }
}
async function settle(w: World): Promise<void> { for (let i = 0; i < 10; i++) { w.state(); await w.advance(4_000) } }
async function normalTurn(w: World, thinkMs = 900): Promise<void> {
  w.state({ myTurn: true })
  await w.advance(thinkMs)
  w.diag.onSubmit('play'); w.diag.onSubmitSent('play')
  await w.advance(60)
  w.state()
  await w.advance(1_800)
}
const codes = (report: BelotLagReport): number[] => report.ev.map((e) => e[1]!)

console.log('\n[C] клиент')
{
  for (const [turn, expected] of [[5_000, 1_500], [10_000, 3_000], [15_000, 4_500], [30_000, 5_000]] as const) ok(getLagThresholdMs(turn) === expected, `праг при ход ${turn / 1000} s = ${expected} ms`)
}
{
  const w = createWorld()
  await start(w)
  for (let i = 0; i < 250; i++) await normalTurn(w, 300 + (i % 12) * 900)
  const s = w.diag.getDebugState()
  ok(w.posts.length === 0 && w.probes === 0 && s.reportCount === 0, 'нормална игра (250 хода) → 0 отчета, 0 проби', s)
  ok(w.pendingTimers === 1, 'нормална игра → точно един таймер', w.pendingTimers)
  w.state({ phase: 'match-ended' })
  ok(w.pendingTimers === 0 && w.detached === 1 && w.listeners === null, 'край на мача → без таймер и слушатели')
}
for (const turnMs of [5_000, 15_000]) {
  const w = createWorld({ turnMs, probe: true })
  await start(w)
  w.state({ myTurn: true })
  await w.advance(500)
  w.diag.onSubmit('play'); w.diag.onSubmitSent('play')
  await w.advance(getLagThresholdMs(turnMs) + 3)
  w.diag.onResumeSent(false) // watchdog 1
  ok(w.probes === 1, `[${turnMs / 1000} s] първата watchdog проверка → една HTTP проба`)
  await w.advance(LAG_WATCHDOG2_MS + 4)
  w.diag.onCloseCalled('submit_watchdog')
  w.diag.onSocketClosed()
  w.connected = false
  await w.advance(1_000)
  w.diag.onConnectStart()
  await w.advance(2_000)
  ok(w.posts.length === 0, `[${turnMs / 1000} s] без връзка → нищо не се изпраща`)
  w.connected = true
  w.diag.onOpen(); w.deliver(w.connectedMessage('conn-2'))
  w.diag.onResumeSent(true)
  w.deliver({ type: 'room_resumed', roomId: 'room-1' })
  await settle(w)
  const report = w.posts[0]
  ok(w.posts.length === 1 && report?.trigger === 'watchdog' && report.cls === 'ws_stuck', `[${turnMs / 1000} s] заседнал WebSocket (HTTP работи) → ws_stuck`, report && [report.trigger, report.cls, report.sum])
  ok(report !== undefined && report.connectionId === 'conn-1' && w.auths[0]!.connectionId === 'conn-2', 'отчетът сочи старата връзка, удостоверява се с новата')
  const wd1 = report?.ev.find((e) => e[1] === LAG_EVENT.watchdog1)
  const wd2 = report?.ev.find((e) => e[1] === LAG_EVENT.watchdog2)
  ok(wd1?.[2] === getLagThresholdMs(turnMs) && wd1[3] === 3 && wd2?.[2] === 5_000 && wd2[3] === 4, 'планиран и действителен момент на двата watchdog таймера', [wd1, wd2])
  const need = [LAG_EVENT.state, LAG_EVENT.rendered, LAG_EVENT.myTurn, LAG_EVENT.click, LAG_EVENT.sent, LAG_EVENT.explicitResume, LAG_EVENT.closeCalled, LAG_EVENT.socketClosed, LAG_EVENT.connectStart, LAG_EVENT.open, LAG_EVENT.connected, LAG_EVENT.silentResume, LAG_EVENT.resumed, LAG_EVENT.recovered, LAG_EVENT.probe]
  ok(need.every((code) => codes(report!).includes(code)), 'всички изисквани моменти са в отчета', need.filter((code) => !codes(report!).includes(code)))
  ok(report!.build === 'test-build' && report!.turnMs === turnMs && report!.thresholdMs === getLagThresholdMs(turnMs), 'версия на клиента, време за ход и праг')
}
{
  const w = createWorld({ probe: 'timeout' })
  await start(w)
  w.state({ myTurn: true }); await w.advance(500); w.diag.onSubmit('play'); w.diag.onSubmitSent('play')
  await w.advance(4_502); w.diag.onResumeSent(false); await w.advance(6_000)
  w.state({ sentAgo: 6_000 }); await settle(w)
  ok(w.posts[0]?.cls === 'network', 'HTTP пробата също не минава → network', w.posts[0]?.cls)
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  await w.advance(2_100)
  w.state({ sentAgo: 2_100 })
  await settle(w)
  ok(w.posts[0]?.trigger === 'late_state' && w.posts[0].cls === 'ws_delay' && w.posts[0].sum.deliveryMs >= 2_000 && w.probes === 0, 'забавен поток (2,1 s, без клик) → ws_delay, без проба', w.posts[0]?.sum)
}
{
  const w = createWorld({ turnMs: 15_000 })
  await start(w); await w.advance(2_100); w.state({ sentAgo: 2_100 }); await settle(w)
  ok(w.posts.length === 0, 'същото забавяне при 15 s ход е под прага → без отчет')
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  await w.advance(10); w.state()
  w.block(4_000) // JS блокиран; състоянието е чакало в опашката
  w.state({ sentAgo: 3_900 })
  await settle(w)
  ok(w.posts[0]?.cls === 'js_block' && w.posts[0].sum.stallMs >= 2_500, 'блокиран JavaScript 4 s → js_block (не мрежа)', w.posts[0] && [w.posts[0].cls, w.posts[0].sum])
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ myTurn: true }); await w.advance(300)
  w.diag.onSubmit('play'); w.diag.onSubmitSent('play')
  w.block(4_000)
  w.state({ sentAgo: 3_950 })
  await settle(w)
  ok(w.posts[0]?.cls === 'js_block' && w.posts[0].sum.ackMs >= 4_000, 'блокиран JavaScript след клик → js_block', w.posts[0] && [w.posts[0].trigger, w.posts[0].cls, w.posts[0].sum])
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.setFramesPaused(true)
  w.state()
  for (let i = 0; i < 5; i++) { await w.advance(800); w.state() }
  ok(w.diag.getDebugState().episode === 'late_render', 'кадърът не идва → засича се още докато трае')
  w.setFramesPaused(false)
  await settle(w)
  ok(w.posts[0]?.cls === 'render_delay' && w.posts[0].sum.stallMs === 0 && w.posts[0].sum.renderMs >= 3_000, 'забавено рисуване при жив JavaScript → render_delay', w.posts[0] && [w.posts[0].cls, w.posts[0].sum])
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ myTurn: true, sentAgo: 30 }); await w.advance(2_000)
  w.listeners!.onPointerDown()
  await w.advance(3_000)
  w.state({ bot: true }); await settle(w)
  ok(w.posts[0]?.trigger === 'missed_turn' && w.posts[0].sum.pointerDowns === 1, 'пропуснат ход с опит за действие (без изпратена карта) → отчет', w.posts[0] && [w.posts[0].trigger, w.posts[0].cls])
  ok(codes(w.posts[0]!).includes(LAG_EVENT.missedTurn), 'моментът на пропуснатия ход е записан')
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  await w.advance(1_300)
  w.state({ myTurn: true, sentAgo: 1_300, remaining: 1_900 }) // под прага 1,5 s, но закъснял ход
  await w.advance(1_900); w.state({ bot: true }); await settle(w)
  ok(w.posts[0]?.trigger === 'missed_turn', 'пропуснат ход без клик, научен прекалено късно → отчет', w.posts[0]?.trigger)
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ myTurn: true }); await w.advance(5_000); w.state({ bot: true }); await settle(w)
  ok(w.posts.length === 0, 'отсъстващ играч без техническа следа → без отчет')
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ myTurn: true }); await w.advance(4_900); w.diag.onSubmit('play'); w.diag.onSubmitSent('play'); await w.advance(250)
  w.deliver({ type: 'error', message: 'x', requestType: 'submit_play_card' }); w.diag.onResumeSent(false); await settle(w)
  ok(w.posts[0]?.trigger === 'late_action' && w.posts[0].cls === 'late_action' && w.probes === 0, 'отхвърлено действие → late_action, без проба', w.posts[0] && [w.posts[0].trigger, w.posts[0].cls])
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.hidden = true; w.listeners!.onVisibility(true)
  w.block(5_000); await w.advance(1_000); w.state({ sentAgo: 5_000 }); await settle(w)
  ok(w.posts.length === 0, 'таб във фон → без отчет')
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.hidden = true; w.listeners!.onVisibility(true); w.setFramesPaused(true); w.state(); await w.advance(20_000)
  w.hidden = false; w.listeners!.onVisibility(false); w.setFramesPaused(false); await w.advance(4_000)
  w.state(); await w.advance(100)
  w.deliver({ type: 'error', message: 'x', requestType: 'submit_play_card' }); await settle(w)
  ok(w.posts[0]?.cls === 'late_action' && w.posts[0].sum.renderMs < 100, 'връщане от фон не се брои за забавено рисуване в по-късен отчет', w.posts[0] && [w.posts[0].cls, w.posts[0].sum])
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.block(120_000); await w.advance(5_000)
  ok(w.diag.getDebugState().episode === null, 'събуждане след сън (2 мин) не е „блокиран JavaScript“')
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  for (let i = 0; i < 200; i++) { w.diag.onSocketClosed(); w.diag.onConnectStart(); w.diag.onOpen(); w.listeners!.onOffline(); w.listeners!.onOnline(); w.deliver({ type: 'room_resumed', roomId: 'room-1' }); w.state(); await w.advance(900) }
  await settle(w)
  ok(w.posts.length >= 1 && w.posts.length <= 5 && w.diag.getDebugState().pendingReports <= 2, 'нестабилна връзка 200 пъти → най-много един отчет в минута', w.posts.length)
  ok(w.posts.every((p) => p.ev.length <= 56), 'буферът е ограничен (≤56 събития в отчета)', w.posts.map((p) => p.ev.length))
  for (let m = 0; m < 60; m++) { w.state({ sentAgo: 4_000 }); await w.advance(61_000 - 4_000); w.state(); await w.advance(4_000) }
  ok(w.diag.getDebugState().reportCount <= 12, 'най-много 12 отчета за страницата', w.diag.getDebugState().reportCount)
}
{
  const w = createWorld({ turnMs: 5_000, status: 0 })
  await start(w); w.state({ sentAgo: 3_000 }); await settle(w); await settle(w)
  ok(w.posts.length === 2, 'неуспешно изпращане → само още един опит', w.posts.length)
}
for (const status of [403, 404]) {
  const w = createWorld({ turnMs: 5_000, status })
  await start(w); w.state({ sentAgo: 3_000 }); await settle(w)
  ok(w.posts.length === 1 && w.diag.getDebugState().enabled === false && w.pendingTimers === 0 && w.listeners === null, `отговор ${status} → клиентът се изключва напълно`, w.diag.getDebugState())
}
{
  const w = createWorld({ turnMs: 5_000, status: 429 })
  await start(w); w.state({ sentAgo: 3_000 }); await settle(w); w.state({ sentAgo: 3_000 }); await settle(w)
  ok(w.posts.length === 1 && w.diag.getDebugState().pendingReports <= 2, 'отговор 429 → пауза, без повторения', w.posts.length)
}
{
  const w = createWorld({ lag: false, turnMs: 5_000 })
  await start(w); w.state({ sentAgo: 9_000 }); w.diag.onSubmit('play'); w.diag.onResumeSent(false); w.diag.onSocketClosed(); await settle(w)
  ok(w.posts.length === 0 && w.probes === 0 && w.timersCreated === 0 && w.attached === 0, 'изключена на сървъра → без запис, таймери, слушатели и заявки')
}
{
  const w = createWorld({ turnMs: 5_000 })
  w.deliver(w.connectedMessage()); w.deliver({ type: 'connected' } as any)
  for (let i = 0; i < 3; i++) w.state({ guest: true })
  ok(w.attached === 0, 'гост / пробна игра → не се наблюдава')
}
{
  const w = createWorld({ throwing: true, turnMs: 5_000 })
  await start(w)
  const calls: unknown[] = []
  const base: any = { isConnected: () => true, connect: () => calls.push('connect'), abandonUnresponsiveSocket: (r: string) => { calls.push(['abandon', r]); return true },
    resumeRoom: (...a: unknown[]) => calls.push(['resume', ...a]), submitPlayCard: (...a: unknown[]) => calls.push(['play', ...a]), submitBidAction: (...a: unknown[]) => calls.push(['bid', ...a]),
    submitCutIndex: (...a: unknown[]) => calls.push(['cut', ...a]), leaveActiveRoom: (...a: unknown[]) => calls.push(['leave', ...a]), ping: () => calls.push('ping') }
  const c = observeBelotLagClient(w.diag, base)
  c.connect(); c.ping(); c.submitPlayCard('r', 'c', ['d']); c.submitBidAction('r', { type: 'pass' } as any); c.submitCutIndex('r', 3)
  c.resumeRoom('r', 't'); c.resumeRoom('r', 't', undefined, 'old', 2, [{ connectionId: 'a', proof: 'b' }]); const result = c.abandonUnresponsiveSocket('submit_watchdog'); c.leaveActiveRoom('r', true)
  ok(result === true && JSON.stringify(calls) === JSON.stringify(['connect', 'ping', ['play', 'r', 'c', ['d']], ['bid', 'r', { type: 'pass' }], ['cut', 'r', 3], ['resume', 'r', 't'], ['resume', 'r', 't', null, 'old', 2, [{ connectionId: 'a', proof: 'b' }]], ['abandon', 'submit_watchdog'], ['leave', 'r', true]]), 'декораторът предава всичко непроменено, дори при грешка в диагностиката', calls)
  const order: string[] = []
  const o = observeBelotLagClientOptions(w.diag, { onOpen: () => order.push('open'), onClose: () => order.push('close'), onMessage: (m: any) => { order.push(m.type) } } as any) as any
  o.onOpen(); o.onMessage({ type: 'pong' }); o.onMessage({ type: 'room_snapshot' }); o.onMessage(null ?? { type: 'connected' }); o.onClose()
  ok(order.join() === 'open,pong,room_snapshot,connected,close', 'callback-ите се викат точно веднъж и по ред (и при повредени съобщения)', order)
}
{
  const w = createWorld({ turnMs: 5_000 })
  await start(w); w.state({ sentAgo: 3_000, myTurn: true }); await settle(w)
  const text = JSON.stringify(w.posts[0])
  ok(!text.includes('SECRET-CARD') && !text.includes('proof-') && text.length < 5_000, `отчетът е без карти/proof и е ${text.length} байта`)
  const allowed = ['build', 'cls', 'connectionId', 'ev', 'roomId', 'serverAt', 'sum', 'thresholdMs', 'trigger', 'turnMs', 'v']
  ok(Object.keys(w.posts[0]!).sort().join() === allowed.join(), 'само изрично изброените полета')
  ok(Math.abs(w.posts[0]!.serverAt! - (w.serverBase + 1_000 + 2_800)) < 100, 'началото е съотнесено към сървърното време', w.posts[0]!.serverAt! - w.serverBase)
}
{
  // Скок на системния часовник не се усеща: използва се само монотонният.
  const source = readFileSync('src/app/diagnostics/belotLagDiagnostics.ts', 'utf8')
  ok(!/Date\.now|setInterval|localStorage|console\./.test(source), 'само монотонен часовник; без setInterval, localStorage и console')
}

console.log('\n[D] 06.12.2026 — времева корелация, докосвания в хода, потиснати епизоди')
{
  // D1 — production (маса 305d9a3b, 19:37:54 → 19:38:03): long task 1100 ms, после 9 s
  // нормална игра, после закъсняло (1718 ms) чуждо състояние. Тежкият кадър НЕ е причина.
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.listeners!.onLongTask(1_100, w.now)
  for (let i = 0; i < 6; i++) { w.state(); await w.advance(1_500) }
  w.state({ sentAgo: 30 + 1_718 })
  await settle(w)
  const r = w.posts[0]
  ok(r?.trigger === 'late_state' && r.cls === 'ws_delay', 'D1 тежък кадър 9 s по-рано → ws_delay (не js_block)', r && { trigger: r.trigger, cls: r.cls, sum: r.sum })
  ok(r?.sum.longTaskMs === 1_100 && r.sum.jsCorrMs === 0, 'D1 longTaskMs се пази (съвместимост), jsCorrMs = 0', r?.sum)
}
{
  // D2 — истинско блокиране: главната нишка е заета точно докато съобщението чака.
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.block(1_700)
  w.listeners!.onLongTask(1_700, w.now)
  w.state({ sentAgo: 30 + 1_718 })
  await settle(w)
  const r = w.posts[0]
  ok(r?.cls === 'js_block' && (r.sum.jsCorrMs ?? 0) >= 1_600, 'D2 блокиране в интервала на закъснението → js_block', r && { cls: r.cls, sum: r.sum })
}
{
  // D3 — броячи за КОНКРЕТНИЯ ход: само докато ходът е мой и преди изпратено действие.
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.listeners!.onPointerDown(LAG_TAP.bad) // не е моят ход → не се брои
  w.state({ myTurn: true })
  await w.advance(300)
  w.listeners!.onPointerDown(LAG_TAP.bad); w.listeners!.onPointerDown(LAG_TAP.bad)
  w.listeners!.onPointerDown(LAG_TAP.dialog)
  w.listeners!.onPointerDown(LAG_TAP.other); w.listeners!.onPointerDown()
  w.diag.onHandTapOutcome('retarget')
  w.diag.onHandTapOutcome('blocked')
  await w.advance(4_900)
  w.state({ bot: true }) // таймаут → бот поема хода
  await settle(w)
  const r = w.posts[0]
  ok(r?.trigger === 'missed_turn' && JSON.stringify(r.ext?.taps) === JSON.stringify([0, 2, 1, 2, 1, 1]), 'D3 пропуснат ход → taps за хода: ok0 bad2 dialog1 other2 retarget1 blocked1', r && { trigger: r.trigger, ext: r.ext, pointerDowns: r.sum.pointerDowns })
  // Броячите са за всеки ход поотделно; след изпратено действие не се брои.
  const w2 = createWorld({ turnMs: 5_000 })
  await start(w2)
  w2.state({ myTurn: true }); await w2.advance(200)
  for (let i = 0; i < 3; i++) w2.listeners!.onPointerDown(LAG_TAP.bad)
  await w2.advance(4_900); w2.state({ bot: true }); await w2.advance(500); w2.state() // ход A — пропуснат
  await w2.advance(61_000)
  w2.state({ myTurn: true }); await w2.advance(200) // ход B — изигран
  w2.listeners!.onPointerDown(LAG_TAP.ok)
  w2.diag.onSubmit('play'); w2.diag.onSubmitSent('play')
  w2.listeners!.onPointerDown(LAG_TAP.bad); w2.diag.onHandTapOutcome('blocked') // след изпращане — не се броят
  await w2.advance(60); w2.state(); await w2.advance(1_000)
  w2.state({ myTurn: true }); await w2.advance(200) // ход C — пропуснат
  w2.listeners!.onPointerDown(LAG_TAP.other)
  await w2.advance(4_900); w2.state({ bot: true })
  await settle(w2)
  const taps = w2.posts.map((p) => JSON.stringify(p.ext?.taps))
  ok(w2.posts.length === 2 && taps[0] === '[0,3,0,0,0,0]' && taps[1] === '[0,0,0,1,0,0]', 'D3 два пропуснати хода → броячи само за своя ход (без докосванията след изпратено действие)', { triggers: w2.posts.map((p) => p.trigger), taps })
}
{
  // D4 — потиснати от 60-секундния лимит епизоди: броят се по тип и излизат в следващия отчет.
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ sentAgo: 30 + 2_000 }); await settle(w) // епизод 1 (late_state), приключен
  ok(w.posts.length === 1 && w.posts[0]!.ext === undefined, 'D4 първият отчет — без потиснати', w.posts[0]?.ext)
  for (let i = 0; i < 3; i++) { w.state({ sentAgo: 30 + 2_000 }); await w.advance(2_000) }
  w.block(2_000); await w.advance(1_100) // закъснял heartbeat → js_stall (потиснат)
  await w.advance(30_000)
  w.state({ sentAgo: 30 + 2_000 }); await settle(w) // епизод 2
  const sup = w.posts[1]?.ext?.sup
  const at = (name: string): number => sup?.[LAG_TRIGGERS.indexOf(name as never)] ?? -1
  ok(w.posts.length === 2 && at('late_state') === 3 && at('js_stall') === 1 && sup!.reduce((a, b) => a + b, 0) === 4, 'D4 вторият отчет носи потиснатите: late_state 3, js_stall 1', sup)
  await w.advance(61_000)
  w.state({ sentAgo: 30 + 2_000 }); await settle(w)
  ok(w.posts.length === 3 && w.posts[2]!.ext?.sup === undefined, 'D4 броячите се нулират след изпращане', w.posts[2]?.ext)
}
{
  // D5 — ограничена памет: броячите имат таван, без масиви, растящи с времето.
  const w = createWorld({ turnMs: 5_000 })
  await start(w)
  w.state({ sentAgo: 30 + 2_000 }); await settle(w)
  for (let i = 0; i < 2_000; i++) w.state({ sentAgo: 30 + 2_000 })
  await w.advance(61_000)
  w.state({ sentAgo: 30 + 2_000 }); await settle(w)
  ok(w.posts[1]?.ext?.sup?.[LAG_TRIGGERS.indexOf('late_state')] === 999, 'D5 2000 потиснати → таван 999', w.posts[1]?.ext)
  w.state({ myTurn: true }); for (let i = 0; i < 5_000; i++) w.listeners!.onPointerDown(LAG_TAP.bad)
  await w.advance(5_100); w.state({ bot: true }); await w.advance(61_000); await settle(w)
}
{
  // D6 — сървърът: незадължителни полета; стар отчет без тях остава валиден.
  const base = { v: 1, build: 'b', roomId: 'room-1', connectionId: 'conn-1', trigger: 'missed_turn', cls: 'missed_turn', turnMs: 5000, thresholdMs: 1500, serverAt: null,
    sum: { deliveryMs: 7, renderMs: 90, stallMs: 0, ackMs: 0, watchdog1LateMs: 0, watchdog2LateMs: 0, longTaskMs: 0, probe: 0, pointerDowns: 5, closed: false, hidden: false }, ev: [[0, 21, 5159, 5]] }
  const fmt = (r: any): any => JSON.parse(server.formatBelotLagLogLine(server.parseBelotLagReport(r)!, { now: 1e12, currentConnectionId: 'conn-1', roomMatch: true, seat: 'bottom' }).slice(12))
  const sup = new Array(LAG_TRIGGERS.length).fill(0); sup[LAG_TRIGGERS.indexOf('late_state')] = 3
  const line = fmt({ ...base, sum: { ...base.sum, jsCorrMs: 12 }, ext: { taps: [0, 4, 0, 1, 0, 0], sup } })
  ok(JSON.stringify(line.taps) === '{"bad":4,"other":1}' && JSON.stringify(line.sup) === '{"late_state":3}' && line.sum.jsCorrMs === 12, 'D6 редът показва taps, sup и jsCorrMs с имена', line)
  ok(server.parseBelotLagReport(base) !== null && fmt(base).taps === undefined, 'D6 стар отчет (без ext/jsCorrMs) — валиден, без нови полета')
  const bad = fmt({ ...base, sum: { ...base.sum, jsCorrMs: 1.5 }, ext: { taps: [1, 2], sup: [-1, 0, 0, 0, 0, 0, 0, 0] } })
  ok(bad.taps === undefined && bad.sup === undefined && bad.sum.jsCorrMs === undefined && bad.trigger === 'missed_turn', 'D6 невалидни незадължителни полета се пропускат, отчетът остава', bad)
  ok(fmt({ ...base, ext: { taps: [1000, 0, 0, 0, 0, 0] } }).taps === undefined, 'D6 брояч над тавана — отхвърлен')
}
{
  // D7 — категория на докосването само по атрибутите на целта.
  const el = (map: Record<string, any>) => ({ closest: (selector: string) => map[selector.startsWith('[data-declaration') ? 'dialog' : 'card'] ?? null })
  const card = (active: boolean, disabled: boolean) => ({ classList: { contains: (n: string) => active && n === 'play-hand-card--active' }, hasAttribute: (n: string) => disabled && n === 'disabled' })
  ok(classifyBelotTapTarget(null) === LAG_TAP.other && classifyBelotTapTarget({}) === LAG_TAP.other, 'D7 без елемент → other')
  ok(classifyBelotTapTarget(el({ dialog: {} })) === LAG_TAP.dialog, 'D7 в прозорец → dialog')
  ok(classifyBelotTapTarget(el({ card: card(true, false) })) === LAG_TAP.ok, 'D7 разрешена карта → ok')
  ok(classifyBelotTapTarget(el({ card: card(false, true) })) === LAG_TAP.bad && classifyBelotTapTarget(el({ card: card(true, true) })) === LAG_TAP.bad, 'D7 затъмнена/забранена карта → bad')
  ok(classifyBelotTapTarget(el({})) === LAG_TAP.other, 'D7 друга част на екрана → other')
}

console.log('\n[S] сървър')
const sample = (): any => ({ v: 1, build: '20261201-abc', roomId: '537f4378-375a-4d06-b3cf-072ef3ae34c3', connectionId: 'conn-1', trigger: 'watchdog', cls: 'ws_stuck', turnMs: 5000, thresholdMs: 1500, serverAt: 1_000_000,
  sum: { deliveryMs: 0, renderMs: 10, stallMs: 0, ackMs: 0, watchdog1LateMs: 3, watchdog2LateMs: 4, longTaskMs: 0, probe: 1, pointerDowns: 0, closed: true, hidden: false }, ev: [[-1500, 4, 5, 1], [0, 7, 1500, 3]] })
function createServer(options: { enabled?: () => boolean; now?: () => number; resolve?: (id: string, proof: string) => any } = {}) {
  const lines: string[] = []
  let bodies = 0
  const handler = server.createBelotLagHttpHandler({
    isEnabled: options.enabled ?? (() => true), isAllowedOrigin: (req) => req.headers.origin !== 'https://evil.example', write: (line) => lines.push(line), now: options.now,
    readJsonBody: async (req, max) => { bodies++; let s = ''; for await (const chunk of req) { s += chunk; if (s.length > max) throw new Error('big') } return JSON.parse(s) },
    resolveConnection: options.resolve ?? ((id, proof) => proof === `proof-${id}` ? { profileId: `profile-${id}`, currentRoomId: '537f4378-375a-4d06-b3cf-072ef3ae34c3', currentSeat: 'right' } : null),
  })
  const call = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<number> => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
    const req: any = Object.assign(Readable.from(text === '' ? [] : [text]), { method, headers: { 'content-length': String(text.length), ...headers } })
    let status = 0
    const res: any = { headersSent: false, writableEnded: false, writeHead: (s: number) => { status = s }, end: () => {} }
    return (await handler(req, res, path)) ? status : -1
  }
  const report = (id = 'conn-1', over: any = {}, headers = {}): Promise<number> => call('/api/belot-lag/report', 'POST', { connectionId: id, proof: `proof-${id}`, report: { ...sample(), ...over } }, headers)
  return { lines, call, report, get bodies() { return bodies } }
}
{
  const s = createServer()
  ok(await s.call('/api/other') === -1, 'чужд път не се пипа')
  ok(await s.call('/api/belot-lag/probe') === 204 && s.lines.length === 0, 'пробата → 204, без ред в лога')
  ok(await s.report() === 204 && s.lines.length === 1 && s.lines[0]!.startsWith('[belot-lag] {'), 'валиден отчет → 204 и един ред')
  const line = JSON.parse(s.lines[0]!.slice(12))
  ok(line.room === sample().roomId && line.roomMatch === true && line.seat === 'right' && line.conn === 'conn-1' && line.ev === '-1500 click 5 1|0 watchdog1 1500 3', 'редът е структуриран и четим', line)
  ok(!s.lines[0]!.includes('proof') && !s.lines[0]!.includes('profile'), 'без proof и profileId в лога')
}
{
  const s = createServer()
  const bad: Array<[string, any]> = [['грешен proof', 401], ['непозната причина', 400], ['текст в id', 400], ['нов ред в build', 400], ['много събития', 400], ['непознат код', 400], ['дробно число', 400], ['извън граници', 400], ['липсващ sum', 400], ['масив', 400]]
  const got = [
    await s.call('/api/belot-lag/report', 'POST', { connectionId: 'conn-1', proof: 'x', report: sample() }),
    await s.report('a', { trigger: 'hack' }), await s.report('a', { roomId: 'x y' }), await s.report('a', { build: 'a\n[ws-close]' }),
    await s.report('a', { ev: Array(57).fill([0, 1, 0, 0]) }), await s.report('a', { ev: [[0, 99, 0, 0]] }), await s.report('a', { ev: [[0.5, 1, 0, 0]] }), await s.report('a', { turnMs: 1e12 }),
    await s.report('a', { sum: {} }), await s.call('/api/belot-lag/report', 'POST', [1]),
  ]
  ok(bad.every(([, status], i) => got[i] === status) && s.lines.length === 0, 'невалидните отчети → 401/400 и нито един ред', got)
  ok(await s.report('b', {}, { origin: 'https://evil.example' }) === 400, 'чужд произход → отказ')
  const before = s.bodies
  ok(await s.call('/api/belot-lag/report', 'POST', 'x'.repeat(6_001)) === 413 && s.bodies === before, 'над 6 KB → 413 без четене на тялото')
  ok(await s.call('/api/belot-lag/report', 'GET') === 405 && await s.call('/api/belot-lag/x') === 404, 'методи и пътища')
}
{
  const s = createServer()
  const got = [await s.report(), await s.report(), await s.report()]
  ok(got.join() === '204,204,429' && s.lines.length === 2, 'лимит по профил — 2 в минута', got)
}
{
  const ev = Array.from({ length: 56 }, () => [-599_999, 9, -599_999, 599_999])
  const line = server.formatBelotLagLogLine(server.parseBelotLagReport({ ...sample(), ev })!, { now: 1_000_000, currentConnectionId: 'c', roomMatch: true, seat: 'right' })
  const parsed = JSON.parse(line.slice(12))
  ok(line.length <= server.BELOT_LAG_MAX_LINE_LENGTH && !line.includes('\n') && parsed.dropped > 0 && parsed.trigger === 'watchdog', `най-големият отчет → един ред ≤ ${server.BELOT_LAG_MAX_LINE_LENGTH} знака (${line.length}), валиден JSON`)
  ok(JSON.parse(server.formatBelotLagLogLine(server.parseBelotLagReport({ ...sample(), serverAt: 5 })!, { now: 1e12, currentConnectionId: 'c', roomMatch: false, seat: null }).slice(12)).from === null, 'неправдоподобно сървърно време не се приема')
}
{
  let enabled = true
  const s = createServer({ enabled: () => enabled })
  enabled = false
  ok(await s.report() === 403 && await s.call('/api/belot-lag/probe') === 403 && s.bodies === 0 && s.lines.length === 0, 'изключено → 403 без четене на тялото')
  let t = 0, exists = false, checks = 0
  const sw = server.createBelotLagSwitch({ envValue: undefined, offFile: 'x', now: () => t, exists: () => { checks++; return exists } })
  const first = sw(); for (let i = 0; i < 1000; i++) sw()
  ok(first && checks === 1, 'изключвателят проверява файла най-много веднъж на 30 s', checks)
  exists = true; t = 30_000
  ok(sw() === false, 'файлът изключва без рестарт')
  exists = false; t = 60_000
  ok(sw() === true, 'премахването му включва отново')
  ok(server.createBelotLagSwitch({ envValue: '0', offFile: 'x' })() === false, 'BELOT_LAG_DIAGNOSTICS_ENABLED=0 → изключено')
  ok(/[\\/]server[\\/]database[\\/]diagnostics[\\/]belot-lag\.off$/.test(server.getBelotLagDiagnosticsOffFile()), 'пътят на файла-изключвател', server.getBelotLagDiagnosticsOffFile())
}

console.log('\n[M] масово прекъсване — 1000 клиента')
{
  const worlds: World[] = []
  let seed = 7
  for (let i = 0; i < 1000; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; worlds.push(createWorld({ turnMs: 5_000 })) }
  for (const w of worlds) { w.deliver(w.connectedMessage()); w.state(); w.diag.onSocketClosed() }
  for (const w of worlds) { w.deliver(w.connectedMessage('conn-2')); w.diag.onResumeSent(true); w.deliver({ type: 'room_resumed', roomId: 'room-1' }); w.state() }
  for (const w of worlds) { await w.advance(5_000); w.state(); await w.advance(20_000) }
  const total = worlds.reduce((n, w) => n + w.posts.length, 0)
  ok(total === 1000 && worlds.every((w) => w.posts.length === 1 && w.probes === 0), 'по един отчет на клиент, без проби и повторения', total)
  let t = 0
  const s = createServer({ now: () => t })
  const statuses: Record<number, number> = {}
  const startedAt = performance.now()
  for (let i = 0; i < 1000; i++) { t = Math.floor(i * 15); const st = await s.report(`c${i}`); statuses[st] = (statuses[st] ?? 0) + 1 }
  const tookMs = performance.now() - startedAt
  ok(statuses[204] === server.BELOT_LAG_ADMISSIONS_PER_MINUTE && statuses[429] === 1000 - server.BELOT_LAG_ADMISSIONS_PER_MINUTE && s.bodies === server.BELOT_LAG_ADMISSIONS_PER_MINUTE, '1000 отчета за 15 s → прочетени 60, останалите 429 преди тялото', statuses)
  ok(s.lines.length === server.BELOT_LAG_LINES_PER_MINUTE, `в лога — ${server.BELOT_LAG_LINES_PER_MINUTE} реда`, s.lines.length)
  console.log(`        обработка на 1000 заявки: ${tookMs.toFixed(1)} ms общо (${(tookMs).toFixed(2)} µs/заявка)`)
  t = 61_000
  await s.report('later')
  ok(s.lines.some((l) => l.includes('"suppressed":40')), 'пропуснатите редове са отчетени с един обобщаващ ред', s.lines.slice(-2))
  let day = 0
  const d = createServer({ now: () => day })
  for (let i = 0; i < 1500; i++) { day = i * 30_000; await d.report(`p${i}`) }
  ok(d.lines.filter((l) => !l.includes('suppressed')).length === server.BELOT_LAG_LINES_PER_DAY, 'денонощен таван на редовете', d.lines.length)
}

console.log('\n[I] изолация')
{
  const controller = readFileSync('src/app/activeRoom/createActiveRoomFlowController.ts', 'utf8')
  const num = (name: string): number => Number((new RegExp(`const ${name} = ([0-9_.]+)`).exec(controller)?.[1] ?? 'NaN').replaceAll('_', ''))
  const max = num('PLAY_RESPONSE_WATCHDOG_MS'), min = num('SUBMIT_WATCHDOG_MIN_MS'), f = num('SUBMIT_WATCHDOG_TURN_FRACTION')
  ok([3_000, 5_000, 10_000, 15_000, 60_000].every((turn) => getLagThresholdMs(turn) === Math.min(max, Math.max(min, Math.round(turn * f)))) && num('BID_RESPONSE_WATCHDOG_MS') === max, 'прагът съвпада с реалния submit_watchdog')
  ok(num('BID_RESYNC_RESPONSE_TIMEOUT_MS') === LAG_WATCHDOG2_MS, 'вторият watchdog срок съвпада')
  ok(!/[bB]elotLag|lagDiagnostics/.test(controller), 'контролерът на масата не знае за диагностиката')
  ok(Object.entries(LAG_EVENT).every(([name, code]) => server.LAG_EVENT_NAMES[code] === name) && server.LAG_EVENT_NAMES.length === Object.keys(LAG_EVENT).length + 1, 'кодовете на клиента и имената на сървъра съвпадат')
  ok(Object.entries(LAG_TAP).every(([name, i]) => server.BELOT_LAG_TAP_NAMES[i] === name) && server.BELOT_LAG_TAP_NAMES.length === Object.keys(LAG_TAP).length, 'видовете докосвания на клиента и сървъра съвпадат')
  const playing = readFileSync('src/app/activeRoom/renderPlayingScreen.ts', 'utf8')
  ok(!/[bB]elotLag|lagDiagnostics/.test(playing) && (playing.match(/reportBelotHandTapOutcome\(/g) ?? []).length === 5, 'ръката съобщава само изхода на click (5 места), без връзка с диагностиката')
  const serverSource = readFileSync('server/src/diagnostics/belotLagDiagnostics.ts', 'utf8')
  ok(!/sqlite|\.prepare\(|setInterval|writeFile|appendFile/i.test(serverSource), 'сървърната част е без SQLite, файлове и таймери')
}

console.log('\n[P] цена на записа')
{
  const w = createWorld()
  await start(w)
  const messages = Array.from({ length: 1000 }, () => ({ type: 'room_snapshot', roomId: 'room-1', roomStatus: 'playing', yourSeat: 'right', isGuestTrial: false, seats: [{ seat: 'bottom', isControlledByBot: false }, { seat: 'left', isControlledByBot: false }, { seat: 'top', isControlledByBot: false }, { seat: 'right', isControlledByBot: false }], game: { authoritativePhase: 'playing', humanTurnTimeoutMs: 15000, serverNow: w.serverBase + w.now - 30, timerDeadlineAt: 1, playing: { currentTurnSeat: 'bottom' } } })) as any[]
  for (let i = 0; i < 50; i++) for (const m of messages) { w.diag.onMessageBefore(m); w.diag.onMessageAfter(m) }
  const t0 = performance.now()
  for (let i = 0; i < 200; i++) for (const m of messages) { w.diag.onMessageBefore(m); w.diag.onMessageAfter(m) }
  const ns = (performance.now() - t0) / 200_000 * 1e6
  ok(ns < 20_000, `запис на едно състояние: ${ns.toFixed(0)} ns`)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

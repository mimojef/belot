/**
 * reproWsMassReconnectLoad.ts — възпроизвеждане (НЕ pass/fail тест) на блокирането
 * на сървъра при масово прекъсване на WebSocket връзки. Констатации и измервания:
 * docs/ws-mass-reconnect-quadratic-load.md.
 *
 * Реален компилиран сървър + worker с изолирана база (svaraRealIntegrationHarness),
 * Белот мач с 4 WS играчи, наблюдател с ping на 20 ms. Натоварването е в отделен
 * процес (reproWsMassReconnectLoadWorker.mjs) — N гост WS връзки:
 *   1) свързване; 2) всички прекъсват (1006) и се свързват наново — контрола без
 *   HTTP; 3) същото + N проби /api/belot-lag/probe (ако endpoint-ът съществува);
 *   4) повторение на контролата.
 *
 * Изисква build на сървъра (server/dist). Около 1,5 мин.
 *   npx tsx scripts/reproWsMassReconnectLoad.ts [N=1000]
 *   WS_REPRO_CPU_PROF=<папка>  -> CPU профили на сървъра (main + worker) при спиране
 *   WS_REPRO_SERVER_LOG=<файл> -> пълният изход на сървъра
 */
import { execSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, waitForHarnessCondition } from './svaraRealIntegrationHarness.js'

const root = process.cwd()
const WebSocket = createRequire(join(root, 'server/package.json'))('ws')
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const N = Number(process.argv[2] ?? 1000)
const cpuProfDir = process.env.WS_REPRO_CPU_PROF

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, cpuProfDir ? { extraEnv: { NODE_OPTIONS: `--cpu-prof --cpu-prof-dir=${cpuProfDir}` } } : {})
const port: number = backend.port
const pid = backend.child.pid!
const db = <T>(f: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 8000 } as any); try { return f(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

/** CPU секунди и памет (MB) на сървърния процес. */
function proc(): { cpuS: number; memMb: number } {
  try {
    if (process.platform === 'win32') {
      const out = execSync(`powershell -NoProfile -Command "$p=Get-Process -Id ${pid}; '{0}|{1}' -f $p.CPU,$p.WorkingSet64"`).toString().trim()
      const [cpu, mem] = out.split('|').map((x) => Number(x.replace(',', '.')))
      return { cpuS: cpu!, memMb: mem! / 1048576 }
    }
    const [time, rss] = execSync(`ps -p ${pid} -o cputimes=,rss=`).toString().trim().split(/\s+/)
    return { cpuS: Number(time), memMb: Number(rss) / 1024 }
  } catch {
    return { cpuS: NaN, memMb: NaN }
  }
}

// ─── Белот мач: 4 WS играчи, автоматична игра ───────────────────────────────
async function register(): Promise<{ cookie: string }> {
  const r = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `repro-${randomUUID()}@example.test`, password: 'ReproTest1!', displayName: `R${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
  const body = (await r.json()) as any
  if (!body.session) throw new Error(`регистрация: ${r.status} ${JSON.stringify(body)}`)
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 900000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 900000').run(body.session.profile.profileId))
  return { cookie: r.headers.getSetCookie()[0]!.split(';')[0]! }
}
/** Забавяне „ход → следващо състояние“. */
const actions: Array<{ at: number; ms: number }> = []
function player(u: { cookie: string }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: u.cookie } })
  const st: any = { ws, memo: '', pendingAt: 0, hello: null, room: null, snap: null }
  ws.on('message', (d: any) => {
    const m = JSON.parse(d.toString())
    if (m.type === 'connected') st.hello = m
    if (m.type === 'private_room_updated' || m.type === 'private_room_created') st.room = m
    if (m.type !== 'room_snapshot') return
    const now = performance.now()
    if (st.pendingAt) { actions.push({ at: now, ms: now - st.pendingAt }); st.pendingAt = 0 }
    st.snap = m
    const g = m.game
    if (!g) return
    const key = JSON.stringify([g.authoritativePhase, g.timerDeadlineAt, g.bidding?.entries?.length, g.playing?.currentTrickPlays?.length])
    if (st.memo === key) return
    const send = (x: unknown): void => { st.memo = key; setTimeout(() => { st.pendingAt = performance.now(); ws.send(JSON.stringify(x)) }, 200) }
    if (g.cutting?.canSubmitCut) send({ type: 'submit_cut_index', roomId: m.roomId, cutIndex: 12 })
    else if (g.authoritativePhase === 'bidding' && g.bidding?.canSubmitBid) send({ type: 'submit_bid_action', roomId: m.roomId, action: g.bidding.validActions?.suits?.clubs ? { type: 'suit', suit: 'clubs' } : { type: 'pass' } })
    else if (g.playing?.sweepOffer && g.playing.sweepOffer.seat === m.yourSeat) send({ type: 'submit_sweep_decision', roomId: m.roomId, decision: 'decline' })
    else if (g.authoritativePhase === 'playing' && g.playing?.currentTurnSeat === m.yourSeat && g.playing?.validCardIds?.length) send({ type: 'submit_play_card', roomId: m.roomId, cardId: g.playing.validCardIds[0] })
  })
  return st
}
const seats = [] as any[]
for (let i = 0; i < 4; i++) seats.push(player(await register()))
await waitForHarnessCondition('играчи', () => seats.every((s) => s.hello !== null), 15_000)
seats[0].ws.send(JSON.stringify({ type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, manualStart: false, humanTurnTimeoutMs: 15_000, invitePartner: false }))
await waitForHarnessCondition('стая', () => seats[0].room !== null, 10_000)
const room = seats[0].room.room ?? seats[0].room
const privateRoomId = room.privateRoomId ?? room.id ?? room.roomId
for (const [i, [team, slotIndex]] of ([['A', 1], ['B', 0], ['B', 1]] as const).entries()) {
  seats[i + 1].ws.send(JSON.stringify({ type: 'join_private_room', privateRoomId, team, slotIndex }))
  await pause(250)
}
await waitForHarnessCondition('мачът тече', () => seats[0].snap?.game?.authoritativePhase === 'playing', 90_000)

// ─── Наблюдател: ping на 20 ms ──────────────────────────────────────────────
const pings: Array<{ at: number; rtt: number }> = []
const observer = new WebSocket(`ws://127.0.0.1:${port}/ws`)
await new Promise((res) => observer.on('open', res))
let pingSentAt = 0
observer.on('message', (d: any) => {
  if (JSON.parse(d.toString()).type !== 'pong' || pingSentAt === 0) return
  const now = performance.now()
  pings.push({ at: now, rtt: now - pingSentAt })
  pingSentAt = 0
})
const pingTimer = setInterval(() => {
  if (pingSentAt !== 0) return
  pingSentAt = performance.now()
  observer.send(JSON.stringify({ type: 'ping' }))
}, 20)

// ─── Натоварване ───────────────────────────────────────────────────────────
const worker = fork(new URL('./reproWsMassReconnectLoadWorker.mjs', import.meta.url), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
function load(cmd: string, extra: Record<string, unknown> = {}): Promise<any> {
  return new Promise((res) => {
    worker.once('message', res)
    worker.send({ cmd, n: N, port, wsModule: join(root, 'server/package.json'), ...extra })
  })
}
const pct = (xs: number[], p: number): number => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : NaN }
const f = (x: number): string => x.toFixed(1)
const probeAvailable = (await fetch(`http://127.0.0.1:${port}/api/belot-lag/probe`)).status === 204

async function measure(name: string, cmd: string, extra: Record<string, unknown> = {}): Promise<void> {
  await pause(3_000)
  const base0 = performance.now()
  await pause(3_000)
  const baseline = pings.filter((p) => p.at >= base0).map((p) => p.rtt)
  const before = proc()
  const t0 = performance.now()
  const res = await load(cmd, extra)
  const loadMs = performance.now() - t0
  await pause(4_000)
  const after = proc()
  const inWindow = <T extends { at: number }>(xs: T[]): T[] => xs.filter((x) => x.at >= t0 && x.at <= t0 + loadMs + 1_000)
  const during = inWindow(pings).map((p) => p.rtt)
  const acts = inWindow(actions).map((a) => a.ms)
  console.log(`\n[${name}]`)
  console.log(`  WS свързани ${res.wsConnected}/${N}; грешки ${JSON.stringify(res.wsErrors)}; проби ${JSON.stringify(res.statuses)}; продължителност ${f(loadMs)} ms`)
  console.log(`  ping: база max ${f(Math.max(...baseline))} ms; по време p50 ${f(pct(during, 0.5))} / p99 ${f(pct(during, 0.99))} / max ${f(Math.max(...during))} ms`)
  console.log(`  ход → състояние по време: ${acts.length ? `max ${f(Math.max(...acts))} ms (${acts.length})` : 'няма ход в прозореца'}`)
  console.log(`  сървър: CPU +${f((after.cpuS - before.cpuS) * 1000)} ms; памет ${f(before.memMb)} → ${f(after.memMb)} MB`)
}

console.log(`сървър pid ${pid}, порт ${port}, N=${N}; мачът тече; проба ${probeAvailable ? 'има' : 'няма'}`)
await measure(`1) ${N} WS се свързват`, 'connect')
await measure(`2) ${N} WS прекъсват (1006) и се свързват наново — контрола без HTTP`, 'reconnect')
if (probeAvailable) {
  await pause(61_000) // лимитът на пробите е за минута
  await measure(`3) същото + ${N} проби едновременно`, 'reconnect', { probes: true })
}
await measure('4) повторение на контролата', 'reconnect')
await load('close')
worker.kill()
clearInterval(pingTimer)
for (const s of seats) s.ws.terminate()
observer.terminate()
if (process.env.WS_REPRO_SERVER_LOG) writeFileSync(process.env.WS_REPRO_SERVER_LOG, backend.output())
await backend.stop()
await isolated.cleanup()
process.exit(0)

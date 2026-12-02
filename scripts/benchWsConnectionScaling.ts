/**
 * benchWsConnectionScaling.ts — сравнително измерване (НЕ pass/fail тест) на
 * сървъра при N WebSocket връзки: преди/след O(1) оптимизацията на
 * serverState.connections (docs/ws-mass-reconnect-quadratic-load.md).
 *
 * Реален компилиран сървър + worker с изолирана база (svaraRealIntegrationHarness)
 * от --project-root (напр. worktree на чистия commit). Статистиката на сървъра
 * (event loop delay, CPU, RSS, брой close/connect) идва от
 * benchWsConnectionScalingStats.mjs, заредено само в изолираното копие.
 *
 * Един пуск = един сървър, един N, един вид връзки (guest | auth):
 *   0) 5 Белот мача с 20 влезли играчи (автоматична игра, ход на 200 ms);
 *      наблюдател с ping на 20 ms;
 *   A) N връзки се свързват (партиди по 100); прозорец + 10 s;
 *   B) стабилно натоварване 30 s: всяка връзка праща ping на 6,5 s;
 *   C) масово прекъсване (1006): всички N + 8-те играчи от 2 мача, после
 *      N повторно свързване (повторни опити при ECONNREFUSED, като клиент);
 *      прозорец до обработката на всички close + 10 s.
 * Резултатът (JSON) се добавя към --out.
 *
 *   npx tsx scripts/benchWsConnectionScaling.ts --project-root=<път> --n=1000 --kind=auth --label=after --out=<файл>
 * Изисква server/dist в --project-root.
 */
import { fork } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, waitForHarnessCondition } from './svaraRealIntegrationHarness.js'

const arg = (name: string, fallback?: string): string => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  if (hit) return hit.slice(name.length + 3)
  if (fallback === undefined) throw new Error(`липсва --${name}`)
  return fallback
}
const benchDir = resolve(import.meta.dirname)
const projectRoot = resolve(arg('project-root', process.cwd()))
const N = Number(arg('n'))
const kind = arg('kind') as 'guest' | 'auth'
const label = arg('label')
const outFile = resolve(arg('out'))
const STEADY_MS = Number(arg('steady-ms', '30000'))
const HEARTBEAT_MS = 6_500
const MATCHES = 5
const STORM_MATCHES = 2 // играчите от първите 2 мача прекъсват заедно с N
const wsModulePath = join(projectRoot, 'server/package.json')
const WebSocket = createRequire(wsModulePath)('ws')
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const pct = (xs: number[], p: number): number | null => { if (xs.length === 0) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]! }
const maxOf = (xs: number[]): number | null => (xs.length ? Math.max(...xs) : null)
const r1 = (x: number | null): number | null => (x === null ? null : Math.round(x * 10) / 10)

// ─── Изолиран сървър със статистика ─────────────────────────────────────────
const isolated = await createIsolatedSvaraRoot(projectRoot)
const statsFile = join(isolated.root, 'bench-stats.jsonl')
await copyFile(join(benchDir, 'benchWsConnectionScalingStats.mjs'), join(isolated.root, 'bench-stats.mjs'))
writeFileSync(isolated.runnerPath, "import './bench-stats.mjs';\nimport './backend-hooks.mjs';\nawait import('./server/dist/index.js');\n")
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: { WS_BENCH_STATS_FILE: statsFile } })
const port: number = backend.port
const result: Record<string, unknown> = { label, kind, n: N, projectRoot, at: new Date().toISOString() }

type Stat = { t: number; elMax: number; elP99: number; elMean: number; cpuUs: number; rss: number; heap: number; closes: number; lastCloseAt: number; connects: number; authConnects: number; lastConnectAt: number }
function readStats(): Stat[] {
  if (!existsSync(statsFile)) return []
  return readFileSync(statsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Stat)
}
function lastStat(): Stat {
  const s = readStats()
  if (s.length === 0) throw new Error('няма статистика от сървъра')
  return s[s.length - 1]!
}
/** Сървърна статистика за прозорец [fromEpoch, toEpoch]. */
function serverWindow(fromEpoch: number, toEpoch: number) {
  const all = readStats()
  const inWin = all.filter((s) => s.t >= fromEpoch && s.t <= toEpoch + 200)
  const before = [...all].reverse().find((s) => s.t < fromEpoch) ?? inWin[0]
  const after = inWin[inWin.length - 1] ?? before
  const wallMs = (after?.t ?? toEpoch) - (before?.t ?? fromEpoch)
  const cpuMs = before && after ? (after.cpuUs - before.cpuUs) / 1000 : NaN
  return {
    elMaxMs: r1(maxOf(inWin.map((s) => s.elMax))),
    elP99MaxMs: r1(maxOf(inWin.map((s) => s.elP99))),
    elMeanMs: r1(inWin.length ? inWin.reduce((a, s) => a + s.elMean, 0) / inWin.length : null),
    cpuMs: Math.round(cpuMs),
    cpuPct: wallMs > 0 ? r1((cpuMs / wallMs) * 100) : null,
    rssStartMb: before ? r1(before.rss / 1048576) : null,
    rssPeakMb: r1(maxOf(inWin.map((s) => s.rss / 1048576))),
    rssEndMb: after ? r1(after.rss / 1048576) : null,
  }
}

const db = <T>(f: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 15_000 } as any); try { return f(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

// ─── Профили: 1 шаблон по HTTP, останалите — клонинги в изолираната база ─────
const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `bench-${randomUUID()}@example.test`, password: 'BenchTest1!', displayName: `T${randomUUID().slice(0, 8)}`, gender: 'male', visitorId: randomUUID() }) })
const regBody = (await reg.json()) as any
if (!regBody.session) throw new Error(`регистрация: ${reg.status} ${JSON.stringify(regBody)}`)
const templateProfileId: string = regBody.session.profile.profileId
const [cookieName, templateToken] = reg.headers.getSetCookie()[0]!.split(';')[0]!.split('=') as [string, string]
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')
db((d) => {
  const row = d.prepare('SELECT token_lookup_hash FROM account_sessions WHERE profile_id = ?').get(templateProfileId) as any
  if (row?.token_lookup_hash !== sha256(decodeURIComponent(templateToken))) throw new Error('бисквитката не е суров token — клонирането не е приложимо')
})

function cloneProfiles(count: number): Array<{ profileId: string; cookie: string }> {
  return db((d) => {
    const uniqueColumns = (table: string): Set<string> => {
      const cols = new Set<string>()
      for (const idx of d.prepare(`PRAGMA index_list(${table})`).all() as any[]) {
        if (idx.unique) for (const c of d.prepare(`PRAGMA index_info(${idx.name})`).all() as any[]) cols.add(c.name)
      }
      return cols
    }
    const insert = (table: string, row: Record<string, unknown>): void => {
      const cols = Object.keys(row)
      d.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...(cols.map((c) => row[c]) as any[]))
    }
    const suffixUnique = (table: string, row: Record<string, unknown>, fixed: string[], suffix: string): Record<string, unknown> => {
      const next = { ...row }
      for (const col of uniqueColumns(table)) {
        if (fixed.includes(col) || next[col] === null || next[col] === undefined) continue
        next[col] = `${String(next[col])}-${suffix}`
      }
      return next
    }
    const session = d.prepare('SELECT * FROM account_sessions WHERE profile_id = ?').get(templateProfileId) as Record<string, unknown>
    const account = d.prepare('SELECT * FROM accounts WHERE account_id = ?').get(session.account_id as string) as Record<string, unknown>
    const profile = d.prepare('SELECT * FROM profiles WHERE profile_id = ?').get(templateProfileId) as Record<string, unknown>
    const out: Array<{ profileId: string; cookie: string }> = []
    d.exec('BEGIN')
    for (let i = 0; i < count; i += 1) {
      const accountId = randomUUID()
      const profileId = randomUUID()
      const token = randomBytes(32).toString('base64url')
      const suffix = `${i}${accountId.slice(0, 6)}`
      insert('accounts', suffixUnique('accounts', { ...account, account_id: accountId, email: `bench-${suffix}@example.test` }, ['account_id', 'email'], suffix))
      const displayName = `B${suffix}`
      insert('profiles', suffixUnique('profiles', { ...profile, profile_id: profileId, account_id: accountId, display_name: displayName, normalized_display_name: displayName.toLowerCase() }, ['profile_id', 'display_name', 'normalized_display_name'], suffix))
      insert('account_sessions', suffixUnique('account_sessions', { ...session, session_id: randomUUID(), account_id: accountId, profile_id: profileId, token_hash: sha256(`legacy:${token}`), token_lookup_hash: sha256(token) }, ['session_id', 'token_hash', 'token_lookup_hash'], suffix))
      out.push({ profileId, cookie: `${cookieName}=${token}` })
    }
    d.exec('COMMIT')
    return out
  })
}

const playerProfiles = cloneProfiles(MATCHES * 4)
db((d) => { for (const p of playerProfiles) d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 900000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 900000').run(p.profileId) })
const loadCookies: Array<string | null> = kind === 'auth' ? cloneProfiles(N).map((p) => p.cookie) : new Array(N).fill(null)

// ─── 5 Белот мача, автоматична игра ────────────────────────────────────────
const actions: Array<{ at: number; ms: number; match: number }> = []
function player(cookie: string, match: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const st: any = { ws, memo: '', pendingAt: 0, hello: null, room: null, snap: null, match }
  ws.on('error', () => {})
  ws.on('message', (data: any) => {
    const m = JSON.parse(data.toString())
    if (m.type === 'connected') st.hello = m
    if (m.type === 'private_room_updated' || m.type === 'private_room_created') st.room = m
    if (m.type !== 'room_snapshot') return
    const now = performance.now()
    if (st.pendingAt) { actions.push({ at: now, ms: now - st.pendingAt, match }); st.pendingAt = 0 }
    st.snap = m
    const g = m.game
    if (!g) return
    const key = JSON.stringify([g.authoritativePhase, g.timerDeadlineAt, g.bidding?.entries?.length, g.playing?.currentTrickPlays?.length])
    if (st.memo === key) return
    const send = (x: unknown): void => { st.memo = key; setTimeout(() => { if (ws.readyState !== 1) return; st.pendingAt = performance.now(); ws.send(JSON.stringify(x)) }, 200) }
    if (g.cutting?.canSubmitCut) send({ type: 'submit_cut_index', roomId: m.roomId, cutIndex: 12 })
    else if (g.authoritativePhase === 'bidding' && g.bidding?.canSubmitBid) send({ type: 'submit_bid_action', roomId: m.roomId, action: g.bidding.validActions?.suits?.clubs ? { type: 'suit', suit: 'clubs' } : { type: 'pass' } })
    else if (g.playing?.sweepOffer && g.playing.sweepOffer.seat === m.yourSeat) send({ type: 'submit_sweep_decision', roomId: m.roomId, decision: 'decline' })
    else if (g.authoritativePhase === 'playing' && g.playing?.currentTurnSeat === m.yourSeat && g.playing?.validCardIds?.length) send({ type: 'submit_play_card', roomId: m.roomId, cardId: g.playing.validCardIds[0] })
  })
  return st
}
const seats: any[] = playerProfiles.map((p, i) => player(p.cookie, Math.floor(i / 4)))
await waitForHarnessCondition('играчи', () => seats.every((s) => s.hello !== null), 30_000)
for (let match = 0; match < MATCHES; match += 1) {
  const four = seats.slice(match * 4, match * 4 + 4)
  four[0].ws.send(JSON.stringify({ type: 'create_private_room', stake: 5000, isLocked: false, waitMinutes: 15, manualStart: false, humanTurnTimeoutMs: 15_000, invitePartner: false }))
  await waitForHarnessCondition(`стая ${match}`, () => four[0].room !== null, 10_000)
  const room = four[0].room.room ?? four[0].room
  const privateRoomId = room.privateRoomId ?? room.id ?? room.roomId
  for (const [i, [team, slotIndex]] of ([['A', 1], ['B', 0], ['B', 1]] as const).entries()) {
    four[i + 1].ws.send(JSON.stringify({ type: 'join_private_room', privateRoomId, team, slotIndex }))
    await pause(250)
  }
}
await waitForHarnessCondition('мачовете текат', () => seats.every((s) => s.snap?.game?.authoritativePhase === 'playing' || s.snap?.game?.authoritativePhase === 'bidding' || s.snap?.game?.authoritativePhase === 'cutting'), 120_000)

// ─── Наблюдател: ping на 20 ms ──────────────────────────────────────────────
const pings: Array<{ at: number; rtt: number }> = []
const observer = new WebSocket(`ws://127.0.0.1:${port}/ws`)
await new Promise((res) => observer.on('open', res))
let pingSentAt = 0
observer.on('message', (data: any) => {
  if (JSON.parse(data.toString()).type !== 'pong' || pingSentAt === 0) return
  const now = performance.now()
  pings.push({ at: now, rtt: now - pingSentAt })
  pingSentAt = 0
})
const pingTimer = setInterval(() => {
  if (pingSentAt !== 0) return
  pingSentAt = performance.now()
  observer.send('{"type":"ping"}')
}, 20)

// ─── Генератор на натоварване ──────────────────────────────────────────────
const worker = fork(join(benchDir, 'benchWsConnectionScalingWorker.mjs'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, WS_MODULE: wsModulePath } })
function load(msg: Record<string, unknown>): Promise<any> {
  return new Promise((res, rej) => {
    worker.once('message', (r: any) => (r.ok ? res(r) : rej(new Error(r.error))))
    worker.send({ wsModule: wsModulePath, port, ...msg })
  })
}
/** Клиентски измервания в прозорец [t0, t1] (performance.now()). */
function clientWindow(t0: number, t1: number, liveMatchesOnly = false) {
  const rtt = pings.filter((p) => p.at >= t0 && p.at <= t1).map((p) => p.rtt)
  const act = actions.filter((a) => a.at >= t0 && a.at <= t1 && (!liveMatchesOnly || a.match >= STORM_MATCHES)).map((a) => a.ms)
  return {
    wsRttP50Ms: r1(pct(rtt, 0.5)), wsRttP99Ms: r1(pct(rtt, 0.99)), wsRttMaxMs: r1(maxOf(rtt)),
    actionCount: act.length, actionP50Ms: r1(pct(act, 0.5)), actionP99Ms: r1(pct(act, 0.99)), actionMaxMs: r1(maxOf(act)),
  }
}
const epochAt = (perf: number): number => Date.now() - (performance.now() - perf)

await pause(3_000)
{
  const t0 = performance.now()
  await pause(5_000)
  result.idle = { ...clientWindow(t0, performance.now()), ...serverWindow(epochAt(t0), Date.now()) }
}

// A) свързване
{
  const t0 = performance.now()
  const t0Epoch = Date.now()
  const r = await load({ cmd: 'connect', cookies: loadCookies, batch: 100 })
  await pause(10_000) // игровите ходове идват на пакети (паузи между раздаванията)
  const s = lastStat()
  result.connect = { client: r, ...clientWindow(t0, performance.now()), ...serverWindow(t0Epoch, Date.now()), serverAuthConnects: s.authConnects }
}

// B) стабилно натоварване с heartbeat
{
  const hb = await load({ cmd: 'heartbeat', intervalMs: HEARTBEAT_MS })
  await pause(HEARTBEAT_MS) // всички клиенти вече пращат
  const t0 = performance.now()
  const t0Epoch = Date.now()
  await pause(STEADY_MS)
  result.steady = { clients: hb.clients, msgPerSec: r1(hb.clients / (HEARTBEAT_MS / 1000)), ...clientWindow(t0, performance.now()), ...serverWindow(t0Epoch, Date.now()) }
  await load({ cmd: 'stopHeartbeat' })
}

// C) масово прекъсване + повторно свързване
{
  await pause(3_000)
  const closesBefore = lastStat().closes
  const stormPlayers = seats.filter((s) => s.match < STORM_MATCHES && s.ws.readyState === 1)
  const t0 = performance.now()
  for (const s of stormPlayers) s.ws.terminate()
  const r = await load({ cmd: 'reconnect' })
  const expectedCloses = r.previouslyConnected + stormPlayers.length
  let lastStatSeen = lastStat()
  try {
    await waitForHarnessCondition('всички close обработени', () => { lastStatSeen = lastStat(); return lastStatSeen.closes - closesBefore >= expectedCloses }, 120_000)
  } catch {
    // отчита се като непълно
  }
  await pause(10_000) // игровите ходове идват на пакети (паузи между раздаванията)
  const processed = lastStatSeen.closes - closesBefore
  result.storm = {
    client: r,
    expectedCloses,
    processedCloses: processed,
    closeProcessingMs: processed >= expectedCloses ? lastStatSeen.lastCloseAt - Math.min(r.t0Epoch, epochAt(t0)) : null,
    ...clientWindow(t0, performance.now(), true),
    ...serverWindow(Math.min(r.t0Epoch, epochAt(t0)), Date.now()),
  }
}

result.serverErrors = (backend.output().match(/\[ws\] disconnect error|\[ws-handler-error\]|Error: /g) ?? []).length
await load({ cmd: 'close' })
worker.kill()
clearInterval(pingTimer)
for (const s of seats) s.ws.terminate()
observer.terminate()
appendFileSync(outFile, `${JSON.stringify(result)}\n`)
console.log(JSON.stringify(result, null, 1))
await backend.stop()
await isolated.cleanup()
process.exit(0)

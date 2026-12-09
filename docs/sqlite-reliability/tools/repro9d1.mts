// Етап 9Д.1 — локално възпроизвеждане: неуспешен запис на игрови snapshot при
// чужда SQLite връзка със задържана write транзакция (BEGIN IMMEDIATE).
// Реален сървър (изолирано копие на src/dist/migrations, нова синтетична база),
// реални HTTP регистрации и WebSocket клиенти. Продуктовият код не се променя.
import { createRequire } from 'node:module'
import { spawn, type ChildProcess } from 'node:child_process'
import { cp, mkdir, symlink, writeFile, appendFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { verifyVerificationCode } from '../../Project/belot-v2/server/src/db/authHelpers.js'

const SECRET = 'repro-9d1-secret-2026-1234567890abcdef'
const SERVER_ROOT = 'D:/Project/belot-v2/server'
const require = createRequire(join(SERVER_ROOT, 'package.json'))
const WebSocket = require('ws')

const RUN = join('D:/tmp/sqlite-9d1', `run-${Date.now()}`)
const serverDir = join(RUN, 'server')
const dbFile = join(serverDir, 'database/data/belot-v2.sqlite')
const LOG = join(RUN, 'timeline.log')
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const T0 = Date.now()
async function rfetch(url: string, init?: any): Promise<Response> {
  for (let i = 0; ; i++) { try { return await fetch(url, { ...init, headers: { ...(init?.headers ?? {}), Connection: 'close' } }) } catch (e) { if (i >= 4) throw e; await new Promise((r) => setTimeout(r, 300)) } }
}
for (const ev of ['uncaughtException', 'unhandledRejection'] as const) process.on(ev, (e: any) => { console.error('FATAL', e); try { child?.kill('SIGKILL') } catch {} process.exit(2) })
const ts = () => ((Date.now() - T0) / 1000).toFixed(2).padStart(7)
async function log(...parts: unknown[]) {
  const line = `[${ts()}] ${parts.map((p) => typeof p === 'string' ? p : JSON.stringify(p)).join(' ')}`
  console.log(line); await appendFile(LOG, line + '\n')
}
const results: Array<{ id: string; ok: boolean; detail: string }> = []
async function record(id: string, ok: boolean, detail: string) { results.push({ id, ok, detail }); await log(`RESULT ${ok ? 'CONFIRMED' : 'NOT-CONFIRMED'} ${id}: ${detail}`) }
async function waitFor<T>(label: string, fn: () => T | undefined | false | null, timeoutMs = 20000, stepMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { const v = fn(); if (v) return v as T; await sleep(stepMs) }
  throw new Error(`timeout: ${label}`)
}

// ─── Изолиран сървър ─────────────────────────────────────────────────────────
await mkdir(join(serverDir, 'database/data'), { recursive: true })
for (const f of ['src', 'dist', 'database/migrations']) await cp(join(SERVER_ROOT, f), join(serverDir, f), { recursive: true, preserveTimestamps: true })
await cp(join(SERVER_ROOT, 'package.json'), join(serverDir, 'package.json'))
await symlink(join(SERVER_ROOT, 'node_modules'), join(serverDir, 'node_modules'), 'junction')
await symlink(join(SERVER_ROOT, '..', 'node_modules'), join(RUN, 'node_modules'), 'junction')
await writeFile(LOG, '')

const port = await new Promise<number>((done, reject) => {
  const s = createServer(); s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const a = s.address() as any; s.close(() => done(a.port)) })
})
let child: ChildProcess | null = null
let serverOut = ''
let startNo = 0
async function startServer() {
  startNo++
  serverOut = ''
  const outFile = join(RUN, `server-${startNo}.log`)
  // Един процес (node --import tsx), за да може „срив“ да убие реално сървъра.
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), SVARA_TEST_ENABLED: '1', NODE_ENV: 'development',
      PASSWORD_RESET_RATE_LIMIT_SECRET: SECRET, BELOT_GAME_WORKER_COUNT: '1' },
  })
  const onData = (c: Buffer) => { const s = c.toString(); serverOut += s; void appendFile(outFile, s) }
  child.stdout!.on('data', onData); child.stderr!.on('data', onData)
  await waitFor('health', () => child!.exitCode === null ? undefined : (() => { throw new Error('server exited\n' + serverOut) })(), 10).catch(() => {})
  const end = Date.now() + 60000
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error('server exited:\n' + serverOut.slice(-3000))
    try { const h = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as any; if (h.ok && (h.gameWorkerLifecycle?.state === 'ready' || h.gameWorkerPool?.state === 'ready')) break } catch { /* starting */ }
    await sleep(150)
  }
  await log(`server start #${startNo} pid=${child.pid}`)
}
let monPhase: number | null = null // момент (ms) на последния запис в monitoring_history
async function learnMonitoringPhase() {
  monPhase = null
  const count = () => { try { return q('SELECT COUNT(*) n FROM monitoring_history')[0].n as number } catch { return -1 } }
  const c0 = count()
  const end = Date.now() + 75000
  while (Date.now() < end) { const c = count(); if (c !== c0) { monPhase = Date.now(); await log(`monitoring timer phase learned (rows ${c0}->${c})`); return } await sleep(100) }
  await log('monitoring timer phase NOT learned')
}
async function waitSafeWindow(holdMs: number) {
  if (monPhase === null) return
  for (;;) {
    const sinceLast = (Date.now() - monPhase) % 60000
    const untilNext = 60000 - sinceLast
    if (untilNext > holdMs + 2500 && sinceLast > 1500) return
    await sleep(200)
  }
}
async function crashServer() {
  const c = child!; const exited = new Promise<void>((r) => c.once('exit', () => r()))
  c.kill('SIGKILL'); await exited; await log(`server #${startNo} KILLED (симулиран срив/рестарт без нов запис)`)
}
const serverLines = (re: RegExp) => serverOut.split('\n').filter((l) => re.test(l))

// ─── Конкурентна връзка (чужд писач) ─────────────────────────────────────────
let lockDb: DatabaseSync | null = null
let lockWindow: { from: number; to: number | null; label: string } | null = null
const lockWindows: Array<{ from: number; to: number; label: string }> = []
async function lock(label: string, holdMs: number | null = 5000) {
  if (holdMs !== null) await waitSafeWindow(holdMs)
  for (let i = 0; i < 200; i++) {
    try { lockDb = new DatabaseSync(dbFile); lockDb.exec('BEGIN IMMEDIATE'); lockWindow = { from: Date.now(), to: null, label }; await log(`LOCK acquired (${label})`); return } catch { try { lockDb?.close() } catch {} lockDb = null; await sleep(5) }
  }
  throw new Error('could not acquire lock')
}
async function unlock() {
  lockDb!.exec('ROLLBACK'); lockDb!.close(); lockDb = null
  lockWindows.push({ ...lockWindow!, to: Date.now() }); await log(`LOCK released (${lockWindow!.label}, ${Date.now() - lockWindow!.from} ms)`); lockWindow = null
}
function q<T = any>(sql: string, ...params: any[]): T[] {
  const d = new DatabaseSync(dbFile, { readOnly: true })
  try { return d.prepare(sql).all(...params) as T[] } finally { d.close() }
}
function w(sql: string, ...params: any[]) {
  const d = new DatabaseSync(dbFile); d.exec('PRAGMA busy_timeout = 5000')
  try { d.prepare(sql).run(...params) } finally { d.close() }
}

// ─── Клиенти ─────────────────────────────────────────────────────────────────
type Client = { tag: string; profileId: string; cookie: string; ws: any; frames: any[]; auto: boolean; seat?: string; reconnectToken?: string; roomId?: string }
async function register(tag: string, admin = false) {
  w('DELETE FROM registration_rate_limit_events')
  const email = `r9d1-${tag}-${randomUUID().slice(0, 8)}@example.test`
  const res = await rfetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Repro9d1Check!x', displayName: `R${tag}${randomUUID().slice(0, 5)}`, gender: 'male', visitorId: randomUUID() }) })
  const body = await res.json() as any
  const pid = body.pendingRegistrationId
  if (!pid) throw new Error(`register ${tag}: ${JSON.stringify(body)}`)
  const hash = q('SELECT code_hash FROM pending_registrations WHERE pending_registration_id = ?', pid)[0].code_hash
  let code = ''
  for (let i = 0; i < 1_000_000; i++) { const c = String(i).padStart(6, '0'); if (verifyVerificationCode(c, SECRET, hash)) { code = c; break } }
  const vr = await rfetch(`http://127.0.0.1:${port}/api/auth/verify-registration-email`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pendingRegistrationId: pid, code, rememberMe: true }) })
  const vb = await vr.json() as any
  if (vr.status !== 200 || !vb.ok) throw new Error(`verify ${tag}: ${JSON.stringify(vb)}`)
  if (admin) w("UPDATE accounts SET role = 'admin' WHERE email = ?", email)
  return { cookie: vr.headers.getSetCookie()[0]!.split(';')[0]!, profileId: vb.session.profile.profileId as string }
}
function attach(c: Client) {
  c.ws.on('message', (raw: any) => {
    let f: any; try { f = JSON.parse(raw.toString()) } catch { return }
    c.frames.push(f)
    if (f.type === 'room_snapshot') { if (f.yourSeat) c.seat = f.yourSeat; if (f.reconnectToken) c.reconnectToken = f.reconnectToken; c.roomId = f.roomId; drive(c, f) }
  })
  c.ws.on('error', () => {})
}
async function openWs(c: Client) {
  c.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: c.cookie } })
  attach(c)
  await new Promise<void>((r, j) => { c.ws.once('open', () => r()); c.ws.once('error', j) })
}
async function client(tag: string, admin = false): Promise<Client> {
  const u = await register(tag, admin)
  const c: Client = { tag, ...u, ws: null, frames: [], auto: true }
  await openWs(c); return c
}
const send = (c: Client, m: unknown) => c.ws.send(JSON.stringify(m))
const responded = new Set<string>()
function drive(c: Client, f: any) {
  if (!c.auto || !f.game) return
  const g = f.game
  if (g.cutting?.canSubmitCut) { const k = `${c.tag}:cut:${f.roomId}:${g.cutting.deckCount}:${JSON.stringify(f.score ?? null)}`; if (!responded.has(k)) { responded.add(k); send(c, { type: 'submit_cut_index', roomId: f.roomId, cutIndex: Math.max(1, Math.floor(g.cutting.deckCount / 2)) }) } }
  if (g.bidding?.canSubmitBid) {
    const k = `${c.tag}:bid:${f.roomId}:${g.bidding.entries.length}:${JSON.stringify(f.score ?? null)}`
    if (!responded.has(k)) { responded.add(k); send(c, { type: 'submit_bid_action', roomId: f.roomId, action: g.bidding.validActions?.suits?.clubs ? { type: 'suit', suit: 'clubs' } : { type: 'pass' } }) }
  }
  const p = g.playing
  if (p?.sweepOffer && p.sweepOffer.seat === f.yourSeat) { const k = `${c.tag}:sweep:${f.roomId}:${p.sweepOffer.expiresAt}`; if (!responded.has(k)) { responded.add(k); send(c, { type: 'submit_sweep_decision', roomId: f.roomId, decision: 'decline' }) } }
  if (p && p.currentTurnSeat === f.yourSeat && p.validCardIds?.length) {
    const k = `${c.tag}:play:${f.roomId}:${JSON.stringify(f.score?.match ?? f.score ?? null)}:${p.completedTricksCount}:${p.currentTrickPlays.length}`
    if (!responded.has(k)) { responded.add(k); send(c, { type: 'submit_play_card', roomId: f.roomId, cardId: p.validCardIds[0] }) }
  }
}
const last = (c: Client, pred: (f: any) => boolean) => { for (let i = c.frames.length - 1; i >= 0; i--) if (pred(c.frames[i])) return c.frames[i]; return undefined }
const lastRoom = (c: Client, roomId: string) => last(c, (f) => f.type === 'room_snapshot' && f.roomId === roomId)

// ─── Наблюдател на event loop-а (ping RTT) ───────────────────────────────────
const rtt: Array<{ at: number; ms: number }> = []
let observer: Client | null = null
let pingStop = false
async function pingLoop() {
  while (!pingStop) {
    if (observer && observer.ws.readyState === 1) {
      const sentAt = Date.now(); const before = observer.frames.length
      send(observer, { type: 'ping' })
      try { await waitFor('pong', () => observer!.frames.slice(before).some((f) => f.type === 'pong'), 20000, 5); rtt.push({ at: sentAt, ms: Date.now() - sentAt }) } catch { /* server down */ }
      observer.frames = []
    }
    await sleep(100)
  }
}
const maxRttIn = (from: number, to: number) => Math.max(0, ...rtt.filter((r) => r.at >= from - 100 && r.at <= to).map((r) => r.ms))

// ─── DB изглед на Белот стая ─────────────────────────────────────────────────
function dbRoom(roomId: string) {
  const row = q('SELECT room_status, game_phase, state_version, is_active, snapshot_json FROM active_room_snapshots WHERE room_id = ?', roomId)[0]
  if (!row) return null
  const room = JSON.parse(row.snapshot_json); const a = room.game?.authoritativeState
  return { stateVersion: row.state_version, phase: row.game_phase, tricks: a?.playing?.completedTricks?.length ?? null, trickPlays: a?.playing?.currentTrick?.plays?.length ?? null,
    hasCard: (seat: string, cardId: string) => JSON.stringify(a?.hands?.[seat] ?? []).includes(`"${cardId}"`), raw: room }
}

// ═════════════════════════════════════════════════════════════════════════════
await startServer()
observer = await client('obs')
await learnMonitoringPhase()
void pingLoop()
await log(`run dir ${RUN}`)

// ─── БЕЛОТ, стая 1 — 4 човека, частна маса със залог ─────────────────────────
async function belotRoom(prefix: string) {
  const h = [await client(`${prefix}0`), await client(`${prefix}1`), await client(`${prefix}2`), await client(`${prefix}3`)]
  send(h[0]!, { type: 'create_private_room', stake: 5000, isLocked: false })
  const created = await waitFor('private room', () => last(h[0]!, (f) => f.type === 'private_room_updated'))
  const pr = created.room.id
  send(h[1]!, { type: 'join_private_room', privateRoomId: pr, team: 'A', slotIndex: 1 }); await sleep(300)
  send(h[2]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 0 }); await sleep(300)
  send(h[3]!, { type: 'join_private_room', privateRoomId: pr, team: 'B', slotIndex: 1 })
  const full = await waitFor('room full', () => last(h[0]!, (f) => f.type === 'private_room_full'), 15000)
  await log(`${prefix}: Belot room ${full.roomId}`)
  return { h, roomId: full.roomId as string }
}
const phaseOf = (c: Client, roomId: string) => lastRoom(c, roomId)?.game?.authoritativePhase ?? null

{
  const { h, roomId } = await belotRoom('b')
  await waitFor('playing', () => phaseOf(h[0]!, roomId) === 'playing', 60000)
  // S1 — карта при задържан lock (директен submit, fail-open)
  for (const c of h) c.auto = false
  await sleep(1500)
  const turnSnap = await waitFor('someone to play', () => { for (const c of h) { const s = lastRoom(c, roomId); if (s?.game?.playing?.currentTurnSeat === c.seat && s.game.playing.validCardIds?.length) return { c, s } } return undefined }, 20000)
  const actor = turnSnap.c, cardId = turnSnap.s.game.playing.validCardIds[0]
  const before = dbRoom(roomId)!
  const watcher = h.find((c) => c !== actor)!
  const watcherFramesBefore = watcher.frames.length
  await lock('S1 карта')
  const errBefore = serverLines(/\[room-snapshot\] failed to persist/).length
  send(actor, { type: 'submit_play_card', roomId, cardId })
  const seen = await waitFor('broadcast of played card', () => watcher.frames.slice(watcherFramesBefore).find((f) => f.type === 'room_snapshot' && JSON.stringify(f.game?.playing?.currentTrickPlays ?? []).includes(`"${cardId}"`) || JSON.stringify(f.game?.playing?.latestCompletedTrick ?? null).includes(`"${cardId}"`)), 8000).catch(() => null)
  await sleep(300)
  const errAfter = serverLines(/\[room-snapshot\] failed to persist/).length
  const during = dbRoom(roomId)!
  await record('B-S1a карта при lock: RAM + broadcast, без траен запис', !!seen && errAfter > errBefore && during.stateVersion === before.stateVersion && during.hasCard(actor.seat!, cardId),
    `broadcast=${!!seen} persistErrors+${errAfter - errBefore} db.stateVersion ${before.stateVersion}->${during.stateVersion} db.cardStillInHand=${during.hasCard(actor.seat!, cardId)} errLine=${serverLines(/\[room-snapshot\] failed to persist/).slice(-1)[0]?.slice(0, 140)}`)
  const ownAck = last(actor, (f) => f.type === 'error' && f.roomId === undefined)
  await log(`actor error frame after submit: ${JSON.stringify(ownAck ?? null).slice(0, 160)}`)
  await sleep(2500)
  const lockFrom = lockWindow!.from
  await unlock()
  await record('B-S1b event loop при lock (ping RTT max)', true, `${maxRttIn(lockFrom, Date.now())} ms`)
  await sleep(1500)
  const afterRelease = dbRoom(roomId)!
  await log(`след освобождаване, без ново действие: db.stateVersion=${afterRelease.stateVersion} cardInDbHand=${afterRelease.hasCard(actor.seat!, cardId)}`)
  // следващо успешно действие
  for (const c of h) c.auto = true
  for (const c of h) { const s = lastRoom(c, roomId); if (s) drive(c, s) }
  await waitFor('next persisted', () => { const d = dbRoom(roomId)!; return d.stateVersion > before.stateVersion && !d.hasCard(actor.seat!, cardId) ? d : undefined }, 15000).catch(() => null)
  const healed = dbRoom(roomId)!
  await record('B-S1c следващ успешен запис възстановява трайното състояние', healed.stateVersion > before.stateVersion && !healed.hasCard(actor.seat!, cardId), `db.stateVersion=${healed.stateVersion} cardInDbHand=${healed.hasCard(actor.seat!, cardId)}`)

  // S5 — reconnect при lock
  {
    await waitFor('playing again', () => phaseOf(h[0]!, roomId) === 'playing', 60000)
    const r = h[1]!; const token = r.reconnectToken!
    r.ws.close(); await sleep(800)
    r.frames = []
    await openWs(r) // новата връзка ПРЕДИ lock-а (свързването при lock срива процеса — виж S6)
    await sleep(1500)
    await lock('S5 reconnect')
    const e0 = serverLines(/failed to persist|SQLITE_BUSY|database is locked/).length
    send(r, { type: 'resume_room', roomId, reconnectToken: token })
    const resumed = await waitFor('room_resumed', () => r.frames.find((f) => f.type === 'room_resumed' || f.type === 'error'), 10000).catch(() => null)
    await sleep(500)
    const e1 = serverLines(/failed to persist|SQLITE_BUSY|database is locked/).length
    const lf = lockWindow!.from
    await unlock()
    send(r, { type: 'resume_human_control', roomId }); await sleep(300)
    await record('B-S5 reconnect при lock', resumed?.type === 'room_resumed', `response=${resumed?.type} newPersistErrors=${e1 - e0} pingMax=${maxRttIn(lf, Date.now())} ms`)
  }

  // S3 — край на раздаване при lock (точкуването минава през worker tick)
  {
    const s3 = await waitFor('8th trick start', () => { const s = lastRoom(h[0]!, roomId); return s?.game?.authoritativePhase === 'playing' && s.game.playing?.completedTricksCount === 7 && s.game.playing.currentTrickPlays.length === 0 ? s : undefined }, 240000, 5)
    void s3
    for (const c of h) c.auto = false
    await lock('S3 край на раздаване')
    const s3From = h[0]!.frames.length
    for (const c of h) { c.auto = true; const sn = lastRoom(c, roomId); if (sn) drive(c, sn) }
    const tickErr0 = serverLines(/\[game-worker-tick\] Failed to persist candidate/).length
    await waitFor('trick 8 done (RAM)', () => { const s = lastRoom(h[0]!, roomId); return s?.game?.playing?.completedTricksCount === 8 ? s : undefined }, 2500).catch(() => null)
    await sleep(1200)
    const sawScoring = h[0]!.frames.slice(s3From).some((f) => f.type === 'room_snapshot' && f.roomId === roomId && f.game?.authoritativePhase === 'scoring' && f.game?.scoring)
    const tickErr1 = serverLines(/\[game-worker-tick\] Failed to persist candidate/).length
    const dbDuring = dbRoom(roomId)!
    const lf = lockWindow!.from
    const lastPhase = phaseOf(h[0]!, roomId)
    await unlock()
    const scoringAfter = await waitFor('scoring after release', () => phaseOf(h[0]!, roomId) !== 'playing' ? phaseOf(h[0]!, roomId) : undefined, 15000).catch(() => null)
    await record('B-S3 край на раздаване при lock: worker tick е fail-closed', !sawScoring && tickErr1 > tickErr0 && !!scoringAfter,
      `phaseDuringLock=${lastPhase} scoringBroadcastDuringLock=${sawScoring} tickPersistFailures+${tickErr1 - tickErr0} db.phase=${dbDuring.phase} db.tricks=${dbDuring.tricks} phaseAfterRelease=${scoringAfter} pingMax=${maxRttIn(lf, Date.now())} ms`)
  }

  // S4 — край на мача: lock при всяко влизане в точкуване, докато мачът свърши
  {
    const handled = new Set<string>()
    const deadline = Date.now() + 900000
    let ended = false
    while (Date.now() < deadline && !ended) {
      const s = lastRoom(h[0]!, roomId)
      const ph = s?.game?.authoritativePhase
      if (ph === 'match-ended' || s?.status === 'finished') { ended = true; break }
      const key = JSON.stringify(s?.game?.scoring?.matchTotals ?? null)
      if (ph === 'scoring' && !handled.has(key)) {
        handled.add(key)
        await lock(`S4 точкуване ${key}`, 13000)
        const t0 = serverLines(/\[game-worker-tick\] Failed to persist candidate/).length
        const payout0 = q("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'", `${roomId}:%`)[0].n
        await sleep(12000)
        const sawEnd = h[0]!.frames.some((f) => f.type === 'room_snapshot' && f.roomId === roomId && f.game?.authoritativePhase === 'match-ended')
        const t1 = serverLines(/\[game-worker-tick\] Failed to persist candidate/).length
        const payout1 = q("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'", `${roomId}:%`)[0].n
        await log(`S4 lock window: totals=${key} tickFailures+${t1 - t0} matchEndedBroadcast=${sawEnd} payoutRows ${payout0}->${payout1}`)
        await unlock()
      }
      await sleep(20)
    }
    await waitFor('match-ended', () => phaseOf(h[0]!, roomId) === 'match-ended' || lastRoom(h[0]!, roomId)?.status === 'finished', 30000).catch(() => null)
    await sleep(3000)
    const payouts = q("SELECT profile_id, amount FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'winner_payout'", `${roomId}:%`)
    const debits = q("SELECT COUNT(*) n FROM match_economy_ledger WHERE room_id LIKE ? AND entry_type = 'stake_debit'", `${roomId}:%`)[0].n
    const completion = q('SELECT COUNT(*) n FROM belot_match_completion_ledger WHERE room_id = ?', roomId)[0]?.n
    const sideFail = serverLines(/Completion side effect failed|payout failed room/)
    await record('B-S4 край на мача след lock: изплащане точно веднъж', payouts.length === 2 && sideFail.length === 0,
      `phase=${phaseOf(h[0]!, roomId)} winner_payout rows=${payouts.length} stake_debit=${debits} completionRows=${completion} sideEffectFailures=${sideFail.length}`)
  }
  for (const c of h) { c.auto = false; try { c.ws.close() } catch {} }
}

// ─── СВАРА — 3 човека (admin), ръчен старт ──────────────────────────────────
let svaraMatchId = ''
let svaraClients: Client[] = []
{
  const s = [await client('s0', true), await client('s1', true), await client('s2', true)]
  svaraClients = s
  for (const c of s) c.auto = false
  const ask = async (c: Client, m: any, type: string) => { const n = c.frames.length; send(c, m); return waitFor(`${m.type}`, () => c.frames.slice(n).find((f) => (f.requestId === undefined || f.requestId === m.requestId) && (f.type === type || f.type === 'svara_lobby_error')), 15000) }
  const created = await ask(s[0]!, { type: 'create_svara_table', requestId: randomUUID(), capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual', turnSeconds: 15 }, 'svara_table_updated')
  if (created.type !== 'svara_table_updated') throw new Error(`svara create: ${JSON.stringify(created)}`)
  svaraMatchId = created.table.matchId
  for (const c of s.slice(1)) await ask(c, { type: 'join_svara_table', requestId: randomUUID(), matchId: svaraMatchId }, 'svara_table_updated')
  await ask(s[0]!, { type: 'start_svara_table', requestId: randomUUID(), matchId: svaraMatchId }, 'svara_table_updated')
  const dbRev = () => q('SELECT revision FROM svara_match_snapshots WHERE match_id = ?', svaraMatchId)[0]?.revision as number
  const snap = async (c: Client) => { const n = c.frames.length; send(c, { type: 'request_svara_table_state', matchId: svaraMatchId }); return waitFor('svara snapshot', () => c.frames.slice(n).find((f) => f.type === 'svara_match_snapshot'), 15000) }
  // изчакай раздаването и човек на ход
  let cur: any = null
  await waitFor('svara toAct', () => false, 4500).catch(() => null)
  for (let i = 0; i < 40; i++) { cur = await snap(s[0]!); if (cur.toActId) break; await sleep(500) }
  const actor = s.find((c) => c.profileId === cur.toActId)!
  await log(`Svara match ${svaraMatchId} revision=${cur.revision} toAct=${actor.tag} phase=${cur.phase}`)
  // SV1 — команда при lock (fail-closed)
  const revBefore = dbRev()
  const commandId = randomUUID()
  await lock('SV1 команда Свара')
  const n = actor.frames.length
  const t0 = Date.now()
  send(actor, { type: 'submit_svara_command', matchId: svaraMatchId, commandId, expectedRevision: cur.revision, command: { type: 'look' } })
  const resp = await waitFor('svara resp', () => actor.frames.slice(n).find((f) => f.commandId === commandId || f.type === 'svara_lobby_error'), 15000).catch(() => null)
  const respMs = Date.now() - t0
  const otherGot = s.filter((c) => c !== actor).some((c) => c.frames.slice(-5).some((f) => f.type === 'svara_match_snapshot' && f.revision > cur.revision))
  const lf = lockWindow!.from
  await unlock()
  const after = await snap(actor)
  await record('SV1 команда при lock: отказ, без промяна в RAM и база', resp?.type === 'svara_lobby_error' && after.revision === cur.revision && dbRev() === revBefore && !otherGot,
    `response=${resp?.type}/${resp?.code} за ${respMs} ms; ram.revision ${cur.revision}->${after.revision}; db.revision ${revBefore}->${dbRev()}; pingMax=${maxRttIn(lf, Date.now())} ms`)
  // повторение със същия commandId след освобождаване
  const n2 = actor.frames.length
  send(actor, { type: 'submit_svara_command', matchId: svaraMatchId, commandId, expectedRevision: after.revision, command: { type: 'look' } })
  const resp2 = await waitFor('svara resp2', () => actor.frames.slice(n2).find((f) => f.commandId === commandId || f.type === 'svara_lobby_error'), 15000).catch(() => null)
  await record('SV1b повторен опит със същия commandId след lock: приложен веднъж', resp2?.type === 'svara_command_result' && resp2.status === 'applied' && dbRev() === revBefore + 1, `response=${resp2?.type}/${resp2?.status ?? resp2?.code} db.revision=${dbRev()}`)
  // SV2 — изтичане на хода при lock, без входящи съобщения след това
  // Нов 15 s ход, започнат така, че срокът да е извън 60 s monitoring таймера.
  await waitSafeWindow(21000)
  for (const command of [{ type: 'look' }, { type: 'act', action: { kind: 'bet', total: 10 } }, { type: 'act', action: { kind: 'call' } }]) {
    const sx = await snap(s[0]!); const ax = s.find((c) => c.profileId === sx.toActId)
    if (!ax) break
    const id = randomUUID(); const nn = ax.frames.length
    send(ax, { type: 'submit_svara_command', matchId: svaraMatchId, commandId: id, expectedRevision: sx.revision, command })
    const rr = await waitFor('svara cmd', () => ax.frames.slice(nn).find((f) => f.commandId === id || f.type === 'svara_lobby_error'), 10000).catch(() => null)
    await log(`SV2 prep ${ax.tag} ${JSON.stringify(command)} -> ${rr?.type}/${rr?.status ?? rr?.code}`)
    if (command.type === 'act' && rr?.type === 'svara_command_result') break
  }
  const cur2 = await snap(s[0]!)
  const timing = await waitFor('timing', () => s[0]!.frames.slice().reverse().find((f) => f.type === 'svara_match_timing'), 5000).catch(() => null)
  const turnDl = timing?.deadlines?.find((d: any) => d.kind === 'turn')
  await log(`SV2: revision=${cur2.revision} toAct=${cur2.toActId} turn remainingMs=${turnDl?.remainingMs}`)
  const waitMs = Math.max(0, (turnDl?.remainingMs ?? 15000) - 1500)
  await sleep(waitMs)
  const revA = dbRev()
  await lock('SV2 изтичане на хода', null)
  const e0 = serverLines(/svara|Svara/).length
  await sleep(4500)
  const lf2 = lockWindow!.from
  await unlock()
  const revAtUnlock = dbRev()
  await sleep(6000) // без нито едно съобщение към масата
  const revIdle = dbRev()
  const lines = serverLines(/svara|Svara/).slice(e0)
  await log(`SV2 server lines during lock: ${JSON.stringify(lines.slice(0, 3)).slice(0, 400)}`)
  const n3 = s[1]!.frames.length
  send(s[1]!, { type: 'request_svara_table_state', matchId: svaraMatchId })
  await waitFor('svara snap', () => s[1]!.frames.slice(n3).find((f) => f.type === 'svara_match_snapshot'), 10000)
  await sleep(500)
  const revAfterRead = dbRev()
  await record('SV2 изтекъл ход при lock: масата стои до следващо входящо съобщение', revAtUnlock === revA && revIdle === revA && revAfterRead > revA,
    `db.revision преди=${revA} след lock=${revAtUnlock} след 6 s тишина=${revIdle} след request_svara_table_state=${revAfterRead}; pingMax=${maxRttIn(lf2, Date.now())} ms`)
}

// ─── ЧОВЕЧЕ — 2 човека ───────────────────────────────────────────────────────
let ludoMatchId = ''
let ludoClients: Client[] = []
{
  const l = [await client('l0'), await client('l1')]
  ludoClients = l
  send(l[0]!, { type: 'create_ludo_room', stake: 5000, playerCount: 2, manualStart: true })
  const room = await waitFor('ludo room', () => last(l[0]!, (f) => f.type === 'ludo_room_updated'), 10000)
  send(l[1]!, { type: 'join_ludo_room', ludoRoomId: room.room.id }); await sleep(500)
  send(l[0]!, { type: 'start_ludo_room' })
  const started = await waitFor('ludo started', () => last(l[0]!, (f) => f.type === 'ludo_game_started'), 15000)
  ludoMatchId = started.snapshot.matchId
  const lastLudo = (c: Client) => last(c, (f) => (f.type === 'ludo_game_state' || f.type === 'ludo_game_started') && f.snapshot.matchId === ludoMatchId)?.snapshot
  const dbLudo = () => q('SELECT match_status, revision, is_active FROM active_ludo_match_snapshots WHERE match_id = ?', ludoMatchId)[0]
  await sleep(800)
  // LU1 — хвърляне на зара при lock (fail-open)
  const s0 = lastLudo(l[0]!)
  const active = s0.players.find((p: any) => p.color === s0.state.activeColor)
  const actor = l.find((c) => c.profileId === active.profileId)!
  const watcher = l.find((c) => c !== actor)!
  const dbBefore = dbLudo()
  await lock('LU1 зар')
  const e0 = serverLines(/\[ludo-match-snapshot\] failed to persist/).length
  send(actor, { type: 'ludo_roll_request', matchId: ludoMatchId, expectedRevision: s0.revision })
  const bc = await waitFor('ludo broadcast', () => { const s = lastLudo(watcher); return s && s.revision > s0.revision ? s : undefined }, 8000).catch(() => null)
  await sleep(300)
  const e1 = serverLines(/\[ludo-match-snapshot\] failed to persist/).length
  const dbDuring = dbLudo()
  await unlock()
  await record('LU1 зар при lock: RAM + broadcast, без траен запис', !!bc && e1 > e0 && dbDuring.revision === dbBefore.revision,
    `broadcast.revision=${bc?.revision} persistErrors+${e1 - e0} db.revision ${dbBefore.revision}->${dbDuring.revision}`)
  await sleep(1500)
  // LU2 — край на мача (отказ на l1) при lock
  const ledgerTables = q("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ludo%ledger%'").map((r) => r.name)
  await log(`ludo ledger tables: ${ledgerTables.join(',')}`)
  const sBefore = lastLudo(l[0]!)
  const dbB = dbLudo()
  await lock('LU2 край на мача')
  const errs0 = serverLines(/ludo/).length
  send(l[1]!, { type: 'leave_ludo_match', matchId: ludoMatchId })
  const fin = await waitFor('ludo finished broadcast', () => { const s = lastLudo(l[0]!); return s && s.state.status === 'finished' ? last(l[0]!, (f) => f.snapshot?.matchId === ludoMatchId && f.snapshot.state.status === 'finished') : undefined }, 8000).catch(() => null)
  await sleep(500)
  const errLines = serverLines(/ludo/).slice(errs0)
  const dbF = dbLudo()
  await unlock()
  await log(`LU2 server lines: ${JSON.stringify(errLines.map((x) => x.slice(0, 150)))}`)
  await sleep(1500)
  const payoutRows = ledgerTables.length ? q(`SELECT COUNT(*) n FROM ${ledgerTables[0]} WHERE match_id = ? AND entry_type LIKE '%payout%'`, ludoMatchId)[0]?.n : 'n/a'
  await record('LU2 край на мача при lock: клиентът вижда победа, базата остава in_progress, без изплащане', !!fin && dbF.match_status === 'in_progress' && Number(payoutRows) === 0,
    `finishedBroadcast=${!!fin} prizeAmount=${fin?.prizeAmount} db: ${dbB.match_status}/rev${dbB.revision} -> ${dbF.match_status}/rev${dbF.revision}; payoutRows=${payoutRows}; revBefore=${sBefore.revision}`)
  // победителят потвърждава изхода (post-final ack) след освобождаване
  send(l[0]!, { type: 'leave_ludo_match', matchId: ludoMatchId })
  await sleep(2000)
  const dbAck = dbLudo()
  const payoutAfterAck = ledgerTables.length ? q(`SELECT COUNT(*) n FROM ${ledgerTables[0]} WHERE match_id = ? AND entry_type LIKE '%payout%'`, ludoMatchId)[0]?.n : 'n/a'
  await record('LU2b след освобождаване и потвърждение: няма нов запис/изплащане до рестарт', dbAck.match_status === 'in_progress' && Number(payoutAfterAck) === 0, `db=${dbAck.match_status}/rev${dbAck.revision} payoutRows=${payoutAfterAck}`)
}

// ─── S7 — 65 s задържан lock без нови връзки: падат ли периодични задачи? ───
{
  const e0 = serverOut.length
  const exited = new Promise<string>((r) => child!.once('exit', (code) => r(String(code))))
  await lock('S7 65 s без активност', null)
  const lf = lockWindow!.from
  const res = await Promise.race([exited, sleep(65000).then(() => 'alive')])
  const newOut = serverOut.slice(e0)
  const lockedErrs = newOut.split('\n').filter((l) => /database is locked/.test(l)).length
  const tags = [...new Set(newOut.split('\n').filter((l) => /^\[[a-z-]+\]/.test(l) && /fail|error|locked/i.test(l)).map((l) => l.slice(0, 90)))].slice(0, 12)
  await unlock()
  await record('S7 65 s lock: сървърът оцелява', res === 'alive', `result=${res} lockedErrorLines=${lockedErrs} pingMax=${maxRttIn(lf, Date.now())} ms tags=${JSON.stringify(tags)}`)
  if (res !== 'alive') { await startServer(); await learnMonitoringPhase() }
}

// ─── БЕЛОТ, стая 2 — рестарт след неуспешен запис ────────────────────────────
let b2: { h: Client[]; roomId: string; actor: Client; cardId: string; seat: string } | null = null
{
  const { h, roomId } = await belotRoom('c')
  await waitFor('playing', () => phaseOf(h[0]!, roomId) === 'playing', 60000)
  for (const c of h) c.auto = false
  await sleep(1500)
  const t = await waitFor('someone to play', () => { for (const c of h) { const s = lastRoom(c, roomId); if (s?.game?.playing?.currentTurnSeat === c.seat && s.game.playing.validCardIds?.length) return { c, s } } return undefined }, 20000)
  const cardId = t.s.game.playing.validCardIds[0]
  await lock('S2 карта преди срив')
  send(t.c, { type: 'submit_play_card', roomId, cardId })
  const other = h.find((c) => c !== t.c)!
  const seen = await waitFor('broadcast', () => { const s = lastRoom(other, roomId); return s && JSON.stringify(s.game?.playing?.currentTrickPlays ?? []).includes(`"${cardId}"`) ? s : undefined }, 8000).catch(() => null)
  await log(`S2: broadcast seen by other=${!!seen}; db hasCard=${dbRoom(roomId)!.hasCard(t.c.seat!, cardId)}`)
  b2 = { h, roomId, actor: t.c, cardId, seat: t.c.seat! }
}
// също: Свара и Човече — запис на състоянието преди срива
const svaraDbBeforeCrash = q('SELECT revision FROM svara_match_snapshots WHERE match_id = ?', svaraMatchId)[0]?.revision
// S6 — нова WS връзка, докато lock-ът (от S2) е задържан → необработено SQLITE_BUSY?
{
  const probe: Client = { tag: 'probe', profileId: observer!.profileId, cookie: observer!.cookie, ws: null, frames: [], auto: false }
  const exited = new Promise<number | null>((r) => child!.once('exit', (code) => r(code)))
  const t0 = Date.now()
  try { await openWs(probe) } catch { /* сървърът може да е паднал */ }
  const code = await Promise.race([exited, sleep(10000).then(() => 'alive' as const)])
  const fatal = serverLines(/^Error: database is locked|throw error/).length
  const where = serverOut.split('\n').find((l) => /at (expire|Object\.list|handleWsConnection)/.test(l))?.trim()
  await record('S6 нова WS връзка при чужд write lock → процесът пада', code !== 'alive', `exit=${code} след ${Date.now() - t0} ms; fatalLines=${fatal}; първа функция: ${where}`)
  if (code === 'alive') await crashServer(); else await log(`server #${startNo} exited by itself (code=${code})`)
}
await unlock()

await startServer()
{
  // Белот: възстановена стая от по-стария snapshot
  const { h, roomId, actor, cardId, seat } = b2!
  const r = actor; r.frames = []; r.auto = false
  await openWs(r)
  send(r, { type: 'resume_room', roomId, reconnectToken: r.reconnectToken })
  const resumed = await waitFor('resume', () => r.frames.find((f) => f.type === 'room_resumed' || f.type === 'error'), 15000).catch(() => null)
  const snap = await waitFor('snap', () => lastRoom(r, roomId), 10000).catch(() => null)
  const backInHand = !!snap && (snap.game?.ownHand ?? []).some((c: any) => c.id === cardId)
  const inTrick = !!snap && JSON.stringify(snap.game?.playing?.currentTrickPlays ?? []).includes(`"${cardId}"`)
  await record('B-S2 рестарт след неуспешен запис: изиграната (и показана) карта се връща в ръката', backInHand && !inTrick,
    `resume=${resumed?.type} seat=${seat} cardBackInHand=${backInHand} cardInTrick=${inTrick} turnSeat=${snap?.game?.playing?.currentTurnSeat}`)
  void h
}
{
  // Човече: възкресен мач
  const rows = q('SELECT match_status, revision, is_active FROM active_ludo_match_snapshots WHERE match_id = ?', ludoMatchId)
  const l = ludoClients
  for (const c of l) { c.frames = []; await openWs(c) }
  send(l[0]!, { type: 'ludo_game_state_request' })
  send(l[1]!, { type: 'ludo_game_state_request' })
  await sleep(1500)
  const st0 = last(l[0]!, (f) => f.snapshot?.matchId === ludoMatchId)
  const st1 = last(l[1]!, (f) => f.snapshot?.matchId === ludoMatchId)
  const restartLines = serverLines(/ludo/).map((x) => x.slice(0, 160))
  send(l[1]!, { type: 'create_private_room', stake: 5000, isLocked: false })
  const blocked = await waitFor('commitment', () => l[1]!.frames.find((f) => f.type === 'cross_game_commitment_blocked' || f.type === 'private_room_updated' || f.type === 'error'), 5000).catch(() => null)
  const ledgerTables = q("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ludo%ledger%'").map((x) => x.name)
  const payoutRows = ledgerTables.length ? q(`SELECT COUNT(*) n FROM ${ledgerTables[0]} WHERE match_id = ? AND entry_type LIKE '%payout%'`, ludoMatchId)[0]?.n : 'n/a'
  await record('LU3 рестарт: приключилият (в RAM) мач се възстановява като in_progress', rows[0]?.match_status === 'in_progress' && (st0?.snapshot?.state?.status === 'in_progress' || st1?.snapshot?.state?.status === 'in_progress'),
    `db=${JSON.stringify(rows[0])} l0 sees=${st0?.type}/${st0?.snapshot?.state?.status} l1(отказал се) sees=${st1?.type}/${st1?.snapshot?.state?.status} l1 create_private_room -> ${blocked?.type}; payoutRows=${payoutRows}; boot lines=${JSON.stringify(restartLines.slice(0, 4))}`)
}
{
  // Свара: fail-closed — базата е последното потвърдено състояние
  const c = svaraClients[0]!; c.frames = []; await openWs(c)
  send(c, { type: 'request_svara_table_state', matchId: svaraMatchId })
  const s = await waitFor('svara snap', () => c.frames.find((f) => f.type === 'svara_match_snapshot' || f.type === 'svara_lobby_error'), 15000).catch(() => null)
  await record('SV3 рестарт: Свара продължава от последното потвърдено състояние', s?.type === 'svara_match_snapshot' && s.revision >= svaraDbBeforeCrash, `dbBeforeCrash=${svaraDbBeforeCrash} afterRestart=${s?.revision ?? s?.code}`)
}
const integrity = q('PRAGMA integrity_check')[0]
await log(`integrity_check: ${JSON.stringify(integrity)}`)
await log(`lock windows: ${JSON.stringify(lockWindows.map((x) => ({ label: x.label, ms: x.to - x.from, pingMax: maxRttIn(x.from, x.to) })))}`)
await log(`ping RTT overall max=${Math.max(...rtt.map((r) => r.ms))} samples=${rtt.length}`)
pingStop = true
await log('SUMMARY ' + JSON.stringify(results, null, 1))
await crashServer().catch(() => {})
process.exit(0)

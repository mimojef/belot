/**
 * Етап 9Д.6 — надеждност на таймерите на Свара при неуспешен запис на системна
 * команда (изолирана мигрирана база, контролиран часовник, без production данни).
 *
 *  [R1/R2] възпроизвеждане (преди поправката падат): неуспешен запис при изтичане на срок
 *  [F1–F4] backoff 0,5→15 s, един retry, без натрупване на таймери, остарял retry, без дубликати
 *  [F5]   реален SQLite write lock (отделен процес): без блокиращо чакане; освобождаване → продължава
 *  [F6–F8] неясен COMMIT: записан / върнат / непотвърдим (замразяване)
 *  [F9]   reconnect по време на/след грешка   [F10] рестарт по време на грешка
 *  [F11]  край на мач (платен): ново анте/изплащане точно веднъж   [F12] изтичане на чакаща маса
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { svaraDealingAnimationMs, type SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import type { SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { spawn } from 'node:child_process'
import { addSqliteFault, clearSqliteFaults, installSqliteFaultInjection } from './fixtures/sqliteFaultInjection.mjs'
import { SvaraPersistenceError } from '../src/games/svara/runtime/svaraPersistence.js'
import { SVARA_SYSTEM_RETRY_BASE_MS, svaraSystemRetryDelayMs } from '../src/games/svara/runtime/createSvaraLifecycle.js'

class Clock implements SvaraClock {
  time = 1_800_000_000_000
  jobs: Array<{ at: number; callback: () => void; active: boolean }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + delay, callback, active: true }; this.jobs.push(job)
    return () => { job.active = false }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  live = () => this.jobs.filter((j) => j.active).length
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; ; count++) {
      assert(count < 5000, 'unbounded timer loop')
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = job.at; job.active = false; job.callback()
    }
    this.time = end
  }
}
let serial = 0, passed = 0, failed = 0
const id = () => `tr-${++serial}`
const directory = mkdtempSync(join(tmpdir(), 'svara-9d6-'))
const databaseFilePath = join(directory, 'isolated.sqlite')
process.env.SVARA_TEST_ENABLED = '1'
await ensureServerDatabaseReady({ databaseFilePathOverride: databaseFilePath })
const store = await createSvaraMatchSnapshotStore(databaseFilePath)
const db = new DatabaseSync(databaseFilePath, { enableForeignKeyConstraints: true })
const shutdowns: Array<() => void> = []
type SaveOptions = { nonBlocking?: boolean } | undefined
let hook: ((candidate: SvaraStoredMatch, expected: number | null, options: SaveOptions) => void) | undefined
let afterSave: ((candidate: SvaraStoredMatch, expected: number | null) => void) | undefined
let verifyHook: ((candidate: SvaraStoredMatch, expected: number) => 'written' | 'not-written' | 'unknown') | undefined
const persistence = { ...store,
  save(candidate: SvaraStoredMatch, expected: number | null, options?: SaveOptions) { hook?.(candidate, expected, options); store.save(candidate, expected, options); afterSave?.(candidate, expected) },
  verifyWrite(candidate: SvaraStoredMatch, expected: number) { return verifyHook ? verifyHook(candidate, expected) : store.verifyWrite!(candidate, expected) } }
async function check(label: string, run: () => unknown | Promise<unknown>) {
  try { await run(); passed++; console.log(`  PASS ${label}`) } catch (cause) { failed++; console.error(`  FAIL ${label}`, cause instanceof Error ? cause.message : cause) }
  finally { hook = undefined; afterSave = undefined; verifyHook = undefined; clearSqliteFaults(); db.exec('DROP TRIGGER IF EXISTS fail_write;') }
}
function failWrites(matchId: string) {
  db.exec(`CREATE TRIGGER fail_write BEFORE UPDATE ON svara_match_snapshots WHEN OLD.match_id = '${matchId}'
    BEGIN SELECT RAISE(ABORT, 'secret SQL payload must never leave store'); END`)
}
const healWrites = () => db.exec('DROP TRIGGER IF EXISTS fail_write')

function fixture(opts: { capacity?: 2 | 3 | 4; finishDealing?: boolean } = {}) {
  const capacity = opts.capacity ?? 3
  const clock = new Clock(), matchId = id(), faults: unknown[] = [], frames: any[] = []
  const rt = createSvaraMatchRuntime({ persistence, now: clock.now })
  rt.registerMatch({ matchId, creator: { playerId: 'a' }, capacity, entryFee: 1000, startMode: 'manual' })
  const lobby = createSvaraLobby({ runtime: rt, clock, hasOtherGameCommitment: () => false, onError: (cause) => faults.push(cause) })
  shutdowns.push(() => lobby.shutdown())
  for (const playerId of ['a', 'b', 'c', 'd']) lobby.attachConnection(playerId, { profileId: playerId,
    getSession: () => ({ account: { role: 'admin' }, profile: { profileId: playerId } }), send: (raw) => { frames.push({ playerId, ...(typeof raw === 'string' ? JSON.parse(raw) : raw) }) } })
  for (const playerId of ['b', 'c', 'd'].slice(0, capacity - 1)) rt.executeParticipantCommand(matchId, { playerId }, id(), { type: 'join-seat' })
  rt.executeParticipantCommand(matchId, { playerId: 'a' }, id(), { type: 'start-match' })
  const sync = () => lobby.handle('a', { type: 'request_svara_table_state', matchId })
  sync()
  if (opts.finishDealing !== false) { clock.advance(svaraDealingAnimationMs(capacity)); sync() }
  const state = () => rt.exportInternalStateForServer(matchId)
  const stored = () => store.load(matchId)!
  return { rt, clock, matchId, lobby, frames, faults, sync, state, stored }
}

installSqliteFaultInjection()
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const actorOf = (t: ReturnType<typeof fixture>) => t.stored().deadlines.find((d) => d.kind === 'turn')!.playerId!
/** Времето върви на стъпки по 500 ms, докато revision НАД rev0 — спира веднага след първия успешен системен запис. */
function advanceUntilRevision(t: ReturnType<typeof fixture>, rev0: number, limitMs = 150_000): void {
  for (let spent = 0; spent < limitMs && t.rt.getMatchRevision(t.matchId) <= rev0; spent += 500) t.clock.advance(500)
}
const processed = (t: ReturnType<typeof fixture>) => Object.keys(t.stored().state.processedCommands).length

// Чужд писач в ОТДЕЛЕН процес: държи BEGIN IMMEDIATE holdMs.
function holdLockInChild(holdMs: number): Promise<{ done: Promise<void> }> {
  const code = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA busy_timeout=5000');d.exec('BEGIN IMMEDIATE');console.log('locked');setTimeout(()=>{d.exec('ROLLBACK');d.close();process.exit(0)},${holdMs})`
  const child = spawn(process.execPath, ['-e', code, databaseFilePath], { stdio: ['ignore', 'pipe', 'inherit'] })
  const done = new Promise<void>((res) => child.once('exit', () => res()))
  return new Promise((res, rej) => { child.stdout!.on('data', (c) => { if (String(c).includes('locked')) res({ done }) }); child.once('error', rej) })
}

try {
  await check('[R1] turn timeout: failed write, then healthy DB and NO incoming message → table continues by itself', () => {
    const t = fixture(), before = t.stored(), actor = actorOf(t); failWrites(t.matchId)
    t.clock.advance(15_000)
    assert.deepEqual(t.stored(), before, 'nothing written while failing')
    healWrites()
    t.clock.advance(60_000) // no request_svara_table_state, no command
    assert.equal(t.stored().state.status[actor], 'absent', 'turn timeout must be applied without any incoming message')
  })
  await check('[R2] dealing timer: failed write, then healthy DB and no message → dealing finishes by itself', () => {
    const t = fixture({ finishDealing: false })
    assert.equal((t.state().round as any)?.dealing, true)
    failWrites(t.matchId)
    t.clock.advance(svaraDealingAnimationMs(3) + 100)
    healWrites()
    t.clock.advance(60_000)
    assert.notEqual((t.stored().state.round as any)?.dealing, true, 'dealing must finish without any incoming message')
  })

  await check('[F1] backoff 0,5→1→2→4→8→15→15 s; exactly ONE pending retry; every system write is non-blocking', () => {
    const t = fixture(), actor = actorOf(t), attempts: number[] = [], flags: Array<boolean | undefined> = []
    hook = (candidate, _e, options) => { if (candidate.matchId === t.matchId) { attempts.push(t.clock.now()); flags.push(options?.nonBlocking); throw new SvaraPersistenceError('write-failed', 'not-written') } }
    const start = t.clock.now(), maxLive: number[] = []
    t.clock.advance(15_000)
    for (let i = 0; i < 7; i++) { maxLive.push(t.clock.live()); t.clock.advance(svaraSystemRetryDelayMs(i + 1)) }
    const gaps = attempts.slice(1).map((time, index) => time - attempts[index]!)
    assert.deepEqual(gaps.slice(0, 7), [500, 1000, 2000, 4000, 8000, 15000, 15000], `gaps ${gaps}`)
    assert(maxLive.every((n) => n === 1), `live timers ${maxLive}`)
    assert(flags.every((f) => f === true), 'every system write must be nonBlocking')
    assert.equal(SVARA_SYSTEM_RETRY_BASE_MS, 500); void start
    hook = undefined
    t.clock.advance(60_000)
    assert.equal(t.stored().state.status[actor], 'absent')
  })

  await check('[F2] many incoming requests during the failure do not accumulate timers', () => {
    const t = fixture(); failWrites(t.matchId)
    t.clock.advance(15_000)
    const live = t.clock.live()
    for (let i = 0; i < 40; i++) t.sync()
    assert.equal(t.clock.live(), live, 'no new timers from incoming messages')
    assert(t.clock.live() <= 1, `live ${t.clock.live()}`)
  })

  await check('[F3] recovery applies the expiry exactly once: +1 revision, one processed command, bounded logs, one recovery line', () => {
    const recovered: any[] = []
    const t = fixture(), actor = actorOf(t), rev0 = t.rt.getMatchRevision(t.matchId), cmds0 = processed(t)
    // recovered-callback е на lobby — тук се следи през faults/revisions; ред при възстановяване се проверява в [F3b]
    failWrites(t.matchId)
    t.clock.advance(15_000 + 60_000)  // 9+ неуспешни опита
    assert(t.faults.length <= 2, `logged ${t.faults.length} times for ~9 failures`)
    healWrites()
    advanceUntilRevision(t, rev0)
    assert.equal(t.rt.getMatchRevision(t.matchId), rev0 + 1, 'exactly one system transition')
    assert.equal(processed(t), cmds0 + 1, 'exactly one processed system command')
    assert.equal(t.stored().state.status[actor], 'absent')
    assert(t.clock.live() <= 2, `live timers after recovery ${t.clock.live()}`)
    void recovered
  })

  await check('[F3b] one recovery line with the failure count (onSystemRetryRecovered)', () => {
    const recovered: any[] = []
    const clock = new Clock(), matchId = id(), rt = createSvaraMatchRuntime({ persistence, now: clock.now })
    rt.registerMatch({ matchId, creator: { playerId: 'a' }, capacity: 2, entryFee: 1000, startMode: 'manual' })
    const lobby = createSvaraLobby({ runtime: rt, clock, hasOtherGameCommitment: () => false, onSystemRetryRecovered: (info) => recovered.push(info) })
    shutdowns.push(() => lobby.shutdown())
    lobby.attachConnection('a', { profileId: 'a', getSession: () => ({ account: { role: 'admin' }, profile: { profileId: 'a' } }), send: () => {} })
    rt.executeParticipantCommand(matchId, { playerId: 'b' }, id(), { type: 'join-seat' }); rt.executeParticipantCommand(matchId, { playerId: 'a' }, id(), { type: 'start-match' })
    lobby.handle('a', { type: 'request_svara_table_state', matchId })
    failWrites(matchId); clock.advance(svaraDealingAnimationMs(2) + 4000); healWrites(); clock.advance(30_000)
    assert.equal(recovered.length, 1, JSON.stringify(recovered)); assert(recovered[0].failures >= 2 && recovered[0].matchId === matchId)
  })

  await check('[F4] stale retry: an incoming request already completed the step → the retry does nothing and writes nothing', () => {
    const t = fixture({ finishDealing: false }); failWrites(t.matchId)
    t.clock.advance(svaraDealingAnimationMs(3) + 100)
    healWrites()
    const writes: number[] = []; hook = (c) => { if (c.matchId === t.matchId) writes.push(c.revision) }
    t.sync() // „expiry wins“: входящо съобщение довършва раздаването веднага
    const rev = t.rt.getMatchRevision(t.matchId)
    assert.notEqual((t.state().round as any)?.dealing, true)
    assert(t.clock.live() <= 1, `the pending retry must be cancelled once the step succeeded (live ${t.clock.live()})`)
    const wrote = writes.length
    t.clock.advance(60_000)
    assert.equal(writes.slice(wrote).filter((r) => r <= rev).length, 0, 'the stale retry must not re-apply the finished step')
    assert.equal(t.clock.live() <= 1, true)
  })

  await check('[F5] REAL SQLite write lock (separate process): system writes fail fast (no 5 s wait), recover after release; ordinary writes keep busy_timeout', async () => {
    const t = fixture(), actor = actorOf(t)
    const lock = await holdLockInChild(3500)
    const t0 = performance.now()
    t.clock.advance(15_000 + 40_000) // таймерът + ~7 неуспешни опита под lock
    const elapsed = performance.now() - t0
    assert(elapsed < 1500, `system writes under lock took ${elapsed.toFixed(0)} ms (blocking wait would be ≥ 5000 ms per attempt)`)
    assert.equal(t.stored().state.status[actor], 'active', 'nothing written under lock')
    await lock.done
    t.clock.advance(60_000)
    assert.equal(t.stored().state.status[actor], 'absent', 'continues after the lock is released, without any incoming message')
    // обикновен (участнически) запис под lock ~1,5 s: чака (busy_timeout 5000 е непроменен/възстановен) и успява
    const f = fixture(), actorF = actorOf(f)
    const second = await holdLockInChild(1500)
    const t1 = performance.now()
    let ok = true; try { f.rt.executeParticipantCommand(f.matchId, { playerId: actorF }, id(), { type: 'look' }) } catch (e) { ok = false; console.log('     participant error:', String((e as Error).message ?? e)) }
    const waited = performance.now() - t1
    await second.done
    console.log(`     system writes under lock: ${elapsed.toFixed(0)} ms for ~8 attempts; participant write waited ${waited.toFixed(0)} ms (ok=${ok})`)
    assert(ok && waited > 900, `participant write (ok=${ok}) must still wait for the lock (timeout restored), waited ${waited.toFixed(0)} ms`)
  })

  await check('[F6] UNKNOWN COMMIT that DID commit (real store, COMMIT reported failed): mutations frozen → verified written → adopted once, no duplicate', () => {
    const t = fixture(), actor = actorOf(t), rev0 = t.rt.getMatchRevision(t.matchId), cmds0 = processed(t)
    addSqliteFault({ id: 'f6', sql: /^COMMIT;?$/, errcode: 778, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    t.clock.advance(15_000)
    clearSqliteFaults()
    assert.equal(t.stored().revision, rev0 + 1, 'the row DID commit')
    // RAM още е старата revision до потвърждение; следващият опит проверява и приема кандидата
    advanceUntilRevision(t, rev0)
    assert.equal(t.rt.getMatchRevision(t.matchId), rev0 + 1, 'adopted exactly once')
    assert.equal(processed(t), cmds0 + 1); assert.equal(t.stored().state.status[actor], 'absent')
    assert.equal(JSON.stringify(t.rt.exportStoredMatchForServer(t.matchId).state), JSON.stringify(t.stored().state), 'RAM == DB')
  })

  await check('[F7] UNKNOWN COMMIT that did NOT commit (SQLite aborted the transaction): verified not written → retried once', () => {
    const t = fixture(), actor = actorOf(t), rev0 = t.rt.getMatchRevision(t.matchId)
    addSqliteFault({ id: 'f7', sql: /^COMMIT;?$/, errcode: 778, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    t.clock.advance(15_000)
    clearSqliteFaults()
    assert.equal(t.stored().revision, rev0, 'nothing written')
    advanceUntilRevision(t, rev0)
    assert.equal(t.rt.getMatchRevision(t.matchId), rev0 + 1); assert.equal(t.stored().revision, rev0 + 1)
    assert.equal(t.stored().state.status[actor], 'absent')
  })

  await check('[F8] UNVERIFIABLE unknown write: match frozen (participant commands refused, no DB write attempts), retries continue with backoff; resumes once verifiable', () => {
    const t = fixture(), rev0 = t.rt.getMatchRevision(t.matchId)
    afterSave = (c) => { if (c.matchId === t.matchId) { afterSave = undefined; throw new SvaraPersistenceError('write-failed', 'unknown') } }
    verifyHook = () => 'unknown'
    const writes: number[] = []; hook = (c) => { if (c.matchId === t.matchId) writes.push(c.revision) }
    t.clock.advance(15_000)
    assert.equal(t.stored().revision, rev0 + 1, 'the (unconfirmed) write did land')
    t.clock.advance(60_000)
    assert.equal(writes.length, 1, 'no new DB writes while the result is unconfirmed')
    t.frames.length = 0
    const refused = t.lobby.handle('a', { type: 'submit_svara_command', matchId: t.matchId, commandId: id(), expectedRevision: rev0, command: { type: 'look' } })
    void refused
    assert(t.frames.some((f) => f.type === 'svara_command_error'), 'participant command refused while the write is unconfirmed')
    assert.equal(t.rt.getMatchRevision(t.matchId), rev0, 'RAM unchanged while frozen')
    assert(t.clock.live() <= 1)
    verifyHook = undefined
    advanceUntilRevision(t, rev0)
    assert(t.rt.getMatchRevision(t.matchId) >= rev0 + 1, 'adopted after verification')
    assert.equal(JSON.stringify(t.rt.exportStoredMatchForServer(t.matchId).state), JSON.stringify(t.stored().state), 'RAM == DB')
    assert.equal(Object.keys(t.stored().state.processedCommands).filter((k) => k.includes(':timer:')).length >= 1, true)
    assert.equal(writes.filter((r) => r === rev0 + 1).length, 1, 'the unconfirmed candidate revision was written exactly once')
  })

  await check('[F9] reconnect during and after the failure: snapshots show only durable state; no timer duplication', () => {
    const t = fixture(), actor = actorOf(t); failWrites(t.matchId)
    t.clock.advance(15_000)
    const durable = () => t.stored().revision
    t.frames.length = 0
    t.lobby.attachConnection('b-new', { profileId: 'b', getSession: () => ({ account: { role: 'admin' }, profile: { profileId: 'b' } }), send: (raw) => {
      const m = typeof raw === 'string' ? JSON.parse(raw) : raw
      if ('revision' in m) assert(m.revision <= durable(), `published revision ${m.revision} above durable ${durable()}`)
      t.frames.push({ playerId: 'b-new', ...m }) } })
    t.lobby.handle('b', { type: 'request_svara_table_state', matchId: t.matchId })
    assert(t.clock.live() <= 1, 'reconnect created no extra timers')
    healWrites(); t.clock.advance(60_000)
    t.lobby.handle('b', { type: 'request_svara_table_state', matchId: t.matchId })
    assert.equal(t.stored().state.status[actor], 'absent')
    const snap = t.frames.filter((f) => f.type === 'svara_match_snapshot').at(-1)
    assert(snap && snap.revision === t.stored().revision, 'reconnect after recovery sees the current durable revision')
  })

  await check('[F10] restart during the failure: the persisted absolute deadline fires once after recovery from SQLite', () => {
    const t = fixture(), actor = actorOf(t), rev0 = t.rt.getMatchRevision(t.matchId); failWrites(t.matchId)
    t.clock.advance(15_000 + 5_000)
    t.lobby.shutdown(); healWrites()
    db.prepare('DELETE FROM svara_match_snapshots WHERE match_id <> ?').run(t.matchId) // recovery само за този мач
    const clock2 = new Clock(); clock2.time = t.clock.time
    const lobby2 = createSvaraLobby({ persistence, clock: clock2, hasOtherGameCommitment: () => false }); shutdowns.push(() => lobby2.shutdown())
    assert.equal(store.load(t.matchId)!.revision, rev0, 'nothing was written before the restart')
    assert.equal(lobby2.initializeRecovery(), 'ready') // boot sync: просроченият абсолютен срок се прилага веднага
    assert.equal(store.load(t.matchId)!.state.status[actor], 'absent')
    assert.equal(store.load(t.matchId)!.revision, rev0 + 1, 'applied exactly once after restart')
  })

  await check('[F11] final of a PAID match after failed system writes: entry collected once, payout exactly once, no rule change', () => {
    const calls = { collect: 0, settleEffective: 0 }, finance = new Map<string, { status: string; termsJson: string }>()
    const paid: any = {
      getActiveConfig: () => ({ ok: false, message: 'n/a' }), previewPrize: () => 1900, hasEnoughBalance: () => true,
      collectEntries: (i: any) => { calls.collect++; finance.set(i.matchId, { status: 'collected', termsJson: JSON.stringify({ prizes: [1900] }) }); return { ok: true } },
      refundEntries: () => ({ ok: true, refunded: false, status: null }), markUnrecoverable: () => ({ ok: true, changed: false }), listCollectedMatchIds: () => [],
      getFinance: (m: string) => finance.get(m) ?? null,
      settleMatch: (m: string) => { const f = finance.get(m); if (f?.status === 'collected') { f.status = 'settled'; calls.settleEffective++ } return { ok: true, status: 'settled' } },
    }
    const clock = new Clock(), matchId = id(), frames: any[] = [], rt = createSvaraMatchRuntime({ persistence, now: clock.now })
    rt.registerMatch({ matchId, creator: { playerId: 'a' }, capacity: 2, entryFee: 1000, startMode: 'manual' })
    const lobby = createSvaraLobby({ runtime: rt, clock, paidEconomy: paid, hasOtherGameCommitment: () => false })
    shutdowns.push(() => lobby.shutdown())
    for (const p of ['a', 'b']) lobby.attachConnection(p, { profileId: p, getSession: () => ({ account: { role: 'admin' }, profile: { profileId: p } }), send: (raw) => frames.push({ p, ...(typeof raw === 'string' ? JSON.parse(raw) : raw) }) })
    lobby.handle('b', { type: 'join_svara_table', matchId, requestId: id() }); lobby.handle('a', { type: 'start_svara_table', matchId, requestId: id() })
    lobby.handle('a', { type: 'request_svara_table_state', matchId })
    assert.equal(calls.collect, 1, 'entry collected at start')
    clock.advance(svaraDealingAnimationMs(2))
    const stored = () => store.load(matchId)!
    const actor = stored().deadlines.find((d) => d.kind === 'turn')!.playerId!
    // ходът изтича, записът пропада; другият остава единствен активен → 15 s изчакване → край
    failWrites(matchId)
    clock.advance(15_000 + 30_000)
    healWrites()
    clock.advance(15_000 + 60_000)
    failWrites(matchId); clock.advance(30_000); healWrites() // още провали при самия финал (ако е пред нас)
    clock.advance(120_000)
    const state = stored().state
    assert.equal(state.status[actor], 'absent')
    assert.equal(calls.collect, 1, 'no second entry collection')
    assert(calls.settleEffective <= 1, `payout effects ${calls.settleEffective}`)
    if (state.phase === 'finished') assert.equal(calls.settleEffective, 1, 'finished match is settled exactly once')
    console.log(`     phase=${state.phase} collect=${calls.collect} effective payouts=${calls.settleEffective}`)
  })

  await check('[F12] waiting-table expiry: failed write → single retry with backoff → table closed once after recovery', () => {
    db.exec('DELETE FROM svara_match_snapshots')
    const clock = new Clock(), matchId = id(), frames: any[] = []
    const rt0 = createSvaraMatchRuntime({ persistence, now: clock.now })
    rt0.registerMatch({ matchId, creator: { playerId: 'a' }, capacity: 3, entryFee: 1000, startMode: 'manual', waitingDeadline: { minutes: 5, expiresAt: clock.time + 5 * 60_000 } })
    const lobby = createSvaraLobby({ persistence, clock, hasOtherGameCommitment: () => false, onError: (c) => frames.push(c) }); shutdowns.push(() => lobby.shutdown())
    assert.equal(lobby.initializeRecovery(), 'ready')
    failWrites(matchId)
    clock.advance(5 * 60_000 + 100)
    const live = clock.live()
    assert(live >= 1 && live <= 2, `pending timers ${live}`)
    assert.equal(store.load(matchId)!.state.phase, 'lobby', 'not closed while the write fails')
    clock.advance(40_000); assert(frames.length <= 2, `logged ${frames.length}`)
    healWrites(); clock.advance(60_000)
    assert.notEqual(store.load(matchId)!.state.phase, 'lobby', 'closed after recovery without any incoming message')
  })
} finally {
  for (const stop of shutdowns) { try { stop() } catch { /* */ } }
  db.close(); store.close?.()
  rmSync(directory, { recursive: true, force: true })
}
console.log(`\nSvara timer recovery: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

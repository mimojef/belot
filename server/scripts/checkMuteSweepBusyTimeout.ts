/**
 * Етап 9Д.5 — sweep на изтеклите мютове без блокиращо SQLite чакане
 * (store ниво, реален write lock от ОТДЕЛЕН процес, изолирана мигрирана база).
 *
 *  [T2] няма изтекли мютове + чужд lock → 'idle' веднага, write lock не се докосва
 *  [T1] изтекъл мют + чужд lock → BUSY за <100 ms (не ~5 s); допустим по allowlist;
 *       след освобождаване точно 1 известие, без дубликат; мютът е изтрит; срокът не е пипан
 *  [T3] busy_timeout се връща на 5000 след успех И след BUSY: обикновен запис при
 *       lock от ~1,5 s чака и успява; активен мют не се засяга от sweep
 *  [U1] неясен COMMIT, записан (COMMIT изпълнен, грешка след него) → следващият sweep
 *       доставя същите известия (без дубликат, без изгубено)
 *  [U2] неясен COMMIT, върнат (SQLite прекратява транзакцията) → следващият sweep
 *       го повтаря; точно 1 известие
 *  [U3] COMMIT с BUSY при жива транзакция → ROLLBACK, нищо не е записано, повторение успява
 *  [U4] грешка вътре в транзакцията (INSERT на известие) → ROLLBACK, оригиналната грешка се запазва
 *  [P]  политика: allowlist 9Д.2 за операцията; фатални/неразрешени грешки не се допускат
 *  [H]  withBusyTimeout: възстановяване при грешка; провал на възстановяването → fail-stop
 *  [B]  backoff 5→10→20→30 s (таван), нулиране при успех, без блокиране
 */
import { spawn } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createTopicModerationStore } from '../src/db/topicModerationStore.js'
import { createSkipBackoff } from '../src/db/sqliteSkipBackoff.js'
import { SqliteBusyTimeoutRestoreError, withBusyTimeout } from '../src/db/sqliteBusyTimeout.js'
import { classifySqliteError, isTolerableSqliteErrorFor, SQLITE_GUARDED_OPERATIONS } from '../src/diagnostics/sqliteErrorDiagnostics.js'
import { addSqliteFault, clearSqliteFaults, installSqliteFaultInjection, makeSimulatedSqliteError } from './fixtures/sqliteFaultInjection.mjs'

let passed = 0
let failed = 0
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
console.log('\n═══ checkMuteSweepBusyTimeout (9Д.5) ═══')

installSqliteFaultInjection()
const serverRoot = resolve(process.cwd())
const tempRoot = await mkdtemp(join(tmpdir(), 'belot-mute-sweep-busy-'))
await cp(join(serverRoot, 'database', 'migrations'), join(tempRoot, 'database', 'migrations'), { recursive: true })
const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: tempRoot })

const raw = new DatabaseSync(databaseFilePath, { open: true })
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
const ACTOR = 'acct-moderator'
raw.prepare(`INSERT INTO accounts (account_id, email, password_hash, role) VALUES (?, ?, ?, 'admin')`).run(ACTOR, 'moderator@example.test', 'x')
let counter = 0
function newProfile(): string {
  counter += 1
  const id = `profile-${counter}-${Date.now()}`
  raw.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)`).run(id, `P${counter}`, `p${counter}`)
  return id
}
const sqlDate = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
function seedExpired(profileId: string, agoMs = 60_000): string {
  const until = sqlDate(Date.now() - agoMs)
  raw.prepare(`INSERT INTO topic_section_mutes (profile_id, muted_until, muted_by_account_id, reason) VALUES (?, ?, ?, ?)`).run(profileId, until, ACTOR, 'seed')
  return until
}
const n = (sql: string, ...p: string[]) => Number((raw.prepare(sql).get(...p) as { c: number }).c)

// Чужд писач в ОТДЕЛЕН процес: държи BEGIN IMMEDIATE holdMs.
function holdLockInChild(holdMs: number): Promise<{ done: Promise<void> }> {
  const code = `const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA busy_timeout=5000');d.exec('BEGIN IMMEDIATE');console.log('locked');setTimeout(()=>{d.exec('ROLLBACK');d.close();process.exit(0)},${holdMs})`
  const child = spawn(process.execPath, ['-e', code, databaseFilePath], { stdio: ['ignore', 'pipe', 'inherit'] })
  const done = new Promise<void>((res) => child.once('exit', () => res()))
  return new Promise((res, rej) => {
    child.stdout!.on('data', (c) => { if (String(c).includes('locked')) res({ done }) })
    child.once('error', rej)
  })
}

const store = await createTopicModerationStore(databaseFilePath)
const store2 = await createTopicModerationStore(databaseFilePath) // отделна връзка за [T3] (writes)

try {
  await check('[T2] no expired mutes + foreign write lock → idle immediately, write lock untouched', async () => {
    const p = newProfile()
    raw.prepare(`INSERT INTO topic_section_mutes (profile_id, muted_until, muted_by_account_id, reason) VALUES (?, ?, ?, ?)`).run(p, sqlDate(Date.now() + 3_600_000), ACTOR, 'active')
    const lock = await holdLockInChild(1500)
    const t0 = performance.now()
    const outcome = store.sweepExpiredSectionMutesBounded()
    const ms = performance.now() - t0
    await lock.done
    assert(outcome.status === 'idle', `status ${outcome.status}`)
    assert(ms < 100, `idle sweep took ${ms.toFixed(1)} ms`)
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', p) === 1, 'active mute must stay')
    console.log(`     idle sweep under lock: ${ms.toFixed(1)} ms`)
    raw.prepare('DELETE FROM topic_section_mutes WHERE profile_id = ?').run(p)
  })

  const p1 = newProfile()
  const untilP1 = seedExpired(p1)
  await check('[T1] expired mute + foreign lock → BUSY in <100 ms (allowlisted), nothing written; after release exactly 1 notice, no duplicate', async () => {
    const lock = await holdLockInChild(1500)
    const t0 = performance.now()
    let error: unknown = null
    try { store.sweepExpiredSectionMutesBounded() } catch (e) { error = e }
    const ms = performance.now() - t0
    assert(error !== null, 'sweep must fail under lock')
    const c = classifySqliteError(error)
    assert(c?.kind === 'busy' && c.allowlisted, `classification ${JSON.stringify(c)}`)
    assert(isTolerableSqliteErrorFor('topics.muteExpirySweep', error), 'BUSY must be tolerable for the sweep')
    assert(ms < 100, `BUSY took ${ms.toFixed(1)} ms (blocking wait?)`)
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', p1) === 1, 'row must remain after BUSY')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p1) === 0, 'no notice after BUSY')
    console.log(`     BUSY under lock: ${ms.toFixed(1)} ms`)
    await lock.done
    const out = store.sweepExpiredSectionMutesBounded()
    assert(out.status === 'swept' && out.notices.filter((x) => x.profileId === p1).length === 1, 'one notice after release')
    assert(store.sweepExpiredSectionMutesBounded().status === 'idle', 'second sweep idle (no duplicate)')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p1) === 1, 'exactly one notice row')
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', p1) === 0, 'expired row removed')
    const notice = raw.prepare('SELECT muted_until, ended_at, kind FROM topic_mute_end_notices WHERE profile_id = ?').get(p1) as { muted_until: string; ended_at: string; kind: string }
    assert(notice.kind === 'expired' && notice.muted_until === untilP1 && notice.ended_at === untilP1, `notice keeps the original expiry ${JSON.stringify(notice)}`)
  })

  await check('[T3] busy_timeout restored to 5000 after success AND after BUSY: ordinary write under ~1.5 s lock waits and succeeds; active mute untouched', async () => {
    const pa = newProfile()
    store2.muteProfileInTopics({ topicId: 'topic-lafche', profileId: pa, actorAccountId: ACTOR, actorRole: 'admin', reason: 'active', durationMs: 3_600_000 })
    const untilBefore = raw.prepare('SELECT muted_until FROM topic_section_mutes WHERE profile_id = ?').get(pa)
    const pb = newProfile(); seedExpired(pb)
    // профилите се създават ПРЕДИ lock-а (raw връзката е с busy_timeout 5000 и би чакала)
    const pc = newProfile(), pd = newProfile()
    // BUSY път
    let lock = await holdLockInChild(1500)
    try { store2.sweepExpiredSectionMutesBounded(); throw new Error('expected BUSY') } catch (e) { assert(classifySqliteError(e)?.kind === 'busy', `unexpected ${String(e)}`) }
    const t0 = performance.now()
    store2.muteProfileInTopics({ topicId: 'topic-lafche', profileId: pc, actorAccountId: ACTOR, actorRole: 'admin', reason: 'after busy', durationMs: 3_600_000 })
    const waited = performance.now() - t0
    await lock.done
    assert(waited > 900, `ordinary write must wait for the lock (timeout restored), waited ${waited.toFixed(0)} ms`)
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', pc) === 1, 'ordinary write succeeded')
    // успешен път
    assert(store2.sweepExpiredSectionMutesBounded().status === 'swept', 'sweep after release')
    lock = await holdLockInChild(1500)
    const t1 = performance.now()
    store2.muteProfileInTopics({ topicId: 'topic-lafche', profileId: pd, actorAccountId: ACTOR, actorRole: 'admin', reason: 'after success', durationMs: 3_600_000 })
    const waited2 = performance.now() - t1
    await lock.done
    assert(waited2 > 900, `ordinary write after success sweep waited ${waited2.toFixed(0)} ms`)
    assert(JSON.stringify(raw.prepare('SELECT muted_until FROM topic_section_mutes WHERE profile_id = ?').get(pa)) === JSON.stringify(untilBefore), 'active mute term unchanged')
    console.log(`     ordinary writes waited ${waited.toFixed(0)} ms (after BUSY) / ${waited2.toFixed(0)} ms (after success)`)
  })

  await check('[U1] unknown COMMIT that DID commit → next sweep delivers the same notices (no loss, no duplicate)', async () => {
    const p = newProfile(); seedExpired(p)
    clearSqliteFaults()
    // COMMIT се изпълнява, грешката идва СЛЕД него (транзакцията е затворена)
    addSqliteFault({ id: 'u1', sql: /^COMMIT;?$/, errcode: 778, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    let thrown: unknown = null
    try { store.sweepExpiredSectionMutesBounded() } catch (e) { thrown = e }
    clearSqliteFaults()
    assert(thrown !== null && isTolerableSqliteErrorFor('topics.muteExpirySweep', thrown), 'IOERR_WRITE is tolerable → skip with backoff')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 1, 'notice was committed')
    const next = store.sweepExpiredSectionMutesBounded()
    assert(next.status === 'swept' && next.notices.filter((x) => x.profileId === p).length === 1, 'verification returns the committed notice for delivery')
    assert(store.sweepExpiredSectionMutesBounded().status === 'idle', 'then idle')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 1, 'no duplicate')
  })

  await check('[U2] unknown COMMIT that did NOT commit (SQLite aborted the transaction) → next sweep repeats; exactly 1 notice', async () => {
    const p = newProfile(); seedExpired(p)
    clearSqliteFaults()
    addSqliteFault({ id: 'u2', sql: /^COMMIT;?$/, errcode: 778, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    let thrown: unknown = null
    try { store.sweepExpiredSectionMutesBounded() } catch (e) { thrown = e }
    clearSqliteFaults()
    assert(thrown !== null, 'must fail')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 0, 'nothing committed')
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', p) === 1, 'expired row still there')
    const next = store.sweepExpiredSectionMutesBounded()
    assert(next.status === 'swept' && next.notices.filter((x) => x.profileId === p).length === 1, 'retried once')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 1, 'exactly one notice')
  })

  await check('[U3] COMMIT fails with live transaction (BUSY) → ROLLBACK, nothing written, repeat succeeds', async () => {
    const p = newProfile(); seedExpired(p)
    clearSqliteFaults()
    addSqliteFault({ id: 'u3', sql: /^COMMIT;?$/, errcode: 5, errstr: 'database is locked', remaining: 1, methods: ['exec'] })
    let thrown: unknown = null
    try { store.sweepExpiredSectionMutesBounded() } catch (e) { thrown = e }
    clearSqliteFaults()
    assert(classifySqliteError(thrown)?.kind === 'busy', 'BUSY surfaced')
    assert(n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 0, 'rolled back')
    const next = store.sweepExpiredSectionMutesBounded()
    assert(next.status === 'swept' && n('SELECT COUNT(*) c FROM topic_mute_end_notices WHERE profile_id = ?', p) === 1, 'repeat creates 1 notice')
  })

  await check('[U4] error inside the transaction (notice INSERT) → ROLLBACK; original error preserved; no partial state; process not stopped', async () => {
    const p = newProfile(); seedExpired(p)
    clearSqliteFaults()
    addSqliteFault({ id: 'u4', sql: /INSERT OR IGNORE INTO topic_mute_end_notices/, errcode: 1, errstr: 'SQL logic error', remaining: 1, methods: ['run'] })
    let thrown: unknown = null
    try { store.sweepExpiredSectionMutesBounded() } catch (e) { thrown = e }
    clearSqliteFaults()
    const c = classifySqliteError(thrown)
    assert(c?.codeName === 'SQLITE_ERROR' && !isTolerableSqliteErrorFor('topics.muteExpirySweep', thrown), 'SQLITE_ERROR is NOT tolerated (propagates to the caller)')
    assert(n('SELECT COUNT(*) c FROM topic_section_mutes WHERE profile_id = ?', p) === 1, 'DELETE rolled back (no lost expiry)')
    assert(store.sweepExpiredSectionMutesBounded().status === 'swept', 'next sweep succeeds (connection not stuck in a transaction)')
  })

  await check('[P] allowlist 9Д.2 for the operation: BUSY/LOCKED/FULL/IOERR yes; SQLITE_ERROR/CONSTRAINT/READONLY/IOERR_DATA/CORRUPT/no errcode/non-SQLite no', () => {
    assert(SQLITE_GUARDED_OPERATIONS.includes('topics.muteExpirySweep'), 'operation registered')
    const e = (errcode: number | undefined) => Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', ...(errcode === undefined ? {} : { errcode }) })
    for (const ok of [5, 261, 517, 773, 6, 262, 13, 10, 778, 1034, 5130]) assert(isTolerableSqliteErrorFor('topics.muteExpirySweep', e(ok)), `tolerated ${ok}`)
    for (const bad of [1, 19, 1555, 8, 8202, 8458, 11, 26, 522, 2058, 7]) assert(!isTolerableSqliteErrorFor('topics.muteExpirySweep', e(bad)), `not tolerated ${bad}`)
    assert(!isTolerableSqliteErrorFor('topics.muteExpirySweep', e(undefined)), 'no errcode')
    assert(!isTolerableSqliteErrorFor('topics.muteExpirySweep', new Error('boom')), 'non-SQLite')
  })

  await check('[H] withBusyTimeout: restored after error; failed restore → fail-stop (fatal, not hidden)', () => {
    const calls: string[] = []
    const fake = { exec: (sql: string) => { calls.push(sql) } }
    const failStop = (error: Error): never => { throw error }
    try { withBusyTimeout(fake, 0, 5000, 'ctx', failStop, () => { throw new Error('inner') }); throw new Error('expected throw') } catch (e) { assert((e as Error).message === 'inner', 'inner error preserved') }
    assert(calls.join('|') === 'PRAGMA busy_timeout = 0;|PRAGMA busy_timeout = 5000;', calls.join('|'))
    let fatal: unknown = null
    const broken = { exec: (sql: string) => { if (sql.includes('5000')) throw new Error('restore failed') } }
    try { withBusyTimeout(broken, 0, 5000, 'ctx', failStop, () => 1) } catch (e) { fatal = e }
    assert(fatal instanceof SqliteBusyTimeoutRestoreError, 'restore failure is fatal')
    let invalid: unknown = null
    try { withBusyTimeout(fake, -1, 5000, 'ctx', failStop, () => 1) } catch (e) { invalid = e }
    assert(invalid instanceof Error, 'invalid timeout rejected')
  })

  await check('[B] backoff 5→10→20→30 s cap, reset on success, never blocks', () => {
    let t = 1_000_000
    const b = createSkipBackoff({ baseMs: 5000, maxMs: 30_000, now: () => t })
    assert(!b.shouldSkip(), 'no skip initially')
    const delays: number[] = []
    for (let i = 0; i < 6; i++) { b.onFailure(); delays.push(b.state().retryInMs); t += b.state().retryInMs }
    assert(delays.join(',') === '5000,10000,20000,30000,30000,30000', delays.join(','))
    b.onFailure(); assert(b.shouldSkip(), 'skips right after failure'); t += 4_000; assert(b.shouldSkip(), 'still within delay')
    t += 30_000; assert(!b.shouldSkip(), 'attempt allowed after the delay')
    b.onSuccess(); assert(!b.shouldSkip() && b.state().consecutiveFailures === 0, 'reset')
    b.onFailure(); assert(b.state().retryInMs === 5000, 'series restarts at base')
  })
} finally {
  raw.close()
  store.close()
  store2.close()
  await rm(tempRoot, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

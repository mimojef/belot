/**
 * Етап 6Б1 — regression check: заявките active/commitments в
 * svaraMatchSnapshotStore ползват частичния индекс idx_svara_match_snapshots_active
 * (IN ('lobby','in-progress') вместо NOT IN ('finished','closed')).
 *
 * Проверява: схемата от миграциите (CHECK/NOT NULL/индекс), EXPLAIN,
 * еквивалентност със старото условие при всичките 4 статуса, fail-closed при
 * повреден активен snapshot и кратко сравнително измерване.
 *
 * Само отделни временни бази през истинските миграции; всички snapshot-и се
 * създават от реалния runtime (без локални потребителски данни).
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, type SvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError, type SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'

const STORE_SOURCE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../src/db/svaraMatchSnapshotStore.ts')
// Етап 6Б7Б: SQL-ът за ангажиментите е в общия модул на проверката (store-ът го ползва).
const SCAN_SOURCE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../src/db/svaraActiveCommitmentScan.ts')

// Старото условие — само за сравнение; новото — буквално както е в store-а.
const OLD_ACTIVE = "SELECT match_id FROM svara_match_snapshots WHERE match_status NOT IN ('finished', 'closed') ORDER BY match_id"
const NEW_ACTIVE = "SELECT match_id FROM svara_match_snapshots WHERE match_status IN ('lobby', 'in-progress') ORDER BY match_id"
const OLD_COMMIT = "SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots\n      WHERE match_status NOT IN ('finished', 'closed') ORDER BY match_id"
const NEW_COMMIT = "SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots\n      WHERE match_status IN ('lobby', 'in-progress') ORDER BY match_id"

const tempDirs: string[] = []
async function freshDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'svara-active-snapshots-'))
  tempDirs.push(dir)
  const path = join(dir, 'db.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: path })
  return path
}

/** Валидни мачове през реалния runtime → реалния store: lobby, in-progress, closed, finished. */
function seedMatches(store: SvaraMatchSnapshotStore, counts: { lobby: number; inProgress: number; closed: number; finished: number }) {
  const runtime = createSvaraMatchRuntime({ persistence: store, now: () => Date.now() })
  const seated: string[] = []
  const finishedSeats: string[] = []
  const twoPlayer = (prefix: string, i: number) => {
    const a = `${prefix}-a-${i}`, b = `${prefix}-b-${i}`, matchId = randomUUID()
    runtime.registerMatch({ matchId, creator: { playerId: a }, capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
    runtime.executeParticipantCommand(matchId, { playerId: b }, `join-${b}`, { type: 'join-seat' })
    return { matchId, a, b }
  }
  for (let i = 0; i < counts.lobby; i++) {
    const creator = `lobby-${i}`
    runtime.registerMatch({ matchId: randomUUID(), creator: { playerId: creator }, capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    seated.push(creator)
  }
  for (let i = 0; i < counts.inProgress; i++) { const m = twoPlayer('play', i); seated.push(m.a, m.b) }
  for (let i = 0; i < counts.closed; i++) {
    const creator = `closed-${i}`, matchId = randomUUID()
    runtime.registerMatch({ matchId, creator: { playerId: creator }, capacity: 3, entryFee: 5000, entryPercent: 1, startMode: 'manual' })
    runtime.executeParticipantCommand(matchId, { playerId: creator }, `leave-${creator}`, { type: 'leave-seat' })
    assert.equal(runtime.getPublicTable(matchId).phase, 'closed')
  }
  for (let i = 0; i < counts.finished; i++) {
    const m = twoPlayer('fin', i)
    runtime.executeParticipantCommand(m.matchId, { playerId: m.b }, `exit-${m.b}`, { type: 'exit' })
    assert.equal(runtime.getPublicTable(m.matchId).phase, 'finished')
    finishedSeats.push(m.a, m.b)
  }
  return { seated, finishedSeats }
}

/** Масово архивни редове (за измерването): клонинги на реален finished/closed запис, с ~20 KB пълнеж (реалните са 10–420 KB). */
function cloneArchived(db: DatabaseSync, status: 'finished' | 'closed', count: number) {
  const template = db.prepare('SELECT snapshot_json FROM svara_match_snapshots WHERE match_status = ? LIMIT 1').get(status) as { snapshot_json: string }
  const base = JSON.parse(template.snapshot_json) as SvaraStoredMatch & { regressionPadding?: string }
  base.regressionPadding = 'x'.repeat(20_000)
  const insert = db.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at)
    VALUES (?, 1, ?, ?, ?, CURRENT_TIMESTAMP)`)
  db.exec('BEGIN')
  for (let i = 0; i < count; i++) {
    const matchId = randomUUID()
    insert.run(matchId, base.revision, status, JSON.stringify({ ...base, matchId }))
  }
  db.exec('COMMIT')
}

const plan = (db: DatabaseSync, sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
const expectFailClosed = (fn: () => unknown, label: string) =>
  assert.throws(fn, (e: unknown) => e instanceof SvaraPersistenceError && e.code === 'invalid-snapshot', label)

const results: string[] = []
const ok = (name: string) => { results.push(name); console.log(`  PASS ${name}`) }

console.log('Svara active snapshot queries (Етап 6Б1)')
try {
  // [1] схема от всички миграции
  {
    const path = await freshDb()
    const db = new DatabaseSync(path)
    const table = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'svara_match_snapshots'").get() as { sql: string }).sql
    assert.match(table, /match_status TEXT NOT NULL CHECK \(match_status IN \('lobby', 'in-progress', 'finished', 'closed'\)\)/)
    const index = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_svara_match_snapshots_active'").get() as { sql: string }).sql
    assert.match(index, /WHERE match_status IN \('lobby', 'in-progress'\)/)
    const insertStatus = (status: string | null) => db.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json)
      VALUES ('x', 1, 0, ?, '{}')`).run(status)
    assert.throws(() => insertStatus('archived'), /CHECK constraint failed/)
    assert.throws(() => insertStatus('Lobby'), /CHECK constraint failed/)
    assert.throws(() => insertStatus(null), /NOT NULL constraint failed/)
    db.close()
    ok('schema from all migrations: CHECK allows exactly 4 statuses (case-sensitive), NOT NULL; partial index is IN (lobby, in-progress)')
  }

  // [2] EXPLAIN + точно новият SQL в store-а
  {
    const path = await freshDb()
    const db = new DatabaseSync(path, { readOnly: true })
    for (const sql of [NEW_ACTIVE, NEW_COMMIT]) {
      const p = plan(db, sql)
      assert.match(p, /USING INDEX idx_svara_match_snapshots_active/, p)
      assert.doesNotMatch(p, /SCAN svara_match_snapshots/, p)
    }
    for (const sql of [OLD_ACTIVE, OLD_COMMIT]) assert.match(plan(db, sql), /SCAN svara_match_snapshots/)
    db.close()
    const source = [STORE_SOURCE_PATH, SCAN_SOURCE_PATH].map((file) => readFileSync(file, 'utf8').split('\r\n').join('\n')).join('\n')
    assert(source.includes(NEW_ACTIVE) && source.includes(NEW_COMMIT), 'store uses the partial-index SQL verbatim')
    assert(!source.includes(OLD_ACTIVE) && !source.includes(OLD_COMMIT), 'old full-scan SQL is gone')
    // Само PK update-ът запазва своето NOT IN (извън обхвата).
    assert.equal(source.split("NOT IN ('finished', 'closed')").length - 1, 1, 'only the PK update keeps NOT IN')
    ok('EXPLAIN: active/commitments SEARCH idx_svara_match_snapshots_active (no SCAN); the store uses exactly this SQL')
  }

  // [3] еквивалентност при всичките 4 статуса
  {
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    const { seated, finishedSeats } = seedMatches(store, { lobby: 3, inProgress: 4, closed: 5, finished: 6 })
    const db = new DatabaseSync(path, { readOnly: true })
    const counts = Object.fromEntries((db.prepare('SELECT match_status, COUNT(*) AS n FROM svara_match_snapshots GROUP BY 1').all() as Array<{ match_status: string; n: number }>)
      .map((r) => [r.match_status, r.n]))
    assert.deepEqual(counts, { closed: 5, finished: 6, 'in-progress': 4, lobby: 3 })
    assert.deepEqual(db.prepare(NEW_ACTIVE).all(), db.prepare(OLD_ACTIVE).all(), 'active rows identical incl. order')
    assert.deepEqual(db.prepare(NEW_COMMIT).all(), db.prepare(OLD_COMMIT).all(), 'commitment rows identical incl. order')
    const viaOld = (playerId: string) => {
      for (const row of db.prepare(OLD_COMMIT).all() as Array<{ match_id: string; snapshot_json: string }>) {
        const state = (JSON.parse(row.snapshot_json) as SvaraStoredMatch).state
        if (state.seats.includes(playerId) && ['active', 'absent'].includes(state.status[playerId]!)) return row.match_id
      }
      return null
    }
    for (const playerId of [...seated, ...finishedSeats, 'outsider']) assert.equal(store.findActiveMatchId(playerId), viaOld(playerId), playerId)
    for (const playerId of seated) assert.notEqual(store.findActiveMatchId(playerId), null, playerId)
    for (const playerId of [...finishedSeats, 'outsider']) assert.equal(store.findActiveMatchId(playerId), null, playerId)
    const loaded = store.loadActiveMatches()
    assert.deepEqual(loaded.map((s) => s.matchId), (db.prepare(OLD_ACTIVE).all() as Array<{ match_id: string }>).map((r) => r.match_id))
    assert.deepEqual(loaded.map((s) => s.state.phase).sort(), ['in-progress', 'in-progress', 'in-progress', 'in-progress', 'lobby', 'lobby', 'lobby'])
    db.close(); store.close()
    ok('equivalence over all 4 statuses: identical rows and order; findActiveMatchId/loadActiveMatches unchanged; finished/closed are never commitments')
  }

  // [4] fail-closed при повреден активен snapshot
  {
    for (const variant of ['not-json', 'bad-structure', 'status-mismatch'] as const) {
      const path = await freshDb()
      const store = await createSvaraMatchSnapshotStore(path)
      seedMatches(store, { lobby: 1, inProgress: 1, closed: 1, finished: 1 })
      const db = new DatabaseSync(path)
      const row = db.prepare("SELECT match_id, snapshot_json FROM svara_match_snapshots WHERE match_status = 'in-progress'").get() as { match_id: string; snapshot_json: string }
      if (variant === 'not-json') {
        db.exec('PRAGMA ignore_check_constraints = ON')
        db.prepare('UPDATE svara_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run('PRIVATE-CARDS not json', row.match_id)
      } else if (variant === 'bad-structure') {
        const snapshot = JSON.parse(row.snapshot_json) as { state: Record<string, unknown> }
        delete snapshot.state.status
        db.prepare('UPDATE svara_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(JSON.stringify(snapshot), row.match_id)
      } else {
        db.prepare("UPDATE svara_match_snapshots SET match_status = 'lobby' WHERE match_id = ?").run(row.match_id)
      }
      db.close()
      expectFailClosed(() => store.findActiveMatchId('outsider'), `findActiveMatchId fail-closed (${variant})`)
      expectFailClosed(() => store.loadActiveMatches(), `loadActiveMatches fail-closed (${variant})`)
      store.close()
    }
    // Повреден ПРИКЛЮЧИЛ snapshot не участва — и старото условие го изключваше.
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    const { seated } = seedMatches(store, { lobby: 1, inProgress: 1, closed: 1, finished: 1 })
    const db = new DatabaseSync(path)
    db.exec('PRAGMA ignore_check_constraints = ON')
    db.prepare("UPDATE svara_match_snapshots SET snapshot_json = 'broken' WHERE match_status IN ('finished', 'closed')").run()
    db.close()
    assert.equal(store.findActiveMatchId('outsider'), null)
    assert.notEqual(store.findActiveMatchId(seated[0]!), null)
    assert.equal(store.loadActiveMatches().length, 2)
    store.close()
    ok('fail-closed: unreadable / structurally invalid / status-mismatched active snapshot → invalid-snapshot; a broken finished/closed row is ignored as before')
  }

  // [5] кратко сравнително измерване (информативно; проверява само посоката)
  {
    const path = await freshDb()
    const store = await createSvaraMatchSnapshotStore(path)
    seedMatches(store, { lobby: 6, inProgress: 8, closed: 1, finished: 1 })
    const db = new DatabaseSync(path)
    db.exec('PRAGMA synchronous = OFF')
    cloneArchived(db, 'finished', 2000)
    cloneArchived(db, 'closed', 100)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const median = (fn: () => unknown, n = 25) => {
      const times: number[] = []
      for (let i = 0; i < n; i++) { const started = performance.now(); fn(); times.push(performance.now() - started) }
      return times.sort((a, b) => a - b)[n >> 1]!
    }
    const oldCommit = db.prepare(OLD_COMMIT), newCommit = db.prepare(NEW_COMMIT)
    const oldMs = median(() => { for (const r of oldCommit.all() as Array<{ snapshot_json: string }>) JSON.parse(r.snapshot_json) })
    const newSqlMs = median(() => newCommit.all())
    const storeMs = median(() => store.findActiveMatchId('outsider'))
    db.close(); store.close()
    console.log(`    measurement (2001 finished + 101 closed + 14 active): old SQL+parse ${oldMs.toFixed(2)} ms; new SQL ${newSqlMs.toFixed(2)} ms; store.findActiveMatchId ${storeMs.toFixed(2)} ms`)
    assert(storeMs < oldMs, 'the partial-index path is faster than the full scan')
    ok('measurement: the commitments lookup no longer scales with the finished history')
  }
} finally {
  for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: WAL файлът може да е още заключен */ } }
}
console.log(`\nSvara active snapshot queries: ${results.length} passed, 0 failed`)

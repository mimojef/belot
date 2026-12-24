/**
 * measureQueueStakeReconcilePerformance.ts — измерване ПРЕДИ/СЛЕД на
 * reconcile на queue залозите върху ВРЕМЕННА (изолирана) база с production
 * обеми. Не пипа реална база; не е мониторинг и не пише никъде освен в tmp.
 *
 *   ПРЕДИ  = legacy заявката (QUEUE_STAKE_RECONCILE_SELECT_SQL) + класификация в JS,
 *            подразбиращ се кеш (~2 MB) — точно досегашното поведение при старт;
 *   ПЪЛЕН СКАН (store)  = стратегия 'full-scan' (с временния 64 MiB кеш);
 *   СЛЕД   = стратегия 'auto' (бърз път + временния кеш).
 * Върху ВСЕКИ вариант се сверяват точните броячи (трябва да са еднакви).
 *
 * Пускане:
 *   npx tsx scripts/measureQueueStakeReconcilePerformance.ts [--scale=1] [--room-matches=20000] [--runs=3]
 * scale=1 → production на 21.12.2026: consumed 12 582, pre-tracking 75 973, изтрит профил 1 348
 * (+ queue входове с върнат залог и мачове с room scope, за реалистичен размер на ledger-а).
 */

import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createMatchEconomyStore, MATCHMAKING_STAKE_BINDINGS_MIGRATION, QUEUE_STAKE_RECONCILE_SELECT_SQL } from '../src/db/matchEconomyStore.js'

const arg = (name: string, fallback: number): number => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? fallback : Number(hit.split('=')[1])
}
const SCALE = arg('scale', 1)
const ROOM_MATCHES = arg('room-matches', 20000)
const RUNS = arg('runs', 3)
const EPOCH = '2026-11-26 10:00:00'

const ts = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
const fmt = (ms: number) => `${Math.round(ms).toString().padStart(6)} ms`

async function generate(dbPath: string): Promise<Record<string, number>> {
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA synchronous = OFF;')
  db.prepare('UPDATE server_migrations SET applied_at = ? WHERE filename = ?').run(EPOCH, MATCHMAKING_STAKE_BINDINGS_MIGRATION)
  const nConsumed = Math.round(12582 * SCALE), nPre = Math.round(75973 * SCALE), nDeleted = Math.round(1348 * SCALE), nRefunded = Math.round(4000 * SCALE)
  const profiles = Array.from({ length: 6000 }, () => randomUUID())
  const pick = () => profiles[Math.floor(Math.random() * profiles.length)]!
  const insLedger = db.prepare('INSERT INTO match_economy_ledger (ledger_id, room_id, profile_id, entry_type, amount, balance_after, created_at, deleted_profile_id_snapshot) VALUES (?,?,?,?,?,?,?,?)')
  const insBinding = db.prepare('INSERT INTO matchmaking_stake_bindings (queue_scope, profile_id, room_id, bound_at) VALUES (?,?,?,?)')
  const insCompletion = db.prepare('INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial, recorded_at) VALUES (?,?,?,?,?,?,?,0,?)')
  const start = Date.parse('2026-03-01T00:00:00Z'), epoch = Date.parse(EPOCH.replace(' ', 'T') + 'Z'), end = Date.parse('2026-12-21T08:00:00Z')
  type Ev = { kind: 'pre' | 'del' | 'qref' | 'cons' | 'room'; t: number }
  const events: Ev[] = []
  const add = (kind: Ev['kind'], n: number, from: number, to: number) => { for (let i = 0; i < n; i++) events.push({ kind, t: from + Math.random() * (to - from) }) }
  add('pre', nPre, start, epoch - 1000); add('del', nDeleted, start, epoch - 1000); add('qref', nRefunded, start, end)
  add('cons', nConsumed, epoch + 1000, end); add('room', ROOM_MATCHES, start, end)
  events.sort((a, b) => a.t - b.t)
  db.exec('BEGIN')
  for (const ev of events) {
    const created = ts(ev.t)
    if (ev.kind === 'pre') insLedger.run(randomUUID(), `queue:${randomUUID()}`, pick(), 'stake_debit', 100, 1000, created, null)
    else if (ev.kind === 'del') insLedger.run(randomUUID(), `queue:${randomUUID()}`, null, 'stake_debit', 100, 1000, created, randomUUID())
    else if (ev.kind === 'qref') { const p = pick(), s = `queue:${randomUUID()}`; insLedger.run(randomUUID(), s, p, 'stake_debit', 100, 1000, created, null); insLedger.run(randomUUID(), s, p, 'stake_refund', 100, 1100, ts(ev.t + 40000), null) }
    else if (ev.kind === 'cons') {
      const p = pick(), s = `queue:${randomUUID()}`, room = randomUUID(), scope = `${room}:v7`
      insLedger.run(randomUUID(), s, p, 'stake_debit', 100, 1000, created, null)
      insBinding.run(s, p, room, ts(ev.t + 30000))
      insCompletion.run(scope, p, room, 'A', 1, 100, ts(ev.t + 900000), ts(ev.t + 900000))
      insLedger.run(randomUUID(), scope, p, 'stake_debit', 100, 900, ts(ev.t + 900000), null)
      insLedger.run(randomUUID(), scope, p, 'winner_payout', 190, 1090, ts(ev.t + 900000), null)
    } else {
      const room = randomUUID(), scope = `${room}:v3`, four = new Set<string>()
      while (four.size < 4) four.add(pick())
      let s = 0
      for (const p of four) {
        insLedger.run(randomUUID(), scope, p, 'stake_debit', 100, 1000, created, null)
        if (s < 2) insLedger.run(randomUUID(), scope, p, 'winner_payout', 190, 1190, ts(ev.t + 900000), null)
        insCompletion.run(scope, p, room, s < 2 ? 'A' : 'B', s < 2 ? 1 : 0, 100, ts(ev.t + 900000), ts(ev.t + 900000))
        s++
      }
    }
  }
  db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);')
  const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c
  const stats = {
    ledgerRows: one('SELECT COUNT(*) c FROM match_economy_ledger'),
    queueRows: one(`SELECT COUNT(*) c FROM match_economy_ledger WHERE room_id >= 'queue:' AND room_id < 'queue;'`),
    completionRows: one('SELECT COUNT(*) c FROM belot_match_completion_ledger'),
    bindings: one('SELECT COUNT(*) c FROM matchmaking_stake_bindings'),
  }
  db.close()
  return stats
}

/** Досегашното поведение: legacy SQL + класификация, подразбиращ се кеш. */
function legacyBefore(dbPath: string): { ms: number; counts: Record<string, number> } {
  const db = new DatabaseSync(dbPath)
  const started = performance.now()
  const epoch = (db.prepare('SELECT applied_at FROM server_migrations WHERE filename = ?').get(MATCHMAKING_STAKE_BINDINGS_MIGRATION) as { applied_at: string }).applied_at
  const rows = db.prepare(QUEUE_STAKE_RECONCILE_SELECT_SQL).all() as Array<{ profile_id: string | null; created_at: string; bound_room_id: string | null; has_completion: number }>
  const counts = { consumed: 0, preTracking: 0, deletedProfile: 0, boundRoomMissing: 0, refundCandidates: 0 }
  for (const row of rows) {
    if (row.profile_id === null) counts.deletedProfile++
    else if (row.bound_room_id !== null) { if (row.has_completion === 1) counts.consumed++; else counts.boundRoomMissing++ }
    else if (!(row.created_at > epoch)) counts.preTracking++
    else counts.refundCandidates++
  }
  const ms = performance.now() - started
  db.close()
  return { ms, counts }
}

async function viaStore(dbPath: string, strategy: 'auto' | 'full-scan') {
  const store = await createMatchEconomyStore(dbPath)
  const started = performance.now()
  const report = store.reconcileOrphanedQueueStakes({ activeRooms: [], strategy })
  const ms = performance.now() - started
  store.close()
  return { ms, report }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'queue-reconcile-perf-'))
  try {
    const source = join(dir, 'source.sqlite')
    console.log(`генерирам изолирана база (scale=${SCALE}, мачове с room scope=${ROOM_MATCHES}) …`)
    const stats = await generate(source)
    console.log(`  ledger=${stats.ledgerRows} (queue ${stats.queueRows}), completion=${stats.completionRows}, връзки=${stats.bindings}, файл=${Math.round(statSync(source).size / 1048576)} MB\n`)

    const before: number[] = [], fullScan: number[] = [], after: number[] = []
    let reference: Record<string, number> | null = null
    let consistent = true
    let afterTimings = ''
    for (let run = 1; run <= RUNS; run++) {
      const copy = (name: string) => { const p = join(dir, `${name}-${run}.sqlite`); copyFileSync(source, p); return p }
      const b = legacyBefore(copy('before'))
      const f = await viaStore(copy('full'), 'full-scan')
      const a = await viaStore(copy('auto'), 'auto')
      before.push(b.ms); fullScan.push(f.ms); after.push(a.ms)
      const c = a.report.counts
      reference ??= { ...c }
      consistent &&= JSON.stringify(c) === JSON.stringify(f.report.counts) && JSON.stringify(c) === JSON.stringify(reference)
        && b.counts.consumed === c.consumed && b.counts.preTracking === c.preTracking && b.counts.deletedProfile === c.deletedProfile && b.counts.boundRoomMissing === c.boundRoomMissing
      afterTimings = JSON.stringify({ ...a.report.timings, queryMs: Math.round(a.report.timings.queryMs), refundMs: Math.round(a.report.timings.refundMs), totalMs: Math.round(a.report.timings.totalMs) })
      console.log(`  пускане ${run}: преди ${fmt(b.ms)} | пълен скан (store) ${fmt(f.ms)} | след ${fmt(a.ms)}`)
    }
    console.log('\nМедиана:')
    console.log(`  ПРЕДИ  (legacy, кеш по подразбиране)  ${fmt(median(before))}`)
    console.log(`  ПЪЛЕН СКАН през store (+64 MiB кеш)   ${fmt(median(fullScan))}`)
    console.log(`  СЛЕД   (бърз път + 64 MiB кеш)        ${fmt(median(after))}   → ${(median(before) / median(after)).toFixed(1)}× по-бързо`)
    console.log(`  timings (след): ${afterTimings}`)
    console.log(`  броячи: ${JSON.stringify(reference)}`)
    console.log(`  броячите са еднакви във всички варианти и пускания: ${consistent ? 'ДА' : 'НЕ'}`)
    process.exitCode = consistent ? 0 : 1
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: отворени SQLite файлове */ }
  }
}

main().catch((error) => { console.error(error); process.exit(1) })

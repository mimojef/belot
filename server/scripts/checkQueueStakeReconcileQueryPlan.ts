/**
 * checkQueueStakeReconcileQueryPlan.ts — целеви проверки за оптимизацията на
 * заявката в matchEconomyStore.reconcileOrphanedQueueStakes (startup).
 *
 * Реален matchEconomyStore върху ВРЕМЕННА база (пълният migration runner,
 * реалните индекси, без sqlite_stat1 — както в production).
 *
 *  [1] Новата заявка връща ИДЕНТИЧНИ редове (съдържание И ред) със старата върху
 *      гранични случаи: непривързани (исторически), изтрит профил (NULL),
 *      върнати/изплатени (изключени), привързани със/без завършен мач,
 *      завършен мач на друг профил / друга маса, връзка на друг профил,
 *      активна маса, доказано осиротели, не-queue scope.
 *  [2] Планът: новата ползва idx_..._room за completion (не ..._profile_id);
 *      старата (документира проблема) — ..._profile_id.
 *  [3] Реалната функция reconcileOrphanedQueueStakes — очакваните категории;
 *      повторен старт не връща повторно.
 *  [4] Вграденият в explainQueueStakeReconcileQuery.mjs SQL съвпада с кода.
 *
 * Пускане: npx tsx scripts/checkQueueStakeReconcileQueryPlan.ts
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createMatchEconomyStore, MATCHMAKING_STAKE_BINDINGS_MIGRATION, QUEUE_STAKE_RECONCILE_SELECT_SQL } from '../src/db/matchEconomyStore.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed++
    console.log(`  PASS  ${label}`)
  } else {
    failed++
    console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
  }
}
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()

function extractTemplate(source: string, constName: string): string {
  const match = new RegExp(`const ${constName} = \`([\\s\\S]*?)\``).exec(source)
  if (match === null) throw new Error(`не е намерена константата ${constName}`)
  return match[1]!
}

async function main(): Promise<void> {
  const scriptSource = readFileSync(new URL('./explainQueueStakeReconcileQuery.mjs', import.meta.url), 'utf8')
  const OLD_SQL = extractTemplate(scriptSource, 'OLD_SQL')
  const NEW_SQL_IN_SCRIPT = extractTemplate(scriptSource, 'NEW_SQL')

  const dir = mkdtempSync(join(tmpdir(), 'queue-reconcile-plan-'))
  const dbPath = join(dir, 'economy.sqlite')
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
    const raw = new DatabaseSync(dbPath)
    raw.prepare(`UPDATE server_migrations SET applied_at = '2026-11-26 10:00:00' WHERE filename = ?`).run(MATCHMAKING_STAKE_BINDINGS_MIGRATION)

    const insProfile = raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)')
    const insLedger = raw.prepare('INSERT INTO match_economy_ledger (ledger_id, room_id, profile_id, deleted_profile_id_snapshot, entry_type, amount, balance_after, created_at) VALUES (?,?,?,?,?,?,?,?)')
    const insBind = raw.prepare('INSERT INTO matchmaking_stake_bindings (queue_scope, profile_id, room_id) VALUES (?,?,?)')
    const insComp = raw.prepare('INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at) VALUES (?,?,?,?,?,?,?)')
    let n = 0
    const lid = () => `l${n++}`
    const PROFILES = 6
    const activeRooms: Array<{ roomId: string; queueStakes: Array<{ queueScope: string; profileId: string }> }> = []

    raw.exec('BEGIN')
    for (let p = 0; p < PROFILES; p++) {
      const pid = `hp-${p}`
      insProfile.run(pid, pid, pid)
      insProfile.run(`other-${p}`, `other-${p}`, `other-${p}`)
      for (let i = 0; i < 20; i++) insLedger.run(lid(), `queue:pre-${p}-${i}`, pid, null, 'stake_debit', 100, 900, '2026-07-10 12:00:00')           // исторически, непривързани
      for (let i = 0; i < 10; i++) {                                                                                                                  // привързани + завършен мач
        insLedger.run(lid(), `queue:b-${p}-${i}`, pid, null, 'stake_debit', 100, 900, '2026-12-01 12:00:00')
        insBind.run(`queue:b-${p}-${i}`, pid, `rb-${p}-${i}`)
        insComp.run(`rb-${p}-${i}:v1`, pid, `rb-${p}-${i}`, 'A', i % 2, 100, '2026-12-01 13:00:00')
      }
      for (let j = 10; j < 40; j++) insComp.run(`rx-${p}-${j}:v1`, pid, `rx-${p}-${j}`, 'B', j % 2, 100, '2026-09-01 13:00:00')                       // друга история на профила
      insLedger.run(lid(), `queue:bm-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-02 12:00:00')                                                 // свързан, без завършен мач
      insBind.run(`queue:bm-${p}`, pid, `rbm-${p}`)
      insLedger.run(lid(), `queue:act-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-03 12:00:00')                                                // свързан с активна маса
      insBind.run(`queue:act-${p}`, pid, `ract-${p}`)
      activeRooms.push({ roomId: `ract-${p}`, queueStakes: [] })
      insLedger.run(lid(), `queue:cx-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-03 13:00:00')                                                 // завършен мач на ДРУГ профил в същата маса
      insBind.run(`queue:cx-${p}`, pid, `rcx-${p}`)
      insComp.run(`rcx-${p}:v1`, `other-${p}`, `rcx-${p}`, 'A', 1, 100, '2026-12-03 14:00:00')
      insLedger.run(lid(), `queue:cy-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-03 15:00:00')                                                 // завършен мач на същия профил в ДРУГА маса
      insBind.run(`queue:cy-${p}`, pid, `rcy-${p}`)
      insLedger.run(lid(), `queue:orph-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-05 12:00:00')                                               // доказано осиротял
      insLedger.run(lid(), `queue:ref-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-05 12:00:00')                                                // върнат → изключен
      insLedger.run(lid(), `queue:ref-${p}`, pid, null, 'stake_refund', 100, 1000, '2026-12-05 12:01:00')
      insLedger.run(lid(), `queue:pay-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-05 12:00:00')                                                // изплатен → изключен
      insLedger.run(lid(), `queue:pay-${p}`, pid, null, 'winner_payout', 190, 1090, '2026-12-05 12:02:00')
      insLedger.run(lid(), `queue:xp-${p}`, pid, null, 'stake_debit', 100, 900, '2026-12-05 12:00:00')                                                 // връзка на ДРУГ профил → за този е непривързан
      insBind.run(`queue:xp-${p}`, `other-${p}`, `rxp-${p}`)
      insLedger.run(lid(), `rm-${p}:v3`, pid, null, 'stake_debit', 100, 900, '2026-12-05 12:00:00')                                                    // не е queue scope
      insLedger.run(lid(), `queue:same-${p}`, pid, null, 'stake_debit', 100, 900, '2026-07-10 12:00:00')                                               // същото време като pre-* (ред по room_id)
    }
    for (let d = 0; d < 15; d++) insLedger.run(lid(), `queue:del-${d}`, null, `gone-${d % 4}`, 'stake_debit', 100, 900, '2026-07-10 08:00:00')       // изтрит профил (NULL)
    raw.exec('COMMIT')

    console.log('\n[1] Идентични резултати (съдържание и ред)')
    const oldRows = raw.prepare(OLD_SQL).all()
    const newRows = raw.prepare(QUEUE_STAKE_RECONCILE_SELECT_SQL).all()
    check(`същият брой редове (${oldRows.length})`, oldRows.length === newRows.length && oldRows.length > 0, { old: oldRows.length, new: newRows.length })
    check('редовете са идентични, включително has_completion и последователността', JSON.stringify(oldRows) === JSON.stringify(newRows))
    const hc = (rows: unknown[]) => rows.filter((r) => (r as { has_completion: number }).has_completion === 1).length
    check(`has_completion=1 точно за привързаните със завършен мач (${PROFILES * 10})`, hc(newRows) === PROFILES * 10 && hc(oldRows) === hc(newRows), { old: hc(oldRows), new: hc(newRows) })
    const byScope = (scope: string) => (newRows as Array<{ queue_scope: string; has_completion: number; bound_room_id: string | null }>).find((r) => r.queue_scope === scope)
    check('завършен мач на друг профил → 0', byScope('queue:cx-0')?.has_completion === 0 && byScope('queue:cx-0')?.bound_room_id === 'rcx-0')
    check('завършен мач на същия профил в друга маса → 0', byScope('queue:cy-0')?.has_completion === 0)
    check('връзка на друг профил → непривързан (bound NULL, 0)', byScope('queue:xp-0')?.bound_room_id === null && byScope('queue:xp-0')?.has_completion === 0)
    check('върнат и изплатен вход са изключени; не-queue scope също', byScope('queue:ref-0') === undefined && byScope('queue:pay-0') === undefined && !(newRows as Array<{ queue_scope: string }>).some((r) => r.queue_scope.startsWith('rm-')))
    check('изтрит профил (NULL) присъства с has_completion 0', (newRows as Array<{ profile_id: string | null; has_completion: number }>).filter((r) => r.profile_id === null).length === 15)

    console.log('\n[2] План на заявката (без sqlite_stat1)')
    check('няма sqlite_stat1 (както в production)', (raw.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'`).get() as { n: number }).n === 0)
    const planOf = (sql: string) => (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join('\n')
    const oldPlan = planOf(OLD_SQL)
    const newPlan = planOf(QUEUE_STAKE_RECONCILE_SELECT_SQL)
    check('СТАРАТА ползва idx_..._profile_id за completion (документира проблема)', oldPlan.includes('idx_belot_match_completion_ledger_profile_id'), oldPlan)
    check('НОВАТА ползва idx_..._room за completion', newPlan.includes('SEARCH completion USING INDEX idx_belot_match_completion_ledger_room (room_id=?)'), newPlan)
    check('НОВАТА не ползва idx_..._profile_id', !newPlan.includes('idx_belot_match_completion_ledger_profile_id'), newPlan)
    console.log(newPlan.split('\n').map((l) => `        ${l}`).join('\n'))

    console.log('\n[3] Реалната функция reconcileOrphanedQueueStakes')
    const economy = await createMatchEconomyStore(dbPath)
    const r1 = economy.reconcileOrphanedQueueStakes({ activeRooms })
    const reasons = (reason: string) => r1.ambiguous.filter((i) => i.reason === reason).length
    check(`consumed = ${PROFILES * 10}`, r1.consumedByCompletedMatch.length === PROFILES * 10, r1.consumedByCompletedMatch.length)
    check(`inActiveRoom = ${PROFILES}`, r1.inActiveRoom.length === PROFILES, r1.inActiveRoom.length)
    check(`pre-tracking = ${PROFILES * 21} (точен брояч; без поединични елементи в бързия път)`, r1.counts.preTracking === PROFILES * 21 && reasons('pre-tracking-debit') === 0, r1.counts)
    check(`bound-room-missing = ${PROFILES * 3}`, reasons('bound-room-missing-without-completion') === PROFILES * 3, reasons('bound-room-missing-without-completion'))
    check('deleted-profile = 15', reasons('deleted-profile') === 15, reasons('deleted-profile'))
    check(`refunded = ${PROFILES * 2} (orph + xp, доказано осиротели), refundFailed = 0`, r1.refunded.length === PROFILES * 2 && r1.refundFailed.length === 0, { refunded: r1.refunded.length, failed: r1.refundFailed.length })
    const r2 = economy.reconcileOrphanedQueueStakes({ activeRooms })
    check('втори старт: нищо не се връща повторно; същите ambiguous/consumed', r2.refunded.length === 0 && r2.counts.ambiguous === r1.counts.ambiguous && r2.consumedByCompletedMatch.length === r1.consumedByCompletedMatch.length)

    console.log('\n[4] SQL в explainQueueStakeReconcileQuery.mjs = кода')
    check('НОВАТА в скрипта съвпада с QUEUE_STAKE_RECONCILE_SELECT_SQL', normalize(NEW_SQL_IN_SCRIPT) === normalize(QUEUE_STAKE_RECONCILE_SELECT_SQL))
    raw.close()
  } finally {
    // На Windows matchEconomyStore държи файла отворен до края на процеса.
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка в tmpdir */ }
  }

  console.log(`\n${passed} PASS, ${failed} FAIL`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

/**
 * Етап 9Д.3Г — периодичното довършване на „Човече“ без starvation
 * (реален activeLudoMatchSnapshotStore върху временна база + скенерът с курсор).
 *
 *  [C1] над 100 заседнали мача (60 замразени + 45 трайно неуспешни) ПРЕДИ 25
 *       допустими, всички с еднакъв updated_at → допустимите се обработват
 *       точно веднъж, в реда (updated_at, match_id); ≤100 прочетени и ≤10
 *       обработени на цикъл; лимитът от 10 не пропуска неразгледани редове;
 *  [C2] край на списъка → връщане в началото; след изтичане на backoff
 *       неуспешните се опитват пак (цялата обиколка);
 *  [C3] неразчетим ред и задържан мач не спират курсора / не се обработват.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createActiveLudoMatchSnapshotStore } from '../src/db/activeLudoMatchSnapshotStore.js'
import { createLudoSettlementScanner, LUDO_SETTLEMENT_BACKOFF_MS } from '../src/game/ludoSettlementScan.js'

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
console.log('\nLudo settlement scan (Етап 9Д.3Г)\n')

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const tempDir = await mkdtemp(join(tmpdir(), 'pika-ludo-scan-'))
try {
  const path = join(tempDir, 'scan.sqlite')
  const d = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  d.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);')
  for (const n of (await readdir(migrationsDir)).filter((f) => extname(f) === '.sql').sort((a, b) => a.localeCompare(b, 'en'))) {
    const sql = (await readFile(join(migrationsDir, n), 'utf8')).trim()
    if (!sql) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { d.exec(sql); continue }
    d.exec('BEGIN'); d.exec(sql); d.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(n); d.exec('COMMIT')
  }
  const SAME = '2026-12-09 10:00:00'
  const insert = d.prepare(`INSERT INTO active_ludo_match_snapshots (match_id, snapshot_version, ludo_room_id, match_status, revision, snapshot_json, is_active, finished_at, updated_at)
    VALUES (?, ?, 'room', 'finished', 5, ?, 1, ?, ?)`)
  const id = (i: number) => `m${String(i).padStart(3, '0')}`
  const json = (matchId: string, extra = '') => `{"matchId":"${matchId}","state":{"status":"finished"}${extra}}`
  for (let i = 0; i < 130; i++) insert.run(id(i), 1, json(id(i)), SAME, SAME) // еднакъв updated_at
  insert.run('m050x', 999, json('m050x'), SAME, SAME)                              // неразчетим (непозната версия)
  insert.run('m051x', 1, json('m051x', ',"settlementHold":{"reason":"no_pot","heldAt":"x"}'), SAME, SAME) // задържан
  d.close()

  const store = await createActiveLudoMatchSnapshotStore(path)
  const blocked = new Set(Array.from({ length: 60 }, (_, i) => id(i)))           // m000..m059 — замразени
  const failing = new Set(Array.from({ length: 45 }, (_, i) => id(60 + i)))      // m060..m104 — трайно неуспешни
  const calls: string[] = []
  let clock = 0
  const scanner = createLudoSettlementScanner({
    list: (limit, after) => store.listUnsettledFinished(limit, after),
    isBlocked: (matchId) => blocked.has(matchId),
    complete: (snapshot) => {
      calls.push(snapshot.matchId)
      if (failing.has(snapshot.matchId)) return 'pending'
      store.markMatchRemoved(snapshot.matchId) // уредено → почистено
      return 'done'
    },
    now: () => clock,
    log: () => {},
  })
  const reports: Array<ReturnType<typeof scanner.runCycle>> = []
  const cycle = () => { const r = scanner.runCycle(); reports.push(r); clock += 1_000; return r }

  await check('[C1] >100 stuck rows (60 frozen + 45 failing) with equal updated_at do not block the 25 eligible ones; ≤100 read / ≤10 processed per cycle; each eligible exactly once, in (updated_at, match_id) order', () => {
    for (let i = 0; i < 8; i++) cycle()
    const eligible = Array.from({ length: 25 }, (_, i) => id(105 + i))
    const doneCalls = calls.filter((m) => !failing.has(m))
    assert(JSON.stringify(doneCalls) === JSON.stringify(eligible), `eligible processed: ${doneCalls.length} ${JSON.stringify(doneCalls.slice(0, 5))}`)
    assert(reports.every((r) => r.read <= 100 && r.processed <= 10), JSON.stringify(reports))
    assert(!calls.some((m) => blocked.has(m)) && !calls.includes('m050x') && !calls.includes('m051x'), 'blocked/unparsable/held processed')
    const failingCalls = calls.filter((m) => failing.has(m))
    assert(failingCalls.length === 45 && new Set(failingCalls).size === 45, `failing attempted once each in the first pass: ${failingCalls.length}`)
    assert(reports.slice(0, 7).every((r) => r.processed === 10 || r.processed === 0 || r.examined === r.read), 'limit of 10 respected without skipping')
  })

  await check('[C2] end of list → back to the start; after the backoff the failing rows are retried (whole pass), still ≤10 per cycle', () => {
    const before = calls.length
    clock += LUDO_SETTLEMENT_BACKOFF_MS[0]! + 1
    for (let i = 0; i < 8; i++) cycle()
    const retried = calls.slice(before).filter((m) => failing.has(m))
    assert(retried.length === 45 && new Set(retried).size === 45, `retried ${retried.length}`)
    assert(reports.some((r) => r.wrapped) || reports.some((r) => r.read < 100), 'never wrapped')
    assert(reports.every((r) => r.read <= 100 && r.processed <= 10), 'limits')
    assert(store.listUnsettledFinished(1000).filter((r) => r.snapshot !== null).length === 105, 'remaining rows') // 60 замразени + 45 неуспешни; задържаният е изключен, неразчетимият е без snapshot
  })

  await check('[C3] the unparsable row and the held match never stop the cursor (held is not even listed)', () => {
    const listed = store.listUnsettledFinished(1000).map((r) => r.matchId)
    assert(listed.includes('m050x') && !listed.includes('m051x'), JSON.stringify(listed.slice(48, 54)))
  })
  store.close()
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}
console.log(`\nLudo settlement scan: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * Етап 9Д.3Г — атомарно приключване на „Човече“ (store ниво, реални store-ове,
 * fault injection на границата на node:sqlite от 9Д.2).
 *
 *  [A1] нормален финал: финал + история + изплащане в една транзакция; повторен
 *       финал на същия кандидат → конфликт, без второ плащане;
 *  [A2] грешка вътре в транзакцията (изплащането) → нищо не е записано;
 *  [A3] COMMIT неуспешен преди запис → незаписано;
 *  [A4] COMMIT изпълнен, докладван като неуспешен → проверка → записан, платен веднъж;
 *  [A5] COMMIT след прекратена от SQLite транзакция → доказано незаписано;
 *  [A6] неясен COMMIT + нечетима проверка → commit_unknown (без ново плащане);
 *  [A7] неуспешни COMMIT + ROLLBACK → fail-stop;
 *  [A8] вече платен друг победител → финалът се записва като ЗАДЪРЖАН, без плащане;
 *  [A9] несъответстваща сума; [A10] невалидни условия / без фонд → задържан;
 *  [A11] остаряла revision → конфликт, нищо не е записано;
 *  [A12] защита срещу възкресяване: задържан (без изплащане) и почистен (с
 *        изплащане) мач не може да бъде създаден отново от остарял запис;
 *  [A13] списъкът за довършване изключва задържаните; задържането е идемпотентно.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createLudoEconomyStore } from '../src/db/ludoEconomyStore.js'
import { createActiveLudoMatchSnapshotStore, LudoSnapshotWriteRejectedError } from '../src/db/activeLudoMatchSnapshotStore.js'
import { SqliteTransactionStillOpenError } from '../src/db/sqliteTransactionGuard.js'
import type { LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
// @ts-expect-error — plain JS тестов модул
import { addSqliteFault, clearSqliteFaults, installSqliteFaultInjection } from './fixtures/sqliteFaultInjection.mjs'

let passed = 0
let failed = 0
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  } finally { clearSqliteFaults() }
}
const capture = (fn: () => unknown): unknown => { try { fn() } catch (error) { return error } return null }
console.log('\nLudo atomic finish (Етап 9Д.3Г)\n')
installSqliteFaultInjection()
const IOERR_FSYNC = 10 | (4 << 8)
const IOERR_READ = 10 | (1 << 8)
const STAKE = 5000

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const tempDir = await mkdtemp(join(tmpdir(), 'pika-ludo-9d3d-'))
async function freshDb(name: string): Promise<string> {
  const path = join(tempDir, `${name}.sqlite`)
  const d = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  d.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);')
  for (const n of (await readdir(migrationsDir)).filter((f) => extname(f) === '.sql').sort((a, b) => a.localeCompare(b, 'en'))) {
    const sql = (await readFile(join(migrationsDir, n), 'utf8')).trim()
    if (!sql) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { d.exec(sql); continue }
    d.exec('BEGIN'); d.exec(sql); d.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(n); d.exec('COMMIT')
  }
  d.close()
  return path
}

try {
  const dbPath = await freshDb('main')
  const fatal: Error[] = []
  const economy = await createLudoEconomyStore(dbPath, { failStop: (e) => { fatal.push(e); throw e } })
  const snapshots = await createActiveLudoMatchSnapshotStore(dbPath)
  const view = new DatabaseSync(dbPath); view.exec('PRAGMA busy_timeout = 5000')
  const q = <T = any>(sql: string, ...p: unknown[]) => view.prepare(sql).all(...(p as never[])) as T[]
  const addProfile = (id: string) => {
    view.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, id.slice(0, 12), id.slice(0, 12))
    view.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(id)
  }
  const wallet = (id: string) => q<{ b: number }>('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', id)[0]!.b
  const payouts = (m: string) => q<{ profile_id: string; amount: number }>("SELECT profile_id, amount FROM ludo_match_economy_ledger WHERE match_id = ? AND entry_type = 'ludo_winner_payout'", m)
  const row = (m: string) => q<{ match_status: string; revision: number; snapshot_json: string }>('SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = ?', m)[0]
  const history = (m: string) => q<{ status: string; winner_profile_id: string | null; finished_at: string | null }>('SELECT status, winner_profile_id, finished_at FROM ludo_room_matches WHERE match_id = ?', m)[0]

  function base(matchId: string, a: string, b: string, revision: number, status: 'in_progress' | 'finished'): LudoMatchSnapshot {
    return {
      matchId, ludoRoomId: `room-${matchId}`, stake: STAKE, revision, serverNow: 0, deadlineAt: null,
      players: [{ profileId: a, displayName: 'A', avatarUrl: null, color: 'red' }, { profileId: b, displayName: 'B', avatarUrl: null, color: 'yellow' }],
      state: { status, winnerColor: status === 'finished' ? 'red' : null, leftColors: status === 'finished' ? ['yellow'] : [], activeColor: 'red', turnPhase: 'waiting_for_roll', turnVersion: revision } as never,
      events: [], botControlledColors: [], diceLuckByColor: {},
    }
  }
  /** Започнал мач (атомарният старт) с revision 3 в паметта; връща финалния кандидат (revision 4). */
  function startedMatch(): { matchId: string; a: string; b: string; final: LudoMatchSnapshot } {
    const matchId = randomUUID(), a = randomUUID(), b = randomUUID()
    addProfile(a); addProfile(b)
    const started = economy.collectLudoMatchStakesWithInitialSnapshot(matchId, [a, b], STAKE, base(matchId, a, b, 0, 'in_progress'))
    if (!started.ok) throw new Error(JSON.stringify(started))
    for (const revision of [1, 2, 3]) snapshots.upsertMatch(base(matchId, a, b, revision, 'in_progress'))
    return { matchId, a, b, final: base(matchId, a, b, 4, 'finished') }
  }

  await check('[A1] normal atomic finish: final snapshot + history + payout in ONE transaction; repeating the same candidate → conflict, no second payout', () => {
    const m = startedMatch(), w0 = wallet(m.a)
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'committed' && r.settlement.kind === 'paid' && r.settlement.winnerProfileId === m.a, JSON.stringify(r))
    assert(row(m.matchId)!.match_status === 'finished' && row(m.matchId)!.revision === 4, 'snapshot')
    assert(history(m.matchId)?.status === 'finished' && history(m.matchId)!.winner_profile_id === m.a && history(m.matchId)!.finished_at !== null, JSON.stringify(history(m.matchId)))
    assert(payouts(m.matchId).length === 1 && wallet(m.a) - w0 === (r.settlement as { prizeAmount: number }).prizeAmount, 'payout')
    const again = economy.finishLudoMatchAtomically(m.final)
    assert(again.status === 'conflict' && payouts(m.matchId).length === 1, JSON.stringify(again))
  })
  await check('[A2] failure INSIDE the transaction (credit fails) → rollback: still in_progress, no history finish, no payout', () => {
    const m = startedMatch(), w0 = wallet(m.a)
    addSqliteFault({ id: 'credit', sql: /yellow_coins_balance = yellow_coins_balance \+ \?/, errcode: 13, errstr: 'database or disk is full', remaining: 1, methods: ['run'] })
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'not_committed', JSON.stringify(r))
    assert(row(m.matchId)!.match_status === 'in_progress' && row(m.matchId)!.revision === 3 && history(m.matchId)?.status !== 'finished' && payouts(m.matchId).length === 0 && wallet(m.a) === w0, 'partial write')
  })
  await check('[A3] COMMIT fails before writing (transaction still open) → rollback → not_committed', () => {
    const m = startedMatch()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: 5, errstr: 'database is locked', remaining: 1, methods: ['exec'] })
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'not_committed' && row(m.matchId)!.match_status === 'in_progress' && payouts(m.matchId).length === 0, JSON.stringify(r))
  })
  await check('[A4] COMMIT executed but reported failed → verification: committed, paid once (no new payment)', () => {
    const m = startedMatch(), w0 = wallet(m.a)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'committed' && r.recoveredFromAmbiguousCommit === true && r.settlement.kind === 'paid', JSON.stringify(r))
    assert(payouts(m.matchId).length === 1 && wallet(m.a) - w0 === payouts(m.matchId)[0]!.amount, 'paid once')
  })
  await check('[A5] COMMIT failed after SQLite ended the transaction → verification proves absence → not_committed', () => {
    const m = startedMatch()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'not_committed' && row(m.matchId)!.match_status === 'in_progress' && payouts(m.matchId).length === 0, JSON.stringify(r))
  })
  await check('[A6] ambiguous COMMIT + unreadable verification → commit_unknown (no new payment, evidence kept)', () => {
    const m = startedMatch()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    addSqliteFault({ id: 'v', sql: /SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = \?/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 1, methods: ['get'], skip: 1 })
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'commit_unknown', JSON.stringify(r))
    assert(payouts(m.matchId).length === 1 && row(m.matchId)!.match_status === 'finished', 'the commit did happen (fixture)')
    const p = economy.payoutLudoMatchWinner(m.matchId, m.a)
    assert(p.ok && p.alreadyPaid && payouts(m.matchId).length === 1, 'later settlement paid again')
  })
  await check('[A7] COMMIT and ROLLBACK both fail → fail-stop (SqliteTransactionStillOpenError)', async () => {
    const isolatedPath = await freshDb('open-tx')
    const localFatal: Error[] = []
    const isolated = await createLudoEconomyStore(isolatedPath, { failStop: (e) => { localFatal.push(e); throw e } })
    const isolatedSnapshots = await createActiveLudoMatchSnapshotStore(isolatedPath)
    const iv = new DatabaseSync(isolatedPath)
    const a = randomUUID(), b = randomUUID(), matchId = randomUUID()
    for (const id of [a, b]) { iv.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, id.slice(0, 12), id.slice(0, 12)); iv.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(id) }
    iv.close()
    assert(isolated.collectLudoMatchStakesWithInitialSnapshot(matchId, [a, b], STAKE, base(matchId, a, b, 0, 'in_progress')).ok, 'start')
    isolatedSnapshots.upsertMatch(base(matchId, a, b, 1, 'in_progress'))
    isolatedSnapshots.close()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    addSqliteFault({ id: 'r', sql: /^ROLLBACK/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const thrown = capture(() => isolated.finishLudoMatchAtomically(base(matchId, a, b, 2, 'finished')))
    assert(thrown instanceof SqliteTransactionStillOpenError && localFatal.length === 1, String(thrown))
  })
  await check('[A8] a different winner already paid (legacy) → final committed as HELD (different_winner): no payment, evidence kept, history finished', () => {
    const m = startedMatch()
    view.prepare("INSERT INTO ludo_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after) VALUES (?, ?, ?, 'ludo_winner_payout', 8000, 0)").run(randomUUID(), m.matchId, m.b)
    const wa = wallet(m.a), wb = wallet(m.b)
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'committed' && r.settlement.kind === 'held' && r.settlement.reason === 'different_winner', JSON.stringify(r))
    assert(wallet(m.a) === wa && wallet(m.b) === wb && payouts(m.matchId).length === 1, 'money moved')
    assert(JSON.parse(row(m.matchId)!.snapshot_json).settlementHold?.reason === 'different_winner' && history(m.matchId)?.status === 'finished', 'evidence')
  })
  await check('[A9] recorded amount mismatch → HELD (amount_mismatch), no correction', () => {
    const m = startedMatch()
    view.prepare("INSERT INTO ludo_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after) VALUES (?, ?, ?, 'ludo_winner_payout', 1, 0)").run(randomUUID(), m.matchId, m.a)
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'committed' && r.settlement.kind === 'held' && r.settlement.reason === 'amount_mismatch' && payouts(m.matchId)[0]!.amount === 1, JSON.stringify(r))
  })
  await check('[A10] invalid financial terms → HELD (invalid_terms); identical previous payout → paid (no second credit)', () => {
    const m = startedMatch()
    view.prepare('UPDATE ludo_match_financial_terms SET entry_fee = entry_fee + 1 WHERE match_id = ?').run(m.matchId)
    const r = economy.finishLudoMatchAtomically(m.final)
    assert(r.status === 'committed' && r.settlement.kind === 'held' && r.settlement.reason === 'invalid_terms' && payouts(m.matchId).length === 0, JSON.stringify(r))
    const n = startedMatch()
    const p = economy.payoutLudoMatchWinner(n.matchId, n.a) // идентично предишно изплащане
    const w = wallet(n.a)
    const r2 = economy.finishLudoMatchAtomically(n.final)
    assert(p.ok && r2.status === 'committed' && r2.settlement.kind === 'paid' && wallet(n.a) === w && payouts(n.matchId).length === 1, JSON.stringify(r2))
  })
  await check('[A11] stale revision (stored state is not the expected previous revision) → conflict, nothing written', () => {
    const m = startedMatch()
    const r = economy.finishLudoMatchAtomically({ ...m.final, revision: 9 })
    assert(r.status === 'conflict' && row(m.matchId)!.match_status === 'in_progress' && payouts(m.matchId).length === 0, JSON.stringify(r))
  })
  await check('[A12] resurrection: a HELD match (no payout) and a cleaned-up PAID match cannot be re-created by a stale snapshot', () => {
    const held = startedMatch()
    view.prepare('UPDATE ludo_match_financial_terms SET entry_fee = entry_fee + 1 WHERE match_id = ?').run(held.matchId)
    assert(economy.finishLudoMatchAtomically(held.final).status === 'committed', 'held finish')
    const staleHeld = capture(() => snapshots.upsertMatch(base(held.matchId, held.a, held.b, 5, 'in_progress')))
    assert(staleHeld instanceof LudoSnapshotWriteRejectedError && row(held.matchId)!.match_status === 'finished', String(staleHeld))
    // Дори ако някой почисти реда (без изплащане) — историята е трайният знак.
    snapshots.markMatchRemoved(held.matchId)
    const afterCleanup = capture(() => snapshots.upsertMatch(base(held.matchId, held.a, held.b, 2, 'in_progress')))
    assert(afterCleanup instanceof LudoSnapshotWriteRejectedError && row(held.matchId) === undefined, String(afterCleanup))
    const paid = startedMatch()
    assert(economy.finishLudoMatchAtomically(paid.final).status === 'committed', 'paid finish')
    snapshots.markMatchRemoved(paid.matchId)
    assert(capture(() => snapshots.upsertMatch(base(paid.matchId, paid.a, paid.b, 3, 'in_progress'))) instanceof LudoSnapshotWriteRejectedError && row(paid.matchId) === undefined, 'paid resurrected')
  })
  await check('[A13] the completion list excludes held matches; marking a hold is idempotent (first time only)', () => {
    const pending = startedMatch()
    snapshots.upsertMatch(pending.final) // финал без уреждане (наследен път) → неуреден
    const held = startedMatch()
    view.prepare('UPDATE ludo_match_financial_terms SET entry_fee = entry_fee + 1 WHERE match_id = ?').run(held.matchId)
    economy.finishLudoMatchAtomically(held.final)
    const ids = snapshots.listUnsettledFinished(100).map((s) => s.matchId)
    assert(ids.includes(pending.matchId) && !ids.includes(held.matchId), JSON.stringify(ids))
    assert(snapshots.markSettlementHold(pending.matchId, { reason: 'no_pot', heldAt: 'x' }) === true, 'first hold')
    assert(snapshots.markSettlementHold(pending.matchId, { reason: 'no_pot', heldAt: 'y' }) === false, 'second hold')
    assert(!snapshots.listUnsettledFinished(100).some((s) => s.matchId === pending.matchId), 'held still listed')
    assert(fatal.length === 0, 'unexpected fail-stop')
  })
  view.close(); snapshots.close(); economy.close()
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}
console.log(`\nLudo atomic finish: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

/**
 * Етап 9Д.3Б — финансови и snapshot защити на „Човече“ (store ниво + реалният
 * стартов поток attemptLudoRoomStart/ludoRoomsStore върху реални store-ове).
 *
 *  [P1] изплащане, защитено ПО МАЧ: идентично повторение, друг победител,
 *       различна сума, няколко изплащания, две връзки, чужд write lock,
 *       неясен COMMIT (записан / прекратен от SQLite / нечетим);
 *  [P2] старт при реален SQLITE_BUSY и при действителен недостатъчен баланс;
 *  [P3] неуспешен COMMIT преди запис, записан COMMIT докладван като неуспешен,
 *       неуспешна последваща проверка (задържане със същия matchId, без
 *       напускане/изваждане/изтичане/нов старт), повторен опит, „рестарт“;
 *  [P4] монотонен snapshot запис;
 *  [P5] прекратена транзакция, неуспешен COMMIT, неуспешни COMMIT + ROLLBACK
 *       (fail-stop, не се поглъща като обикновен отказ).
 * Симулираните грешки са fault injection на границата на node:sqlite (9Д.2).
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
import { createLudoRoomsStore, type LudoRoom } from '../src/game/ludoRoomsStore.js'
import { createAttemptLudoRoomStart } from '../src/game/attemptLudoRoomStart.js'
import { createLudoMatchRuntime, type LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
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

console.log('\nLudo financial guards (Етап 9Д.3Б)\n')
installSqliteFaultInjection()
const IOERR_FSYNC = 10 | (4 << 8)
const IOERR_READ = 10 | (1 << 8)

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const tempDir = await mkdtemp(join(tmpdir(), 'pika-ludo-9d3b-'))
async function freshDb(name: string, profiles: string[], balance = 1_000_000): Promise<string> {
  const path = join(tempDir, `${name}.sqlite`)
  const d = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  d.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);')
  for (const n of (await readdir(migrationsDir)).filter((f) => extname(f) === '.sql').sort((a, b) => a.localeCompare(b, 'en'))) {
    const sql = (await readFile(join(migrationsDir, n), 'utf8')).trim()
    if (!sql) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { d.exec(sql); continue }
    d.exec('BEGIN'); d.exec(sql); d.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(n); d.exec('COMMIT')
  }
  for (const id of profiles) {
    d.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, id.slice(0, 8), id.slice(0, 8))
    d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, balance)
  }
  d.close()
  return path
}
const STAKE = 5000
function initialSnapshot(matchId: string, players: string[], extra: Partial<LudoMatchSnapshot> = {}): LudoMatchSnapshot {
  const colors = ['red', 'yellow', 'blue', 'green'] as const
  return {
    matchId, ludoRoomId: 'room-x', stake: STAKE, revision: 0, serverNow: Date.now(), deadlineAt: null,
    players: players.map((profileId, i) => ({ profileId, displayName: profileId.slice(0, 8), avatarUrl: null, color: colors[i]! })),
    state: { status: 'in_progress', winnerColor: null, leftColors: [], activeColor: 'red', turnPhase: 'waiting_for_roll', turnVersion: 0 } as never,
    events: [], botControlledColors: [], diceLuckByColor: {}, ...extra,
  }
}

try {
  const P = Array.from({ length: 8 }, () => randomUUID())
  const dbPath = await freshDb('main', P)
  const fatal: Error[] = []
  const failStop = (error: Error): never => { fatal.push(error); throw error }
  const economy = await createLudoEconomyStore(dbPath, { failStop })
  const economy2 = await createLudoEconomyStore(dbPath, { failStop }) // втора връзка
  const snapshots = await createActiveLudoMatchSnapshotStore(dbPath)
  const view = new DatabaseSync(dbPath); view.exec('PRAGMA busy_timeout = 5000')
  const q = <T = any>(sql: string, ...p: unknown[]) => view.prepare(sql).all(...(p as never[])) as T[]
  const wallet = (id: string) => q<{ b: number }>('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', id)[0]!.b
  const payouts = (m: string) => q<{ profile_id: string; amount: number }>("SELECT profile_id, amount FROM ludo_match_economy_ledger WHERE match_id = ? AND entry_type = 'ludo_winner_payout'", m)
  const debits = (m: string) => q("SELECT 1 FROM ludo_match_economy_ledger WHERE match_id = ? AND entry_type = 'ludo_stake_debit'", m).length
  const addProfile = (id: string, balance: number) => {
    view.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, id.slice(0, 12), id.slice(0, 12))
    view.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, balance)
  }
  const snapRow = (m: string) => q<{ match_status: string; revision: number; finished_at: string | null; snapshot_json: string }>('SELECT match_status, revision, finished_at, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = ?', m)[0]
  function startedMatch(players: [string, string]): string {
    const m = randomUUID()
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, players, STAKE, initialSnapshot(m, players))
    if (!r.ok) throw new Error(`collect: ${JSON.stringify(r)}`)
    return m
  }

  // ─── P1 ────────────────────────────────────────────────────────────────────
  await check('[P1a] first payout credits once; identical repeat (same winner, same amount) = alreadyPaid, no second credit', () => {
    const m = startedMatch([P[0]!, P[1]!])
    const w0 = wallet(P[0]!)
    const first = economy.payoutLudoMatchWinner(m, P[0]!)
    const again = economy2.payoutLudoMatchWinner(m, P[0]!)
    assert(first.ok && !first.alreadyPaid && again.ok && again.alreadyPaid && again.prizeAmount === first.prizeAmount, JSON.stringify({ first, again }))
    assert(wallet(P[0]!) - w0 === first.prizeAmount && payouts(m).length === 1, 'credit')
  })
  await check('[P1b] different winner (resurrected match) → payout_conflict, NO payout, wallets and ledger unchanged', () => {
    const m = startedMatch([P[0]!, P[1]!])
    economy.payoutLudoMatchWinner(m, P[0]!)
    const w1 = wallet(P[1]!), rows = JSON.stringify(payouts(m))
    const r = economy2.payoutLudoMatchWinner(m, P[1]!)
    assert(!r.ok && r.reason === 'payout_conflict' && r.conflict === 'different_winner', JSON.stringify(r))
    assert(wallet(P[1]!) === w1 && JSON.stringify(payouts(m)) === rows, 'changed')
  })
  await check('[P1c] recorded amount differs from the computed prize → amount_mismatch, no payout, no correction', () => {
    const m = startedMatch([P[0]!, P[1]!])
    economy.payoutLudoMatchWinner(m, P[0]!)
    view.prepare("UPDATE ludo_match_economy_ledger SET amount = amount + 1 WHERE match_id = ? AND entry_type = 'ludo_winner_payout'").run(m) // тестова база
    const w0 = wallet(P[0]!), rows = JSON.stringify(payouts(m))
    const r = economy.payoutLudoMatchWinner(m, P[0]!)
    assert(!r.ok && r.reason === 'payout_conflict' && r.conflict === 'amount_mismatch' && wallet(P[0]!) === w0 && JSON.stringify(payouts(m)) === rows, JSON.stringify(r))
  })
  await check('[P1d] several historical payouts → multiple_payouts for ANY winner, nothing paid, ledger untouched', () => {
    const m = startedMatch([P[0]!, P[1]!])
    economy.payoutLudoMatchWinner(m, P[0]!)
    view.prepare("INSERT INTO ludo_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after) VALUES (?, ?, ?, 'ludo_winner_payout', 1, 0)").run(randomUUID(), m, P[1]!)
    const rows = JSON.stringify(payouts(m))
    for (const winner of [P[0]!, P[1]!, P[2]!]) {
      const r = economy.payoutLudoMatchWinner(m, winner)
      assert(!r.ok && r.reason === 'payout_conflict' && r.conflict === 'multiple_payouts', JSON.stringify(r))
    }
    assert(JSON.stringify(payouts(m)) === rows, 'ledger changed')
  })
  await check('[P1e] concurrent writer: payout under a foreign BEGIN IMMEDIATE → storage_failed, nothing paid; the two connections never pay two winners', () => {
    const m = startedMatch([P[2]!, P[3]!])
    const lock = new DatabaseSync(dbPath); lock.exec('BEGIN IMMEDIATE')
    let r1
    try { r1 = economy.payoutLudoMatchWinner(m, P[2]!) } finally { lock.exec('ROLLBACK'); lock.close() }
    assert(!r1.ok && r1.reason === 'storage_failed' && payouts(m).length === 0, JSON.stringify(r1))
    const a = economy.payoutLudoMatchWinner(m, P[2]!), b = economy2.payoutLudoMatchWinner(m, P[3]!)
    assert(a.ok && !a.alreadyPaid && !b.ok && b.reason === 'payout_conflict' && payouts(m).length === 1, JSON.stringify({ a, b }))
  })
  await check('[P1f] ambiguous payout COMMIT: executed → verified paid once; terminated by SQLite → storage_failed with ORIGINAL error; unreadable → commit_unknown (no retry)', () => {
    const m1 = startedMatch([P[4]!, P[5]!]), w0 = wallet(P[4]!)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const r1 = economy.payoutLudoMatchWinner(m1, P[4]!)
    clearSqliteFaults()
    assert(r1.ok && !r1.alreadyPaid && payouts(m1).length === 1 && wallet(P[4]!) - w0 === r1.prizeAmount, JSON.stringify(r1))
    const again = economy.payoutLudoMatchWinner(m1, P[4]!)
    assert(again.ok && again.alreadyPaid && wallet(P[4]!) - w0 === r1.prizeAmount, 'second credit')
    const m2 = startedMatch([P[4]!, P[5]!]), w1 = wallet(P[4]!)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    const r2 = economy.payoutLudoMatchWinner(m2, P[4]!)
    clearSqliteFaults()
    assert(!r2.ok && r2.reason === 'storage_failed' && r2.message === 'disk I/O error' && payouts(m2).length === 0 && wallet(P[4]!) === w1, JSON.stringify(r2))
    const m3 = startedMatch([P[4]!, P[5]!])
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    addSqliteFault({ id: 'v', sql: /entry_type = 'ludo_winner_payout'\s+ORDER BY/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 1, methods: ['all'], skip: 1 })
    let calls = 0
    const r3 = economy.payoutLudoMatchWinner(m3, P[4]!)
    calls += 1
    clearSqliteFaults()
    assert(!r3.ok && r3.reason === 'commit_unknown' && calls === 1, JSON.stringify(r3))
    const settle = economy.payoutLudoMatchWinner(m3, P[4]!) // по-късно (recovery) — идемпотентно
    assert(settle.ok && settle.alreadyPaid && payouts(m3).length === 1, JSON.stringify(settle))
    assert(fatal.length === 0, 'unexpected fail-stop')
  })

  // ─── P2/P3 store ниво ──────────────────────────────────────────────────────
  await check('[P2a] real SQLITE_BUSY at start → storage_failed (NOT insufficient balance), nothing debited, no snapshot', () => {
    const m = randomUUID(), lock = new DatabaseSync(dbPath); lock.exec('BEGIN IMMEDIATE')
    let r
    try { r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[6]!, P[7]!], STAKE, initialSnapshot(m, [P[6]!, P[7]!])) } finally { lock.exec('ROLLBACK'); lock.close() }
    assert(!r.ok && r.reason === 'storage_failed' && r.insufficientProfileId === null && debits(m) === 0 && snapRow(m) === undefined, JSON.stringify(r))
  })
  await check('[P2b] real insufficient balance keeps the previous behaviour (insufficient_balance + profile)', async () => {
    const poor = randomUUID(); addProfile(poor, 10)
    const m = randomUUID()
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[6]!, poor], STAKE, initialSnapshot(m, [P[6]!, poor]))
    assert(!r.ok && r.reason === 'insufficient_balance' && r.insufficientProfileId === poor && debits(m) === 0, JSON.stringify(r))
  })
  await check('[P3a] COMMIT fails before writing (transaction still open) → ROLLBACK, storage_failed, nothing written', () => {
    const m = randomUUID()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: 5, errstr: 'database is locked', remaining: 1, methods: ['exec'] })
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[6]!, P[7]!], STAKE, initialSnapshot(m, [P[6]!, P[7]!]))
    assert(!r.ok && r.reason === 'storage_failed' && debits(m) === 0 && snapRow(m) === undefined, JSON.stringify(r))
  })
  await check('[P3b] COMMIT executed but reported failed → verification proves all records → ok (recoveredFromAmbiguousCommit), debited once', () => {
    const m = randomUUID(), w0 = wallet(P[6]!)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[6]!, P[7]!], STAKE, initialSnapshot(m, [P[6]!, P[7]!]))
    assert(r.ok && r.recoveredFromAmbiguousCommit === true && debits(m) === 2 && w0 - wallet(P[6]!) === STAKE, JSON.stringify(r))
  })
  await check('[P3c] COMMIT failed after SQLite ended the transaction → verification proves absence → storage_failed, original error kept', () => {
    const m = randomUUID()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[6]!, P[7]!], STAKE, initialSnapshot(m, [P[6]!, P[7]!]))
    assert(!r.ok && r.reason === 'storage_failed' && r.message === 'disk I/O error' && debits(m) === 0, JSON.stringify(r))
  })
  await check('[P3d] ambiguous COMMIT + unreadable verification → commit_unknown (neither success nor final failure); contradictory state detected', () => {
    const m = randomUUID()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    addSqliteFault({ id: 'v', sql: /SELECT profile_id, amount FROM ludo_match_economy_ledger\s+WHERE match_id = \? AND entry_type = 'ludo_stake_debit'/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 1, methods: ['all'] })
    const players = [P[6]!, P[7]!]
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, players, STAKE, initialSnapshot(m, players))
    assert(!r.ok && r.reason === 'commit_unknown', JSON.stringify(r))
    assert(economy.verifyLudoMatchStart(m, players, STAKE, initialSnapshot(m, players)) === 'committed', 'not committed')
    assert(economy.verifyLudoMatchStart(m, players, STAKE + 1, initialSnapshot(m, players)) === 'contradictory', 'contradictory not detected')
  })

  // ─── P2/P3 през attemptLudoRoomStart + ludoRoomsStore ──────────────────────
  function roomHarness() {
    const runtime = createLudoMatchRuntime({ onSnapshot: () => {} })
    const events = { ready: [] as string[], ejected: [] as string[], failed: 0, pending: 0 }
    const timers: Array<() => void> = []
    const store = createLudoRoomsStore({
      onRoomsChanged: () => {}, onMemberKicked: () => {},
      onRoomReady: (_room, matchId) => { events.ready.push(matchId) },
    })
    const attempt = createAttemptLudoRoomStart({
      ludoRoomsStore: store, ludoEconomyStore: economy,
      buildInitialMatch: (room, matchId) => runtime.buildInitialMatch(room, matchId),
      hasEnoughBalance: () => true,
      onPlayerEjectedForInsufficientBalance: (connectionId) => { events.ejected.push(connectionId) },
      onRoomUpdated: () => {},
      onStartFailed: () => { events.failed += 1 },
      onStartPending: () => { events.pending += 1 },
      schedule: (cb) => { timers.push(cb) },
      log: () => {},
    })
    function room(a: string, b: string): LudoRoom {
      const created = store.createRoom({ connectionId: `c-${a}`, profileId: a, displayName: 'A', avatarUrl: null, stake: STAKE as never, playerCount: 2, manualStart: true })
      if (!created.ok) throw new Error(created.message)
      const joined = store.joinRoom({ roomId: created.room.id, connectionId: `c-${b}`, profileId: b, displayName: 'B', avatarUrl: null })
      if (!joined.ok) throw new Error(joined.message)
      return joined.room
    }
    return { store, attempt, events, timers, room }
  }
  await check('[P2c] attemptLudoRoomStart under real SQLITE_BUSY → start_failed: room and players kept, nobody ejected, no debit; retry after release starts once', () => {
    const h = roomHarness(), [a, b] = [randomUUID(), randomUUID()]
    for (const id of [a, b]) addProfile(id, 100000)
    const room = h.room(a, b)
    const lock = new DatabaseSync(dbPath); lock.exec('BEGIN IMMEDIATE')
    let r
    try { r = h.attempt(room.id) } finally { lock.exec('ROLLBACK'); lock.close() }
    assert(r.outcome === 'start_failed' && h.events.failed === 1 && h.events.ejected.length === 0 && h.store.getRoomById(room.id)?.players.length === 2, JSON.stringify({ r, e: h.events }))
    assert(q('SELECT 1 FROM ludo_match_economy_ledger WHERE profile_id IN (?, ?)', a, b).length === 0, 'debited')
    const again = h.attempt(room.id)
    assert(again.outcome === 'started' && h.events.ready.length === 1 && debits(again.matchId) === 2, JSON.stringify(again))
  })
  await check('[P3e] ambiguous start + unreadable verification → room HELD with the same matchId: no leave/kick/new start/expiry/join; recheck resolves committed exactly once', () => {
    const h = roomHarness(), [a, b] = [randomUUID(), randomUUID()]
    for (const id of [a, b]) addProfile(id, 100000)
    const room = h.room(a, b)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    addSqliteFault({ id: 'v', sql: /SELECT profile_id, amount FROM ludo_match_economy_ledger\s+WHERE match_id = \? AND entry_type = 'ludo_stake_debit'/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 2, methods: ['all'] })
    const r = h.attempt(room.id)
    assert(r.outcome === 'start_pending' && h.events.pending === 1 && h.store.isRoomStartHeld(room.id), JSON.stringify(r))
    const matchId = r.matchId
    // Участниците остават заети (ангажиментът в „Човече“ е по профила в стаята).
    assert(h.store.leaveRoom(`c-${a}`)?.players.length === 2 && h.store.getRoomByProfileId(a)?.id === room.id, 'left while held')
    assert(!h.store.kickMember(`c-${a}`, b).ok && !h.store.startRoom(`c-${a}`).ok, 'kick/start while held')
    assert(h.store.expireIfDue(room.id) === false, 'expired while held')
    // Нечетима проверка → остава задържана, нов matchId НЕ се генерира.
    const recheck1 = h.attempt(room.id)
    assert(recheck1.outcome === 'start_pending' && recheck1.matchId === matchId && h.events.ready.length === 0, JSON.stringify(recheck1))
    // Проверката минава → стартът се финализира точно веднъж със същия matchId.
    h.timers.splice(0).forEach((t) => t())
    assert(h.events.ready.length === 1 && h.events.ready[0] === matchId && !h.store.isRoomStartHeld(room.id) && h.store.getRoomById(room.id) === null, JSON.stringify(h.events))
    assert(debits(matchId) === 2 && q('SELECT 1 FROM ludo_match_economy_ledger WHERE profile_id = ? AND entry_type = ?', a, 'ludo_stake_debit').length === 1, 'debits')
    h.timers.splice(0).forEach((t) => t())
    assert(h.events.ready.length === 1, 'second finalize')
  })
  await check('[P3f] ambiguous start proven NOT committed by the recheck → hold released, start_failed, nothing debited; a new start then works once', () => {
    const h = roomHarness(), [a, b] = [randomUUID(), randomUUID()]
    for (const id of [a, b]) addProfile(id, 100000)
    const room = h.room(a, b)
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    addSqliteFault({ id: 'v', sql: /SELECT profile_id, amount FROM ludo_match_economy_ledger\s+WHERE match_id = \? AND entry_type = 'ludo_stake_debit'/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 1, methods: ['all'] })
    const r = h.attempt(room.id)
    assert(r.outcome === 'start_pending', JSON.stringify(r))
    clearSqliteFaults()
    const resolved = h.attempt(room.id)
    assert(resolved.outcome === 'start_failed' && !h.store.isRoomStartHeld(room.id) && debits(r.matchId) === 0 && h.store.getRoomById(room.id)?.players.length === 2, JSON.stringify(resolved))
    const fresh = h.attempt(room.id)
    assert(fresh.outcome === 'started' && fresh.matchId !== r.matchId && debits(fresh.matchId) === 2 && h.events.ready.length === 1, JSON.stringify(fresh))
  })
  await check('[P3g] "restart" after an ambiguous committed start: a new process sees the match in active snapshots (recovery restores it, no second debit)', async () => {
    const m = randomUUID(), players = [P[6]!, P[7]!]
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    addSqliteFault({ id: 'v', sql: /SELECT profile_id, amount FROM ludo_match_economy_ledger\s+WHERE match_id = \? AND entry_type = 'ludo_stake_debit'/, errcode: IOERR_READ, errstr: 'disk I/O error', remaining: 1, methods: ['all'] })
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, players, STAKE, initialSnapshot(m, players))
    clearSqliteFaults()
    assert(!r.ok && r.reason === 'commit_unknown', JSON.stringify(r))
    const fresh = await createActiveLudoMatchSnapshotStore(dbPath)
    const restored = fresh.loadActiveMatches().find((s) => s.matchId === m)
    fresh.close()
    assert(restored?.state.status === 'in_progress' && restored.revision === 0 && debits(m) === 2, 'not restorable')
  })

  // ─── P4 ────────────────────────────────────────────────────────────────────
  await check('[P4a] start re-persist at revision 0 with deadline metadata only (createMatch after the start transaction) is accepted', () => {
    const m = startedMatch([P[0]!, P[1]!])
    const res = snapshots.upsertMatch({ ...initialSnapshot(m, [P[0]!, P[1]!]), deadlineAt: Date.now() + 5000 })
    assert(res === 'written' && JSON.parse(snapRow(m)!.snapshot_json).deadlineAt !== null, String(res))
  })
  await check('[P4b] identical rewrite accepted; conflicting same revision rejected; older revision rejected; DB unchanged on rejection', () => {
    const m = startedMatch([P[0]!, P[1]!]), base = initialSnapshot(m, [P[0]!, P[1]!])
    assert(snapshots.upsertMatch({ ...base, revision: 3 }) === 'written', 'rev3')
    assert(snapshots.upsertMatch({ ...base, revision: 3 }) === 'written', 'identical')
    const before = snapRow(m)!.snapshot_json
    const conflicting = capture(() => snapshots.upsertMatch({ ...base, revision: 3, state: { ...base.state, activeColor: 'yellow' } as never }))
    const stale = capture(() => snapshots.upsertMatch({ ...base, revision: 2 }))
    assert(conflicting instanceof LudoSnapshotWriteRejectedError && conflicting.reason === 'conflicting_same_revision', String(conflicting))
    assert(stale instanceof LudoSnapshotWriteRejectedError && stale.reason === 'stale_revision', String(stale))
    assert(snapRow(m)!.snapshot_json === before && snapRow(m)!.revision === 3, 'changed')
  })
  await check('[P4c] legitimate orchestration change (botControlledColors, higher revision) is accepted', () => {
    const m = startedMatch([P[0]!, P[1]!]), base = initialSnapshot(m, [P[0]!, P[1]!])
    assert(snapshots.upsertMatch({ ...base, revision: 1, botControlledColors: ['red'] }) === 'written' && JSON.parse(snapRow(m)!.snapshot_json).botControlledColors[0] === 'red', 'orchestration')
  })
  await check('[P4d] finished is final: later in_progress (even higher revision) rejected, finished_at kept; identical finished rewrite = unchanged', () => {
    const m = startedMatch([P[0]!, P[1]!]), base = initialSnapshot(m, [P[0]!, P[1]!])
    const fin = { ...base, revision: 7, state: { ...base.state, status: 'finished', winnerColor: 'red' } as never }
    assert(snapshots.upsertMatch(fin) === 'written', 'finish')
    const finishedAt = snapRow(m)!.finished_at
    const back = capture(() => snapshots.upsertMatch({ ...base, revision: 9 }))
    assert(back instanceof LudoSnapshotWriteRejectedError && back.reason === 'finished' && snapRow(m)!.match_status === 'finished' && snapRow(m)!.finished_at === finishedAt && finishedAt !== null, String(back))
    assert(snapshots.upsertMatch(fin) === 'unchanged', 'identical finished')
    // След финала: следващ finished със същия победител (напр. връщане на контрола) — допустим, finished_at остава;
    // друг победител — отказ.
    assert(snapshots.upsertMatch({ ...fin, revision: 8, botControlledColors: ['red'] }) === 'written' && snapRow(m)!.finished_at === finishedAt, 'same-winner post-final')
    const otherWinner = capture(() => snapshots.upsertMatch({ ...fin, revision: 9, state: { ...base.state, status: 'finished', winnerColor: 'yellow' } as never }))
    assert(otherWinner instanceof LudoSnapshotWriteRejectedError && otherWinner.reason === 'finished' && JSON.parse(snapRow(m)!.snapshot_json).state.winnerColor === 'red', String(otherWinner))
  })
  await check('[P4e] after normal cleanup (paid + removed) a stale write cannot re-create the match (in_progress or finished)', () => {
    const m = startedMatch([P[0]!, P[1]!]), base = initialSnapshot(m, [P[0]!, P[1]!])
    snapshots.upsertMatch({ ...base, revision: 5, state: { ...base.state, status: 'finished', winnerColor: 'red' } as never })
    assert(economy.payoutLudoMatchWinner(m, P[0]!).ok, 'payout')
    snapshots.markMatchRemoved(m)
    for (const stale of [{ ...base, revision: 4 }, { ...base, revision: 6, state: { ...base.state, status: 'finished', winnerColor: 'red' } as never }]) {
      const e = capture(() => snapshots.upsertMatch(stale))
      assert(e instanceof LudoSnapshotWriteRejectedError && e.reason === 'settled_or_finished_history' && snapRow(m) === undefined, String(e))
    }
  })
  await check('[P4f] a match finished in history (no payout) cannot be re-created by a stale INSERT either', () => {
    const m = randomUUID(), base = initialSnapshot(m, [P[0]!, P[1]!])
    view.prepare(`INSERT INTO ludo_room_matches (match_id, ludo_room_id, status, stake, player_count, players_json, started_at, finished_at) VALUES (?, 'r', 'finished', ?, 2, '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run(m, STAKE)
    const e = capture(() => snapshots.upsertMatch(base))
    assert(e instanceof LudoSnapshotWriteRejectedError && snapRow(m) === undefined, String(e))
  })

  // ─── P5 ────────────────────────────────────────────────────────────────────
  await check('[P5a] start: COMMIT and ROLLBACK both fail → fail-stop (SqliteTransactionStillOpenError), NOT returned as a normal refusal', async () => {
    const isolatedPath = await freshDb('open-tx-start', [P[0]!, P[1]!])
    const localFatal: Error[] = []
    const isolated = await createLudoEconomyStore(isolatedPath, { failStop: (e) => { localFatal.push(e); throw e } })
    const m = randomUUID()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    addSqliteFault({ id: 'r', sql: /^ROLLBACK/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const thrown = capture(() => isolated.collectLudoMatchStakesWithInitialSnapshot(m, [P[0]!, P[1]!], STAKE, initialSnapshot(m, [P[0]!, P[1]!])))
    assert(thrown instanceof SqliteTransactionStillOpenError && localFatal.length === 1, String(thrown))
  })
  await check('[P5b] payout: failure inside the transaction + failed ROLLBACK → fail-stop; default failStop also schedules an uncatchable rethrow', async () => {
    const isolatedPath = await freshDb('open-tx-payout', [P[0]!, P[1]!])
    const localFatal: Error[] = []
    const isolated = await createLudoEconomyStore(isolatedPath, { failStop: (e) => { localFatal.push(e); throw e } })
    const m = randomUUID()
    assert(isolated.collectLudoMatchStakesWithInitialSnapshot(m, [P[0]!, P[1]!], STAKE, initialSnapshot(m, [P[0]!, P[1]!])).ok, 'collect')
    addSqliteFault({ id: 'credit', sql: /yellow_coins_balance = yellow_coins_balance \+ \?/, errcode: 13, errstr: 'database or disk is full', remaining: 1, methods: ['run'] })
    addSqliteFault({ id: 'r', sql: /^ROLLBACK/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const thrown = capture(() => isolated.payoutLudoMatchWinner(m, P[0]!))
    assert(thrown instanceof SqliteTransactionStillOpenError && localFatal.length === 1, String(thrown))
    const { failStopProcess } = await import('../src/db/sqliteTransactionGuard.js')
    const scheduled: unknown[] = []
    const original = process.nextTick
    ;(process as { nextTick: unknown }).nextTick = (fn: () => void) => { scheduled.push(fn) }
    try { capture(() => failStopProcess(new Error('x'))) } finally { (process as { nextTick: unknown }).nextTick = original }
    assert(scheduled.length === 1, 'no uncatchable rethrow scheduled')
  })
  await check('[P5c] transaction terminated by SQLite on COMMIT (start and payout): original error preserved, no "no transaction is active", no fail-stop', () => {
    const m = randomUUID()
    addSqliteFault({ id: 'c', sql: /^COMMIT/, errcode: 13, errstr: 'database or disk is full', remaining: 1, methods: ['exec'], autoRollback: true })
    const r = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[2]!, P[3]!], STAKE, initialSnapshot(m, [P[2]!, P[3]!]))
    assert(!r.ok && r.message === 'database or disk is full' && !/no transaction/.test(r.message), JSON.stringify(r))
    assert(fatal.length === 0, 'fail-stop')
    // Връзката е без отворена транзакция: следваща операция минава нормално.
    const next = economy.collectLudoMatchStakesWithInitialSnapshot(m, [P[2]!, P[3]!], STAKE, initialSnapshot(m, [P[2]!, P[3]!]))
    assert(next.ok && debits(m) === 2, JSON.stringify(next))
  })
  view.close(); snapshots.close(); economy.close(); economy2.close()
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}

console.log(`\nLudo financial guards: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

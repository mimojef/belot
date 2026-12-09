/**
 * Етап 9Д.4В — финансови защити при Белот (без сървър; нови временни бази с
 * всички миграции; симулирани грешки през fault injection).
 *
 *  [P1–P8] payoutMatchWinners: двамата победители веднъж; идемпотентност;
 *          неясен COMMIT (записан / незаписан); сигурен неуспех; неуспешен
 *          ROLLBACK → fail-stop; конфликт с друг печеливш отбор / сума /
 *          частично плащане → задържане без плащане;
 *  [S1–S6] атомарен старт (частна маса / реванш): залози + snapshot заедно;
 *          недостатъчен баланс; неуреден маркер за финала; BUSY; неясен COMMIT;
 *  [L1–L4] изход със санкция: санкция + snapshot заедно; отхвърлен snapshot;
 *          неясен COMMIT; грешка преди COMMIT;
 *  [M1–M3] траен маркер за финала: не се презаписва и не се трие от
 *          обичайните пътища; списък с keyset курсор; махане само при уреждане;
 *  [Q1]    неясен COMMIT при удържането за опашката → без второ удържане.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createMatchEconomyStore, getRoomStakeLedgerScope } from '../src/db/matchEconomyStore.js'
import { createActiveRoomSnapshotStore } from '../src/db/activeRoomSnapshotStore.js'
import { createTableExitPenaltyStore } from '../src/db/tableExitPenaltyStore.js'
import { SqliteTransactionStillOpenError } from '../src/db/sqliteTransactionGuard.js'
import { createServerRoom } from '../src/core/createServerRoom.js'
import type { ServerRoom } from '../src/core/serverTypes.js'
import type { PlayerProgressStore } from '../src/db/playerProgressStore.js'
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
console.log('\nBelot financial guards (Етап 9Д.4В)\n')
installSqliteFaultInjection()
const IOERR = 10
const BUSY = 5
const STAKE = 5000
const PRIZE = 9000

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const tempDir = await mkdtemp(join(tmpdir(), 'pika-belot-9d4c-'))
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
const q = <T>(path: string, sql: string, ...params: unknown[]): T[] => {
  const d = new DatabaseSync(path)
  try { return d.prepare(sql).all(...(params as never[])) as T[] } finally { d.close() }
}
const wallet = (path: string, id: string) => q<{ b: number }>(path, 'SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', id)[0]!.b
const ledger = (path: string, scope: string, type: string) => q<{ profile_id: string; amount: number }>(path, 'SELECT profile_id, amount FROM match_economy_ledger WHERE room_id = ? AND entry_type = ?', scope, type)

function human(profileId: string): never {
  return { kind: 'human', playerId: profileId, connectionId: null, isConnected: false, joinedAt: 1, lastSeenAt: 1, reconnectToken: null, permanentlyLeftAt: null, identity: { profileId, displayName: profileId.slice(0, 8) } } as never
}
const SEATS = ['bottom', 'right', 'top', 'left'] as const
/** Отбор A = bottom + top (players[0], players[2]). */
function belotRoom(roomId: string, players: string[], opts: { version: number; winner?: 'A' | 'B' | null; status?: 'playing' | 'finished' }): ServerRoom {
  const base = createServerRoom({ roomId, config: { stakeAmount: STAKE } })
  const seats = { ...base.seats }
  SEATS.forEach((seat, i) => { seats[seat] = { ...base.seats[seat], participant: human(players[i]!) } })
  const timer = { startedAt: 1, expiresAt: 2, durationMs: 1 }
  const authoritativeState = opts.winner
    ? { phase: 'match-ended', phaseEnteredAt: 1, timer, matchEnded: { winnerTeam: opts.winner } }
    : { phase: 'cutting', phaseEnteredAt: 1, timer }
  return { ...base, status: opts.status ?? 'playing', seats, game: { ...base.game, phase: 'playing' as never, stateVersion: opts.version, startedAt: 111, authoritativeState: authoritativeState as never } }
}
class FailStopCalled extends Error {}
const failStop = (error: Error): never => { throw new FailStopCalled(error.message) }
const economy = (path: string) => createMatchEconomyStore(path, { getPrize: () => PRIZE, failStop })
const capture = (fn: () => unknown): unknown => { try { fn() } catch (error) { return error } return null }

try {
  const P = Array.from({ length: 4 }, () => randomUUID())
  const winners = [P[0]!, P[2]!]

  await check('[P1] both winners paid exactly once; a second call is idempotent (no new rows, same amounts)', async () => {
    const db = await freshDb('p1', P)
    const econ = await economy(db)
    const room = belotRoom('r-p1', P, { version: 40, winner: 'A', status: 'finished' })
    const first = econ.payoutMatchWinners(room)
    const again = econ.payoutMatchWinners(room)
    econ.close()
    const rows = ledger(db, getRoomStakeLedgerScope(room), 'winner_payout')
    assert(first.ok && again.ok, JSON.stringify([first, again]))
    assert(rows.length === 2 && rows.every((r) => winners.includes(r.profile_id) && r.amount === PRIZE), JSON.stringify(rows))
    assert(wallet(db, P[0]!) === 1_000_000 + PRIZE && wallet(db, P[1]!) === 1_000_000, 'wallets')
    assert(Object.values(again.awardedPerSeat).every((a) => a === PRIZE), 'historical amounts')
  })

  await check('[P2] unclear COMMIT (IOERR after a successful COMMIT) → verified complete → ok, paid once', async () => {
    const db = await freshDb('p2', P)
    const econ = await economy(db)
    const room = belotRoom('r-p2', P, { version: 40, winner: 'A', status: 'finished' })
    addSqliteFault({ id: 'arm', sql: /INSERT INTO match_economy_ledger/, methods: ['run'], args: /winner_payout/, remaining: 1, arm: { sql: '^COMMIT', methods: ['exec'], after: true, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 } })
    const result = econ.payoutMatchWinners(room)
    clearSqliteFaults()
    const again = econ.payoutMatchWinners(room)
    econ.close()
    assert(result.ok && again.ok, JSON.stringify(result))
    assert(ledger(db, getRoomStakeLedgerScope(room), 'winner_payout').length === 2 && wallet(db, P[0]!) === 1_000_000 + PRIZE, 'paid once')
  })

  await check('[P3] COMMIT fails with the transaction still open (BUSY) → rolled back, ok:false (not settled); retry pays once', async () => {
    const db = await freshDb('p3', P)
    const econ = await economy(db)
    const room = belotRoom('r-p3', P, { version: 40, winner: 'A', status: 'finished' })
    addSqliteFault({ id: 'arm', sql: /INSERT INTO match_economy_ledger/, methods: ['run'], args: /winner_payout/, remaining: 1, arm: { sql: '^COMMIT', methods: ['exec'], errcode: BUSY, errstr: 'database is locked', remaining: 1 } })
    const result = econ.payoutMatchWinners(room)
    clearSqliteFaults()
    assert(!result.ok && result.settled !== true, JSON.stringify(result))
    assert(ledger(db, getRoomStakeLedgerScope(room), 'winner_payout').length === 0 && wallet(db, P[0]!) === 1_000_000, 'nothing paid')
    const retry = econ.payoutMatchWinners(room)
    econ.close()
    assert(retry.ok && ledger(db, getRoomStakeLedgerScope(room), 'winner_payout').length === 2, 'retry paid')
  })

  await check('[P4] failed ROLLBACK leaves the transaction open → fail-stop (SqliteTransactionStillOpenError)', async () => {
    const db = await freshDb('p4', P)
    const econ = await economy(db)
    const room = belotRoom('r-p4', P, { version: 40, winner: 'A', status: 'finished' })
    addSqliteFault({ id: 'ins', sql: /INSERT INTO match_economy_ledger/, methods: ['run'], args: /winner_payout/, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 })
    addSqliteFault({ id: 'rb', sql: /^ROLLBACK/, methods: ['exec'], errcode: IOERR, errstr: 'disk I/O error', remaining: 1 })
    const thrown = capture(() => econ.payoutMatchWinners(room))
    clearSqliteFaults()
    assert(thrown instanceof FailStopCalled && thrown.message.includes(new SqliteTransactionStillOpenError('x').name === 'SqliteTransactionStillOpenError' ? 'transaction still open' : ''), String(thrown))
  })

  for (const [label, preset, reason] of [
    ['[P5] payout already recorded for a LOSING-team profile (different winning team)', [{ id: 1, amount: PRIZE }], 'different_winner'],
    ['[P6] existing winner payout with a different amount', [{ id: 0, amount: PRIZE + 1 }], 'amount_mismatch'],
    ['[P7] only one of the two winners already paid (partial)', [{ id: 0, amount: PRIZE }], 'partial'],
  ] as const) {
    await check(`${label} → held (payout-missing + conflict context), nothing paid, history untouched`, async () => {
      const db = await freshDb(`p-${reason}`, P)
      const room = belotRoom(`r-${reason}`, P, { version: 40, winner: 'A', status: 'finished' })
      const scope = getRoomStakeLedgerScope(room)
      const d = new DatabaseSync(db)
      for (const row of preset) d.prepare("INSERT INTO match_economy_ledger (ledger_id, room_id, profile_id, entry_type, amount, balance_after) VALUES (?, ?, ?, 'winner_payout', ?, 0)").run(randomUUID(), scope, P[row.id]!, row.amount)
      d.close()
      const econ = await economy(db)
      const result = econ.payoutMatchWinners(room)
      const again = econ.payoutMatchWinners(room)
      econ.close()
      assert(!result.ok && result.settled === true && result.held?.recorded === true, JSON.stringify(result))
      assert(!again.ok && again.settled === true, 'registry blocks automatic payout')
      const held = q<{ hold_reason: string; context_json: string }>(db, 'SELECT hold_reason, context_json FROM belot_held_payouts WHERE match_scope = ?', scope)
      assert(held.length === 1 && held[0]!.hold_reason === 'payout-missing' && JSON.parse(held[0]!.context_json).payoutConflict === reason, JSON.stringify(held))
      const rows = ledger(db, scope, 'winner_payout')
      assert(rows.length === preset.length && wallet(db, P[0]!) === 1_000_000 && wallet(db, P[2]!) === 1_000_000, 'no new payment')
    })
  }

  await check('[P8] BEGIN IMMEDIATE under a foreign write lock → refused before any write (ok:false, not settled)', async () => {
    const db = await freshDb('p8', P)
    const econ = await economy(db)
    const room = belotRoom('r-p8', P, { version: 40, winner: 'A', status: 'finished' })
    const lock = new DatabaseSync(db); lock.exec('BEGIN IMMEDIATE')
    const result = econ.payoutMatchWinners(room)
    lock.exec('ROLLBACK'); lock.close()
    econ.close()
    assert(!result.ok && result.settled !== true && ledger(db, getRoomStakeLedgerScope(room), 'winner_payout').length === 0, JSON.stringify(result))
  })

  const roomRow = (db: string, roomId: string) => q<{ state_version: number; snapshot_json: string; room_status: string }>(db, 'SELECT state_version, snapshot_json, room_status FROM active_room_snapshots WHERE room_id = ?', roomId)[0]

  await check('[S1] atomic start: all human + bot stakes and the initial snapshot committed together', async () => {
    const db = await freshDb('s1', P)
    const econ = await economy(db)
    const room = belotRoom('r-s1', P, { version: 2 })
    const result = econ.startRoomMatchAtomically(room, STAKE, { collectBots: true })
    econ.close()
    assert(result.status === 'committed', JSON.stringify(result))
    assert(ledger(db, getRoomStakeLedgerScope(room), 'stake_debit').length === 4 && roomRow(db, 'r-s1')?.snapshot_json === JSON.stringify(room), 'debits + snapshot')
  })

  await check('[S2] insufficient balance → rejected; no debit and no snapshot', async () => {
    const db = await freshDb('s2', P, 1_000)
    const econ = await economy(db)
    const room = belotRoom('r-s2', P, { version: 2 })
    const result = econ.startRoomMatchAtomically(room, STAKE, { collectBots: false })
    econ.close()
    assert(result.status === 'rejected' && result.reason === 'insufficient_balance', JSON.stringify(result))
    assert(ledger(db, getRoomStakeLedgerScope(room), 'stake_debit').length === 0 && roomRow(db, 'r-s2') === undefined && wallet(db, P[0]!) === 1_000, 'nothing written')
  })

  await check('[S3] replay while the previous final is still unsettled (marker) → rejected; no debit; marker kept', async () => {
    const db = await freshDb('s3', P)
    const snap = await createActiveRoomSnapshotStore(db)
    const ended = belotRoom('r-s3', P, { version: 40, winner: 'A', status: 'finished' })
    snap.upsertRoom(belotRoom('r-s3', P, { version: 39 }))
    assert(snap.finalizeMatch(ended, JSON.stringify(ended), 39, 111) === 1, 'marker')
    snap.close()
    const econ = await economy(db)
    const replay = belotRoom('r-s3', P, { version: 42 })
    const result = econ.startRoomMatchAtomically(replay, STAKE, { collectBots: true })
    econ.close()
    assert(result.status === 'rejected' && result.reason === 'snapshot_conflict', JSON.stringify(result))
    assert(ledger(db, getRoomStakeLedgerScope(replay), 'stake_debit').length === 0 && roomRow(db, 'r-s3')?.room_status === 'finished', 'marker kept, no debit')
  })

  await check('[S4] foreign write lock → rejected (storage); nothing written', async () => {
    const db = await freshDb('s4', P)
    const econ = await economy(db)
    const room = belotRoom('r-s4', P, { version: 2 })
    const lock = new DatabaseSync(db); lock.exec('BEGIN IMMEDIATE')
    const result = econ.startRoomMatchAtomically(room, STAKE, { collectBots: true })
    lock.exec('ROLLBACK'); lock.close()
    econ.close()
    assert(result.status === 'rejected' && result.reason === 'storage' && roomRow(db, 'r-s4') === undefined && ledger(db, getRoomStakeLedgerScope(room), 'stake_debit').length === 0, JSON.stringify(result))
  })

  await check('[S5] unclear COMMIT (IOERR after COMMIT) → verified written → committed; a repeated start does not debit again', async () => {
    const db = await freshDb('s5', P)
    const econ = await economy(db)
    const room = belotRoom('r-s5', P, { version: 2 })
    addSqliteFault({ id: 'arm', sql: /INSERT INTO active_room_snapshots/, methods: ['run'], remaining: 1, arm: { sql: '^COMMIT', methods: ['exec'], after: true, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 } })
    const result = econ.startRoomMatchAtomically(room, STAKE, { collectBots: true })
    clearSqliteFaults()
    assert(result.status === 'committed', JSON.stringify(result))
    assert(econ.verifyRoomMatchStart(room, JSON.stringify(room)) === 'written', 'verify')
    econ.close()
    assert(ledger(db, getRoomStakeLedgerScope(room), 'stake_debit').length === 4 && wallet(db, P[0]!) === 1_000_000 - STAKE, 'debited once')
  })

  await check('[S6] unclear COMMIT with an unreadable verification → unknown (participants held by the caller); verify absent when nothing stored', async () => {
    const db = await freshDb('s6', P)
    const econ = await economy(db)
    const room = belotRoom('r-s6', P, { version: 2 })
    addSqliteFault({ id: 'arm', sql: /INSERT INTO active_room_snapshots/, methods: ['run'], remaining: 1, arm: [
      { sql: '^COMMIT', methods: ['exec'], after: true, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 },
      { sql: 'SELECT state_version, snapshot_json, room_status', methods: ['get'], errcode: IOERR, errstr: 'disk I/O error', remaining: 1 },
    ] })
    const result = econ.startRoomMatchAtomically(room, STAKE, { collectBots: true })
    clearSqliteFaults()
    assert(result.status === 'unknown', JSON.stringify(result))
    assert(econ.verifyRoomMatchStart(room, JSON.stringify(room)) === 'written', 'later verification decides')
    const other = belotRoom('r-s6b', P, { version: 2 })
    assert(econ.verifyRoomMatchStart(other, JSON.stringify(other)) === 'absent', 'absent when nothing stored')
    econ.close()
  })

  const progressStub = { getPublicProfile: () => null } as unknown as PlayerProgressStore
  const penaltyRows = (db: string, roomId: string) => q<{ charged_amount: number }>(db, 'SELECT charged_amount FROM table_exit_penalties WHERE room_id = ?', roomId)

  await check('[L1] leave with penalty: penalty and the leave snapshot committed together, exactly once', async () => {
    const db = await freshDb('l1', P)
    const snap = await createActiveRoomSnapshotStore(db)
    snap.upsertRoom(belotRoom('r-l1', P, { version: 10 }))
    snap.close()
    const pen = await createTableExitPenaltyStore(db, progressStub)
    const leave = belotRoom('r-l1', P, { version: 11 })
    const json = JSON.stringify(leave)
    assert(pen.applyPenaltyWithRoomSnapshot(P[1]!, 'r-l1', STAKE, leave, json) === 'committed', 'committed')
    assert(pen.verifyPenaltyWithRoomSnapshot(P[1]!, 'r-l1', leave, json) === 'written', 'verify')
    pen.close()
    assert(penaltyRows(db, 'r-l1').length === 1 && wallet(db, P[1]!) === 1_000_000 - STAKE && roomRow(db, 'r-l1')?.snapshot_json === json, 'penalty + snapshot')
  })

  await check('[L2] leave snapshot rejected by the monotonic guard (stale) → nothing written (no penalty)', async () => {
    const db = await freshDb('l2', P)
    const snap = await createActiveRoomSnapshotStore(db)
    snap.upsertRoom(belotRoom('r-l2', P, { version: 20 }))
    snap.close()
    const pen = await createTableExitPenaltyStore(db, progressStub)
    const stale = belotRoom('r-l2', P, { version: 15 })
    const result = pen.applyPenaltyWithRoomSnapshot(P[1]!, 'r-l2', STAKE, stale, JSON.stringify(stale))
    pen.close()
    assert(result === 'snapshot_rejected' && penaltyRows(db, 'r-l2').length === 0 && wallet(db, P[1]!) === 1_000_000, result)
  })

  await check('[L3] unclear COMMIT → verification shows written (penalty once)', async () => {
    const db = await freshDb('l3', P)
    const pen = await createTableExitPenaltyStore(db, progressStub)
    const leave = belotRoom('r-l3', P, { version: 11 })
    const json = JSON.stringify(leave)
    addSqliteFault({ id: 'arm', sql: /INSERT INTO table_exit_penalties/, methods: ['run'], remaining: 1, arm: { sql: '^COMMIT', methods: ['exec'], after: true, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 } })
    const result = pen.applyPenaltyWithRoomSnapshot(P[1]!, 'r-l3', STAKE, leave, json)
    clearSqliteFaults()
    assert(result === 'commit_unknown' && pen.verifyPenaltyWithRoomSnapshot(P[1]!, 'r-l3', leave, json) === 'written', result)
    pen.close()
    assert(penaltyRows(db, 'r-l3').length === 1 && wallet(db, P[1]!) === 1_000_000 - STAKE, 'penalty once')
  })

  await check('[L4] error before COMMIT → thrown after ROLLBACK; no penalty, no snapshot; verification = absent', async () => {
    const db = await freshDb('l4', P)
    const pen = await createTableExitPenaltyStore(db, progressStub)
    const leave = belotRoom('r-l4', P, { version: 11 })
    const json = JSON.stringify(leave)
    addSqliteFault({ id: 'snap', sql: /INSERT INTO active_room_snapshots/, methods: ['run'], errcode: IOERR, errstr: 'disk I/O error', remaining: 1 })
    const thrown = capture(() => pen.applyPenaltyWithRoomSnapshot(P[1]!, 'r-l4', STAKE, leave, json))
    clearSqliteFaults()
    assert(thrown instanceof Error && pen.verifyPenaltyWithRoomSnapshot(P[1]!, 'r-l4', leave, json) === 'absent', String(thrown))
    pen.close()
    assert(penaltyRows(db, 'r-l4').length === 0 && wallet(db, P[1]!) === 1_000_000 && roomRow(db, 'r-l4') === undefined, 'nothing written')
  })

  await check('[M1] final marker: conditional (state_version + match); not overwritten by UPSERT; not deleted by markRoomRemoved', async () => {
    const db = await freshDb('m1', P)
    const snap = await createActiveRoomSnapshotStore(db)
    snap.upsertRoom(belotRoom('r-m1', P, { version: 39 }))
    const ended = belotRoom('r-m1', P, { version: 40, winner: 'A', status: 'finished' })
    const json = JSON.stringify(ended)
    assert(snap.finalizeMatch(ended, json, 38, 111) === 0 && snap.finalizeMatch(ended, json, 39, 999) === 0, 'mismatch must not finalize')
    assert(snap.finalizeMatch(ended, json, 39, 111) === 1 && snap.finalizeMatch(ended, json, 39, 111) === 0, 'final once')
    let rejected = false
    try { snap.upsertRoom(belotRoom('r-m1', P, { version: 42 })) } catch { rejected = true }
    snap.markRoomRemoved('r-m1')
    snap.upsertRoom({ ...ended, replayVotes: ['bottom'] } as ServerRoom) // finished → markRoomRemoved (no-op за маркера)
    const row = roomRow(db, 'r-m1')
    snap.close()
    assert(rejected && row?.room_status === 'finished' && row.snapshot_json === json, JSON.stringify(row))
  })

  await check('[M2] pending finals listed with a keyset cursor (no starvation); removeSettledFinal removes only the exact settled final', async () => {
    const db = await freshDb('m2', P)
    const snap = await createActiveRoomSnapshotStore(db)
    for (const id of ['a', 'b', 'c']) {
      snap.upsertRoom(belotRoom(`r-m2${id}`, P, { version: 9 }))
      const ended = belotRoom(`r-m2${id}`, P, { version: 10, winner: 'A', status: 'finished' })
      assert(snap.finalizeMatch(ended, JSON.stringify(ended), 9, 111) === 1, 'marker')
    }
    const first = snap.listPendingFinals(2, null)
    const second = snap.listPendingFinals(2, { updatedAt: first[1]!.updatedAt, roomId: first[1]!.roomId })
    assert(first.length === 2 && second.length === 1 && new Set([...first, ...second].map((f) => f.roomId)).size === 3, 'cursor')
    assert(first[0]!.stateVersion === 10, 'state version of the final')
    assert(snap.removeSettledFinal('r-m2a', 9) === 0 && snap.removeSettledFinal('r-m2a', 10) === 1, 'exact version only')
    assert(snap.loadActiveRooms().length === 0, 'markers are never restored as active rooms')
    snap.close()
  })

  await check('[M3] boot diagnostic does NOT register a pending final as payout-missing (completed automatically instead)', async () => {
    const db = await freshDb('m3', P)
    const snap = await createActiveRoomSnapshotStore(db)
    snap.upsertRoom(belotRoom('r-m3', P, { version: 39 }))
    const ended = belotRoom('r-m3', P, { version: 40, winner: 'A', status: 'finished' })
    assert(snap.finalizeMatch(ended, JSON.stringify(ended), 39, 111) === 1, 'marker')
    snap.close()
    const d = new DatabaseSync(db)
    for (const [i, id] of P.entries()) d.prepare("INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial) VALUES (?, ?, ?, ?, ?, ?, '2026-12-09T00:00:00Z', 0)").run('r-m3:v40', id, 'r-m3', i % 2 === 0 ? 'A' : 'B', i % 2 === 0 ? 1 : 0, STAKE)
    d.close()
    const econ = await economy(db)
    const report = econ.registerMissingPayoutsFromCompletionLedger()
    econ.close()
    assert(report.found === 0 && q(db, 'SELECT 1 FROM belot_held_payouts').length === 0, JSON.stringify(report))
  })

  await check('[Q1] unclear COMMIT on the queue stake → verified debited → ok; a repeated join does not debit again', async () => {
    const db = await freshDb('q1', P)
    const econ = await economy(db)
    addSqliteFault({ id: 'arm', sql: /INSERT INTO match_economy_ledger/, methods: ['run'], args: /stake_debit/, remaining: 1, arm: { sql: '^COMMIT', methods: ['exec'], after: true, errcode: IOERR, errstr: 'disk I/O error', remaining: 1 } })
    const result = econ.collectQueueStake('entry-1', P[0]!, STAKE)
    clearSqliteFaults()
    const again = econ.collectQueueStake('entry-1', P[0]!, STAKE)
    econ.close()
    assert(result.ok && again.ok && ledger(db, 'queue:entry-1', 'stake_debit').length === 1 && wallet(db, P[0]!) === 1_000_000 - STAKE, JSON.stringify(result))
  })
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

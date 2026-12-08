/**
 * checkTournamentNetPaidEntryDebits.ts
 *
 * Етап 8Б — netPaidEntryDebitsStatement (tournamentAdmin.ts) е пренаписан с
 * ROW_NUMBER() върху debit редовете само на турнира. Проверява, че новата
 * заявка (точният SQL от продуктовия store) дава ИДЕНТИЧЕН резултат с
 * досегашната корелирана подзаявка (копирана тук дословно) и че пълните
 * integrity отчети не се променят.
 *
 *  [1]  празен и несъществуващ турнир; нормален платен турнир
 *  [2]  NULL profile_id (изтрит профил) при участие и в журнала
 *  [3]  липсващи участници / липсващи debit-и / debit само в друг турнир
 *  [4]  дублирани debit-и (вкл. голям брой) с различни created_at
 *  [5]  еднакви created_at → приоритет по ledger_id DESC (различни суми)
 *  [6]  многократно възстановяване и повторно записване
 *  [7]  оттеглили се / възстановени участия (изключени статуси)
 *  [8]  същият профил с debit-и в много други турнири (по-нови, други суми)
 *  [9]  гранични суми (1 и много големи), регистър на profile_id, други типове записи
 *  [10] NULL ledger_id (допустим по схемата) като последен и като по-стар debit
 *  [11] случаен набор от турнири с аномалии — всички турнири, стара = нова
 *  [12] пълните integrity отчети и health обобщението — стара = нова заявка
 *  [13] BEGIN IMMEDIATE: незавършени промени се виждат еднакво; rollback; друга връзка
 *  [14] cancelOpenTournament (анализ в BEGIN IMMEDIATE) — еднакъв резултат и журнал
 *  [15] EXPLAIN QUERY PLAN: само debit-ите на турнира, без историята на профила
 */

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { createTournamentAdminStore, type TournamentAdminStore } from '../src/tournament/tournamentAdmin.js'

let passed = 0
let failed = 0

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ok ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

// Досегашната заявка (до Етап 8Б) — дословно, като еталон.
const LEGACY_NET_PAID_SQL = `
    SELECT COUNT(tel.ledger_id) AS count, COALESCE(SUM(tel.amount), 0) AS sum
    FROM tournament_entries te
    LEFT JOIN tournament_economy_ledger tel
      ON tel.ledger_id = (
        SELECT latest_tel.ledger_id
        FROM tournament_economy_ledger latest_tel
        WHERE latest_tel.tournament_id = te.tournament_id
          AND latest_tel.profile_id = te.profile_id
          AND latest_tel.entry_type = 'entry_fee_debit'
        ORDER BY latest_tel.created_at DESC, latest_tel.ledger_id DESC
        LIMIT 1
      )
    WHERE te.tournament_id = ?
      AND te.status IN ('confirmed', 'finalist', 'champion', 'eliminated');
  `

const serverRootPath = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDirectoryPath = join(serverRootPath, 'database', 'migrations')

async function applyMigrations(database: DatabaseSync): Promise<void> {
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  const entries = await readdir(migrationsDirectoryPath, { withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.sql')
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))
  for (const file of files) database.exec(await readFile(join(migrationsDirectoryPath, file), 'utf8'))
}

// ── Достъп до точния продуктов SQL и до store със старата заявка ────────────
type PrepareFn = (this: DatabaseSync, sql: string) => unknown
const prototype = DatabaseSync.prototype as unknown as { prepare: PrepareFn }
const originalPrepare = prototype.prepare
let capturedProductSql: string | null = null
let substituteLegacy = false
prototype.prepare = function (this: DatabaseSync, sql: string) {
  if (sql.includes('latest_debit') && sql.includes('entry_fee_debit')) {
    capturedProductSql ??= sql
    if (substituteLegacy) return originalPrepare.call(this, LEGACY_NET_PAID_SQL)
  }
  return originalPrepare.call(this, sql)
}

async function openStores(path: string): Promise<{ product: TournamentAdminStore; legacy: TournamentAdminStore }> {
  const deps = { databaseFilePath: path, getPublicProfile: () => null }
  const product = await createTournamentAdminStore(deps)
  substituteLegacy = true
  try {
    return { product, legacy: await createTournamentAdminStore(deps) }
  } finally {
    substituteLegacy = false
  }
}

// ── Помощни функции за данни ────────────────────────────────────────────────
let seq = 0
const nextId = (prefix: string) => `${prefix}-${String(++seq).padStart(6, '0')}`
const PAID = ['confirmed', 'finalist', 'champion', 'eliminated'] as const

function profile(db: DatabaseSync, id: string): string {
  db.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, id, id)
  return id
}

function tournament(db: DatabaseSync, status = 'finished', entryFee = 100): string {
  const id = nextId('t')
  const creator = profile(db, `creator-${id}`)
  db.prepare(`
    INSERT INTO tournaments (tournament_id, kind, name, creator_profile_id, visibility, entry_fee, player_capacity, start_mode, status, settlement_state, fill_expires_at, created_at)
    VALUES (?, 'community', ?, ?, 'public', ?, 8, 'fill', ?, 'pending', ?, '2026-12-01 10:00:00')
  `).run(id, `Турнир ${id}`, creator, entryFee, status, status === 'open' ? '2026-12-01 11:00:00' : null)
  return id
}

function entry(db: DatabaseSync, tournamentId: string, profileId: string | null, status: string = 'confirmed', snapshot: string | null = null): void {
  if (profileId !== null) profile(db, profileId)
  db.prepare("INSERT INTO tournament_entries (entry_id, tournament_id, profile_id, deleted_profile_id_snapshot, joined_as, status) VALUES (?, ?, ?, ?, 'solo', ?)")
    .run(nextId('e'), tournamentId, profileId, profileId === null ? (snapshot ?? nextId('deleted')) : snapshot, status)
}

function ledger(db: DatabaseSync, tournamentId: string, profileId: string | null, type: string, amount: number, createdAt: string, ledgerId: string | null = nextId('L')): void {
  if (profileId !== null) profile(db, profileId)
  const snapshot = profileId === null && type !== 'system_fee' ? nextId('deleted') : null
  db.prepare('INSERT INTO tournament_economy_ledger (ledger_id, idempotency_key, tournament_id, profile_id, deleted_profile_id_snapshot, entry_type, amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ledgerId, nextId('idem'), tournamentId, profileId, snapshot, type, amount, createdAt)
}

const at = (minute: number) => `2026-12-01 10:${String(minute).padStart(2, '0')}:00`

// Сравнява старата и новата заявка за всеки турнир (+ несъществуващ).
function compareAll(db: DatabaseSync, context: string): number {
  assert(capturedProductSql !== null, 'продуктовият SQL не е прихванат')
  const legacy = originalPrepare.call(db, LEGACY_NET_PAID_SQL) as { get: (...args: unknown[]) => unknown }
  const product = originalPrepare.call(db, capturedProductSql) as { get: (...args: unknown[]) => unknown }
  const ids = (db.prepare('SELECT tournament_id FROM tournaments ORDER BY tournament_id').all() as { tournament_id: string }[]).map((row) => row.tournament_id)
  for (const id of [...ids, 'missing-tournament', '']) {
    const expected = { ...(legacy.get(id) as object) }
    const actual = { ...(product.get(id) as object) }
    assert(isDeepStrictEqual(actual, expected), `${context}: турнир ${id}: нова=${JSON.stringify(actual)} ≠ стара=${JSON.stringify(expected)}`)
  }
  return ids.length
}

function netPaid(db: DatabaseSync, sql: string, tournamentId: string): { count: number; sum: number } {
  return { ...((originalPrepare.call(db, sql) as { get: (id: string) => { count: number; sum: number } }).get(tournamentId)) }
}

// ── Подготовка ──────────────────────────────────────────────────────────────
const dir = await mkdtemp(join(tmpdir(), 'tournament-net-paid-'))
const dbPath = join(dir, 'net-paid.sqlite')
const db = new DatabaseSync(dbPath)
await applyMigrations(db)
const stores = await openStores(dbPath)

try {
  await check('[0] прихванат е продуктовият SQL (ROW_NUMBER, само debit-ите на турнира)', () => {
    assert(capturedProductSql !== null, 'няма прихванат SQL')
    assert(/ROW_NUMBER\(\)\s+OVER\s*\(\s*PARTITION BY profile_id\s+ORDER BY created_at DESC, ledger_id DESC\s*\)/.test(capturedProductSql), 'липсва очакваният ROW_NUMBER')
    assert(/WHERE tournament_id = \?1\s+AND entry_type = 'entry_fee_debit'/.test(capturedProductSql), 'не е ограничен до турнира/debit')
    assert(!/LIMIT/i.test(capturedProductSql), 'има LIMIT върху финансовите записи')
  })

  await check('[1] празен, несъществуващ и нормален платен турнир', () => {
    const empty = tournament(db)
    const normal = tournament(db)
    for (let i = 0; i < 8; i += 1) {
      entry(db, normal, `n${i}`, PAID[i % 4])
      ledger(db, normal, `n${i}`, 'entry_fee_debit', 100, at(i))
    }
    compareAll(db, 'нормален')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, empty), { count: 0, sum: 0 }), 'празен ≠ 0/0')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, normal), { count: 8, sum: 800 }), 'нормален ≠ 8/800')
  })

  await check('[2] NULL profile_id при участие и в журнала', () => {
    const t = tournament(db)
    entry(db, t, null, 'confirmed', 'snap-a')
    entry(db, t, null, 'eliminated', 'snap-b')
    entry(db, t, 'z1')
    ledger(db, t, null, 'entry_fee_debit', 100, at(1)) // NULL профил в журнала (изтрит)
    ledger(db, t, 'z1', 'entry_fee_debit', 100, at(2))
    compareAll(db, 'NULL профили')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 100 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[3] липсващ debit; debit само в друг турнир; турнир без участници, но с журнал', () => {
    const t = tournament(db)
    const other = tournament(db)
    entry(db, t, 'm1')
    entry(db, t, 'm2')
    ledger(db, t, 'm1', 'entry_fee_debit', 100, at(1))
    ledger(db, other, 'm2', 'entry_fee_debit', 100, at(2)) // само в друг турнир
    const ledgerOnly = tournament(db)
    ledger(db, ledgerOnly, 'm3', 'entry_fee_debit', 100, at(3))
    compareAll(db, 'липсващи')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 100 }), 'липсващ debit')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, ledgerOnly), { count: 0, sum: 0 }), 'журнал без участници')
  })

  await check('[4] дублирани debit-и, вкл. 200 за един профил, различни created_at и суми', () => {
    const t = tournament(db)
    entry(db, t, 'd1')
    entry(db, t, 'd2')
    for (let i = 0; i < 200; i += 1) ledger(db, t, 'd1', 'entry_fee_debit', 1 + i, `2026-12-01 ${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`)
    ledger(db, t, 'd2', 'entry_fee_debit', 50, at(1))
    ledger(db, t, 'd2', 'entry_fee_debit', 70, at(2))
    compareAll(db, 'дублирани')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 2, sum: 200 + 70 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[5] еднакви created_at → приоритет по ledger_id DESC', () => {
    const t = tournament(db)
    entry(db, t, 'tie')
    ledger(db, t, 'tie', 'entry_fee_debit', 111, at(5), 'L-tie-a')
    ledger(db, t, 'tie', 'entry_fee_debit', 333, at(5), 'L-tie-c')
    ledger(db, t, 'tie', 'entry_fee_debit', 222, at(5), 'L-tie-b')
    ledger(db, t, 'tie', 'entry_fee_debit', 999, at(4), 'L-tie-z') // по-стар, въпреки по-големия ledger_id
    compareAll(db, 'еднакви created_at')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 333 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[6] многократно възстановяване и повторно записване', () => {
    const t = tournament(db)
    entry(db, t, 'r1')
    entry(db, t, 'r2', 'refunded') // възстановен и не се е върнал → изключен
    const cycle = [['entry_fee_debit', 100], ['entry_fee_refund', 100], ['entry_fee_debit', 120], ['entry_fee_refund', 120], ['entry_fee_debit', 150]] as const
    cycle.forEach(([type, amount], i) => ledger(db, t, 'r1', type, amount, at(10 + i)))
    ledger(db, t, 'r2', 'entry_fee_debit', 100, at(1))
    ledger(db, t, 'r2', 'entry_fee_refund', 100, at(2))
    compareAll(db, 'възстановяване')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 150 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[7] оттеглили се и възстановени участия са изключени', () => {
    const t = tournament(db)
    entry(db, t, 'w1', 'withdrawn')
    entry(db, t, 'w2', 'refunded')
    entry(db, t, 'w3', 'champion')
    for (const p of ['w1', 'w2', 'w3']) ledger(db, t, p, 'entry_fee_debit', 100, at(1))
    compareAll(db, 'оттеглили се')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 100 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[8] същият профил с по-нови debit-и в 60 други турнира не се отразява', () => {
    const t = tournament(db)
    entry(db, t, 'busy')
    ledger(db, t, 'busy', 'entry_fee_debit', 100, at(1))
    for (let i = 0; i < 60; i += 1) {
      const other = tournament(db)
      entry(db, other, 'busy')
      ledger(db, other, 'busy', 'entry_fee_debit', 5000 + i, `2026-12-0${2 + (i % 7)} 12:00:00`)
    }
    compareAll(db, 'други турнири')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 1, sum: 100 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[9] гранични суми, регистър на profile_id, други типове записи', () => {
    const t = tournament(db)
    entry(db, t, 'Case')
    entry(db, t, 'case')
    entry(db, t, 'big')
    ledger(db, t, 'Case', 'entry_fee_debit', 1, at(1))
    ledger(db, t, 'case', 'entry_fee_debit', 2, at(1))
    ledger(db, t, 'big', 'entry_fee_debit', 4_000_000_000_000, at(1))
    ledger(db, t, 'big', 'prize_payout', 7, at(9)) // по-нов, но друг тип
    ledger(db, t, 'big', 'entry_fee_refund', 9, at(9))
    ledger(db, t, null, 'system_fee', 20, at(9))
    compareAll(db, 'гранични')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), { count: 3, sum: 4_000_000_000_003 }), JSON.stringify(netPaid(db, capturedProductSql!, t)))
  })

  await check('[10] NULL ledger_id (допустим по схемата) като последен и като по-стар debit', () => {
    const latestNull = tournament(db)
    entry(db, latestNull, 'nl1')
    ledger(db, latestNull, 'nl1', 'entry_fee_debit', 100, at(1))
    ledger(db, latestNull, 'nl1', 'entry_fee_debit', 300, at(2), null) // последният е без ledger_id
    const olderNull = tournament(db)
    entry(db, olderNull, 'nl2')
    ledger(db, olderNull, 'nl2', 'entry_fee_debit', 300, at(1), null)
    ledger(db, olderNull, 'nl2', 'entry_fee_debit', 100, at(2))
    const tieNull = tournament(db)
    entry(db, tieNull, 'nl3')
    ledger(db, tieNull, 'nl3', 'entry_fee_debit', 300, at(1), null)
    ledger(db, tieNull, 'nl3', 'entry_fee_debit', 100, at(1)) // ledger_id DESC: NULL е най-малкият
    compareAll(db, 'NULL ledger_id')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, latestNull), { count: 0, sum: 0 }), `последен NULL: ${JSON.stringify(netPaid(db, capturedProductSql!, latestNull))}`)
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, olderNull), { count: 1, sum: 100 }), 'по-стар NULL')
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, tieNull), { count: 1, sum: 100 }), 'NULL при равенство')
  })

  await check('[11] случаен набор: 300 турнира с аномалии — стара = нова за всеки', () => {
    let seed = 8
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
    const pool = Array.from({ length: 40 }, (_, i) => `rp${i}`)
    for (let k = 0; k < 300; k += 1) {
      const t = tournament(db, rand() < 0.8 ? 'finished' : 'final_in_progress', 100 * (1 + Math.floor(rand() * 5)))
      const players = [...pool].sort(() => rand() - 0.5).slice(0, 4 + Math.floor(rand() * 12))
      players.forEach((p, i) => {
        const nullProfile = rand() < 0.05
        entry(db, t, nullProfile ? null : p, rand() < 0.1 ? 'withdrawn' : PAID[i % 4])
        const debits = rand() < 0.08 ? 0 : 1 + (rand() < 0.15 ? Math.floor(rand() * 4) : 0)
        for (let d = 0; d < debits; d += 1) {
          const minute = Math.floor(rand() * 3) // чести равенства на created_at
          ledger(db, t, nullProfile ? null : p, 'entry_fee_debit', 100 + Math.floor(rand() * 50), at(minute), rand() < 0.03 ? null : nextId('L'))
          if (rand() < 0.2) ledger(db, t, nullProfile ? null : p, 'entry_fee_refund', 100, at(minute + 1))
        }
      })
    }
    const compared = compareAll(db, 'случаен набор')
    assert(compared > 300, `сравнени ${compared}`)
  })

  await check('[12] пълните integrity отчети и health обобщението — нова = стара заявка', () => {
    const ids = (db.prepare('SELECT tournament_id FROM tournaments ORDER BY tournament_id').all() as { tournament_id: string }[]).map((row) => row.tournament_id)
    let withIssues = 0
    for (const id of [...ids, 'missing-tournament']) {
      const productReport = stores.product.analyzeTournamentIntegrity(id)
      const legacyReport = stores.legacy.analyzeTournamentIntegrity(id)
      assert(isDeepStrictEqual(productReport, legacyReport), `отчет ${id}: ${JSON.stringify(productReport)} ≠ ${JSON.stringify(legacyReport)}`)
      if (productReport.issues.some((issue) => issue.code === 'invalid_entry_debit_count' || issue.code === 'invalid_entry_debit_sum')) withIssues += 1
    }
    assert(withIssues > 0, 'наборът няма нито едно debit нарушение — проверката е безсмислена')
    assert(isDeepStrictEqual(stores.product.getHealthSnapshot(), stores.legacy.getHealthSnapshot()), 'health обобщението се различава')
  })

  await check('[13] BEGIN IMMEDIATE: незавършени промени, rollback и друга връзка', () => {
    const t = tournament(db)
    entry(db, t, 'tx1')
    entry(db, t, 'tx2')
    ledger(db, t, 'tx1', 'entry_fee_debit', 100, at(1))
    const before = netPaid(db, LEGACY_NET_PAID_SQL, t)
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('BEGIN IMMEDIATE;')
      ledger(db, t, 'tx2', 'entry_fee_debit', 250, at(2))
      ledger(db, t, 'tx1', 'entry_fee_debit', 175, at(3))
      const insideLegacy = netPaid(db, LEGACY_NET_PAID_SQL, t)
      const insideProduct = netPaid(db, capturedProductSql!, t)
      assert(isDeepStrictEqual(insideProduct, insideLegacy), `в транзакцията: ${JSON.stringify(insideProduct)} ≠ ${JSON.stringify(insideLegacy)}`)
      assert(isDeepStrictEqual(insideProduct, { count: 2, sum: 425 }), `незавършените промени не се виждат: ${JSON.stringify(insideProduct)}`)
      // Друга връзка не вижда незавършеното — и с двете заявки.
      assert(isDeepStrictEqual(netPaid(reader, capturedProductSql!, t), before) && isDeepStrictEqual(netPaid(reader, LEGACY_NET_PAID_SQL, t), before), 'друга връзка вижда незавършени промени')
      db.exec('ROLLBACK;')
    } catch (error) {
      try { db.exec('ROLLBACK;') } catch { /* вече */ }
      throw error
    } finally {
      reader.close()
    }
    assert(isDeepStrictEqual(netPaid(db, capturedProductSql!, t), before) && isDeepStrictEqual(netPaid(db, LEGACY_NET_PAID_SQL, t), before), 'след rollback резултатът не е върнат')
  })

  await check('[14] cancelOpenTournament (анализ в BEGIN IMMEDIATE) — еднакъв резултат и журнал', async () => {
    // Две независими бази с еднакви данни: продуктов store срещу store със старата заявка.
    const run = async (useLegacy: boolean) => {
      const path = join(dir, `cancel-${useLegacy ? 'legacy' : 'product'}.sqlite`)
      const cdb = new DatabaseSync(path)
      await applyMigrations(cdb)
      const healthy = tournament(cdb, 'open', 300)
      const broken = tournament(cdb, 'open', 300)
      for (const [tid, prefix] of [[healthy, 'h'], [broken, 'b']] as const) {
        for (let i = 0; i < 4; i += 1) {
          entry(cdb, tid, `${prefix}${i}`)
          if (!(tid === broken && i === 0)) ledger(cdb, tid, `${prefix}${i}`, 'entry_fee_debit', 300, at(i))
        }
        ledger(cdb, tid, `${prefix}1`, 'entry_fee_debit', 300, at(1)) // дубликат с еднакво време
      }
      const deps = { databaseFilePath: path, getPublicProfile: () => null }
      substituteLegacy = useLegacy
      const store = await createTournamentAdminStore(deps)
      substituteLegacy = false
      try {
        const results = [store.cancelOpenTournament(healthy, null), store.cancelOpenTournament(broken, null)]
        const journal = cdb.prepare("SELECT tournament_id, profile_id, entry_type, amount FROM tournament_economy_ledger WHERE tournament_id IN (?, ?) ORDER BY tournament_id, profile_id, entry_type, amount")
          .all(healthy, broken).map((row) => ({ ...row, tournament_id: (row as { tournament_id: string }).tournament_id === healthy ? 'healthy' : 'broken' }))
        const statuses = cdb.prepare('SELECT status FROM tournaments WHERE tournament_id IN (?, ?) ORDER BY tournament_id').all(healthy, broken).map((row) => ({ ...row }))
        return { results, journal, statuses }
      } finally {
        store.close()
        cdb.close()
      }
    }
    const product = await run(false)
    const legacy = await run(true)
    assert(isDeepStrictEqual(product, legacy), `продукт=${JSON.stringify(product)} ≠ стара=${JSON.stringify(legacy)}`)
  })

  await check('[15] EXPLAIN QUERY PLAN: само debit-ите на турнира, без историята на профила', () => {
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail)
    const product = plan(capturedProductSql!)
    const legacy = plan(LEGACY_NET_PAID_SQL)
    assert(
      product.some((detail) => /SEARCH tournament_economy_ledger USING INDEX idx_tournament_economy_ledger_tournament_entry_type \(tournament_id=\? AND entry_type=\?\)/.test(detail)),
      `журналът не е ограничен до турнира: ${JSON.stringify(product)}`,
    )
    assert(!product.some((detail) => /idx_tournament_economy_ledger_profile|SCAN tournament_economy_ledger\b/.test(detail)), `обхожда историята на профила: ${JSON.stringify(product)}`)
    assert(legacy.some((detail) => /idx_tournament_economy_ledger_profile/.test(detail)), `еталонът вече не ползва индекса по профил: ${JSON.stringify(legacy)}`)
    console.log(`     план: ${product.join(' | ')}`)
  })
} finally {
  stores.product.close()
  stores.legacy.close()
  db.close()
  prototype.prepare = originalPrepare
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

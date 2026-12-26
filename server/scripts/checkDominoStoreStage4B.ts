/**
 * checkDominoStoreStage4B — Етап 4Б на Домино: SQLite store върху ИЗОЛИРАНА тестова база (без production миграции).
 *
 *   [1]  Схема и връзка: PRAGMA (WAL, FULL, външни ключове, busy_timeout 0), задължителни обекти, `schema-missing`, конфигурация
 *   [2]  Създаване на мач: атомарно (snapshot, участници, маса, ефекти); откази; грешка при всеки оператор → нищо не е записано; защити на ниво база
 *   [3]  Преходи и ревизии: compare-and-set, ревизия +1, затворени мачове, участници, пълен мач със запис след всеки преход
 *   [4]  Контролна сума: SHA-256 на точния текст; подправяне на текст/сума; 100 % откриване при единични промени; по-нова версия; състояние на реда
 *   [5]  BUSY: без блокиране; ограничено изчакване с възстановяване на busy_timeout; повторение; график на повторенията
 *   [6]  IOERR и други грешки на базата: класификация, ROLLBACK, fail-stop при незатворена транзакция, дефект на кода не се маскира
 *   [7]  Неясен COMMIT: автоматична проверка (ревизия + сума), без повторно прилагане, замръзване и разрешаване, create / cancel / markStopped
 *   [8]  Участници: индексирано търсене по профил, UNIQUE гаранция, статуси и ангажимент, `unavailable` ≠ „няма участие“
 *   [9]  Outbox: краен ефект атомарно с прехода, анулиране, идемпотентност, тригери на ниво база, независимо потвърждение
 *   [10] Краен резултат и анулиране при повреден snapshot: резултатът е четим; анулиране само на незавършен мач; политика за невъзстановим мач
 *   [11] result_seen_at: откриване по профил, затваряне, независимост от outbox, преживява повторно отваряне
 *   [12] Възстановяване по мач: повреда на един мач не пречи на останалите; ревизия +1; без повторна компенсация; часовник назад
 *   [13] stoppedAt: без промяна на ревизията и savedAt; контролната сума се обновява атомарно; идемпотентност; пакет
 *   [14] Данни на масата: трайно извън snapshot-а, четими при повреден snapshot, непроменими
 *   [15] Ефекти в същата транзакция (модел на финансите): атомарна удръжка при старт, изплащане при край и връщане при анулиране — точно веднъж
 *   [16] Симулации: 200 мача със запис след всеки преход и рестарти с престой срещу непрекъснат мач
 *   [17] Повторно влизане, затворен store, два писача (две връзки) върху един файл
 *   [18] Измервания (локално, НЕ доказателство за VPS)
 *   [19] Изолация и документация
 *
 * Пускане: npm run check:domino-store-stage4b (от папка server). Всяка проверка ползва собствена временна база; изтрива се само нейната директория.
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { SqliteTransactionStillOpenError } from '../src/db/sqliteTransactionGuard.js'
import type { DominoMatchState } from '../src/games/domino/engine/index.js'
import {
  parseDominoMatchSnapshot,
  restoreDominoSnapshotTime,
  serializeDominoMatchSnapshot,
  shiftDominoMatchTime,
} from '../src/games/domino/persistence/index.js'
import {
  DOMINO_STORE_MAX_WAIT_MS,
  DOMINO_STORE_REQUIRED_OBJECTS,
  DOMINO_STORE_RETRY_DELAYS_MS,
  DOMINO_STORE_SCHEMA_SQL,
  DominoStoreError,
  computeDominoSnapshotSha256,
  dominoStoreRetryDelayMs,
  isDominoLoadProvenUnrecoverable,
  prepareDominoRecoveryCandidate,
  type DominoLoadResult,
  type DominoMatchStore,
  type DominoStoreEffect,
  type DominoStoreFailed,
  type DominoStoreWriteResult,
  type DominoTableRecordInput,
} from '../src/games/domino/store/index.js'
import { createDominoMatchStoreForDatabase, type DominoStoreDatabase, type DominoStoreStatement } from '../src/games/domino/store/dominoMatchStore.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { DAY, HOUR, MINUTE, SECOND, Table, calm, decide, drawNumbers, idsFor, makeRng } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

function throwsStore(fn: () => unknown, code: string, message: string): void {
  assertions += 1
  let thrown: unknown
  try { fn() } catch (error) { thrown = error }
  assert.ok(thrown instanceof DominoStoreError && thrown.code === code, `${message}: expected DominoStoreError(${code}), got ${thrown instanceof Error ? `${thrown.name}:${(thrown as DominoStoreError).code ?? thrown.message}` : String(thrown)}`)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// ── Инжектиране на грешки на връзката ──────────────────────────────────────

const sqliteError = (errcode: number, message = 'injected sqlite error'): Error => Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode })
const E_BUSY = 5
const E_LOCKED = 6
const E_IOERR_WRITE = 778
const E_IOERR_FSYNC = 1034
const E_FULL = 13
const E_CORRUPT = 11
const E_GENERIC = 1

type CallKind = 'exec' | 'run' | 'get' | 'all'
type FaultEffect = 'throw-before' | 'run-then-throw' | 'rollback-then-throw'
type Fault = { when: (call: { kind: CallKind; sql: string }) => boolean; effect: FaultEffect; error: unknown; remaining: number; hits: number }

/** Връзка-обвивка: пренасочва към истинската връзка и инжектира грешки по предикат (само за тестове). */
class FaultDb implements DominoStoreDatabase {
  readonly execLog: string[] = []
  readonly faults: Fault[] = []
  constructor(readonly real: DatabaseSync) {}
  inject(when: Fault['when'], error: unknown, options: { effect?: FaultEffect; times?: number } = {}): Fault {
    const fault: Fault = { when, effect: options.effect ?? 'throw-before', error, remaining: options.times ?? 1, hits: 0 }
    this.faults.push(fault)
    return fault
  }
  clear(): void { this.faults.length = 0 }
  private take(kind: CallKind, sql: string): Fault | undefined {
    const fault = this.faults.find((candidate) => candidate.remaining > 0 && candidate.when({ kind, sql }))
    if (fault !== undefined) { fault.remaining -= 1; fault.hits += 1 }
    return fault
  }
  exec(sql: string): void {
    this.execLog.push(sql)
    const fault = this.take('exec', sql)
    if (fault !== undefined) {
      if (fault.effect === 'run-then-throw') { this.real.exec(sql); throw fault.error }
      if (fault.effect === 'rollback-then-throw') { this.real.exec('ROLLBACK;'); throw fault.error }
      throw fault.error
    }
    this.real.exec(sql)
  }
  prepare(sql: string): DominoStoreStatement {
    const statement = this.real.prepare(sql)
    const guard = (kind: CallKind): void => {
      const fault = this.take(kind, sql)
      if (fault !== undefined) throw fault.error
    }
    return {
      run: (...params: unknown[]) => { guard('run'); return statement.run(...(params as never[])) },
      get: (...params: unknown[]) => { guard('get'); return statement.get(...(params as never[])) },
      all: (...params: unknown[]) => { guard('all'); return statement.all(...(params as never[])) },
    }
  }
  get isTransaction(): boolean { return this.real.isTransaction }
  close(): void { if (this.real.isOpen) this.real.close() }
}

/** Пълното четене на ред на snapshot (loadMatch, проверка след неясен COMMIT) — без другите заявки по match_id. */
const SNAPSHOT_SELECT = /^SELECT match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = \?$/
const isSql = (pattern: RegExp, kind?: CallKind): Fault['when'] => (call) => (kind === undefined || call.kind === kind) && pattern.test(call.sql)
/** n-тият запис (`run`) в рамките на теста. */
const nthRun = (n: number): Fault['when'] => { let seen = 0; return (call) => call.kind === 'run' && ++seen === n }

type Ctx = {
  db: DominoTestDb
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  failStops: Error[]
  clock: { value: number }
  reopen(): void
}

function openCtx(options: { applySchema?: boolean; busyTimeoutMs?: number } = {}): Ctx {
  const db = createIsolatedDominoTestDb(options.applySchema === undefined ? {} : { applySchema: options.applySchema })
  const failStops: Error[] = []
  const clock = { value: 5_000_000 }
  const raw = db.connect()
  const ctx = { db, raw, failStops, clock } as Ctx
  const open = (): void => {
    ctx.fault = new FaultDb(db.connect())
    ctx.store = createDominoMatchStoreForDatabase(ctx.fault, {
      now: () => (clock.value += 1),
      failStop: (error) => { failStops.push(error); throw error },
      ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    })
  }
  ctx.reopen = () => { try { ctx.store.close() } catch { /* вече затворен */ } open() }
  open()
  return ctx
}

async function withCtx(fn: (ctx: Ctx) => void | Promise<void>, options: { applySchema?: boolean } = {}): Promise<void> {
  const ctx = openCtx(options)
  try {
    await fn(ctx)
  } finally {
    try { ctx.store.close() } catch { /* затворен */ }
    ctx.db.dispose()
  }
}

// ── Помощници за мачове ────────────────────────────────────────────────────

const tableRecordFor = (state: DominoMatchState, tableId: string, extra: Partial<DominoTableRecordInput> = {}): DominoTableRecordInput => ({
  matchId: state.matchId, tableId, creatorProfileId: state.playerOrder[0]!, entryFee: 500, capacity: state.initialPlayerCount, turnSeconds: state.config.turnSeconds,
  targetScore: state.config.targetScore, startedAt: state.updatedAt, settings: { access: 'open' }, ...extra,
})

function createOf(ctx: Ctx, table: Table, tableId = `tbl-${table.state.matchId}`, effects?: readonly DominoStoreEffect[]): DominoStoreWriteResult {
  return ctx.store.createMatch({ snapshot: { revision: table.revision, savedAt: table.state.updatedAt, state: table.state }, table: tableRecordFor(table.state, tableId), ...(effects === undefined ? {} : { effects }) })
}

const candidateOf = (table: Table): { snapshot: { revision: number; savedAt: number; state: DominoMatchState }; expectedRevision: number } =>
  ({ snapshot: { revision: table.revision, savedAt: table.state.updatedAt, state: table.state }, expectedRevision: table.revision - 1 })

function mustCommit(result: DominoStoreWriteResult, message: string): Extract<DominoStoreWriteResult, { status: 'committed' }> {
  if (result.status !== 'committed') throw new Error(`${message}: ${JSON.stringify(result)}`)
  assertions += 1
  return result
}

function mustFail(result: { status: string }, reason: string, outcome: 'not-written' | 'unknown', message: string): DominoStoreFailed {
  assertions += 1
  assert.ok(result.status === 'failed', `${message}: expected failed, got ${JSON.stringify(result)}`)
  const failed = result as DominoStoreFailed
  assert.equal(failed.reason, reason, `${message}: reason ${JSON.stringify(failed)}`)
  assert.equal(failed.outcome, outcome, `${message}: outcome ${JSON.stringify(failed)}`)
  return failed
}

/** Прилага следващото спокойно действие на масата и го записва; връща резултата на записа. */
function stepAndSave(ctx: Ctx, table: Table): DominoStoreWriteResult {
  table.apply(calm(table.state, table.rng()))
  return ctx.store.saveTransition(candidateOf(table))
}

function playAndSave(ctx: Ctx, table: Table, predicate: (state: DominoMatchState) => boolean = () => false, limit = 6000): void {
  for (let guard = 0; guard < limit; guard += 1) {
    if (predicate(table.state) || table.state.phase === 'finished') return
    mustCommit(stepAndSave(ctx, table), `${table.state.matchId} step ${guard}`)
  }
  throw new Error('limit reached')
}

const count = (raw: DatabaseSync, name: string): number => Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n)
const rowsOf = (raw: DatabaseSync, sql: string, ...params: Array<string | number | null>): Loose[] => raw.prepare(sql).all(...params) as Loose[]
const rowOf = (raw: DatabaseSync, sql: string, ...params: Array<string | number | null>): Loose => raw.prepare(sql).get(...params) as Loose
const snapshotRow = (raw: DatabaseSync, matchId: string): Loose => rowOf(raw, 'SELECT * FROM domino_match_snapshots WHERE match_id = ?', matchId)
const allCounts = (raw: DatabaseSync): number[] => ['domino_match_snapshots', 'domino_match_tables', 'domino_match_players', 'domino_match_results', 'domino_outbox'].map((name) => count(raw, name))

function loaded(result: DominoLoadResult, message: string): Extract<DominoLoadResult, { status: 'loaded' }> {
  if (result.status !== 'loaded') throw new Error(`${message}: ${JSON.stringify(result)}`)
  assertions += 1
  return result
}

/** Тестова икономика в същата база (модел на бъдещите финанси): портфейли и ledger с UNIQUE(match, profile, type). */
function addTestEconomy(raw: DatabaseSync, balances: Record<string, number>): void {
  raw.exec(`CREATE TABLE test_wallet (profile_id TEXT PRIMARY KEY, coins INTEGER NOT NULL CHECK (coins >= 0));
            CREATE TABLE test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));`)
  for (const [profile, coins] of Object.entries(balances)) raw.prepare('INSERT INTO test_wallet (profile_id, coins) VALUES (?, ?)').run(profile, coins)
}
const coinsOf = (raw: DatabaseSync, profile: string): number => Number((rowOf(raw, 'SELECT coins FROM test_wallet WHERE profile_id = ?', profile) as { coins: number }).coins)

const debitEntries: DominoStoreEffect = (tx, context) => {
  for (const profile of context.participants) {
    const changes = tx.run('UPDATE test_wallet SET coins = coins - 500 WHERE profile_id = ? AND coins >= 500', profile).changes
    if (changes !== 1) throw new Error('insufficient balance')
    tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_debit', 500)", context.matchId, profile)
  }
}
const payWinner: DominoStoreEffect = (tx, context) => {
  const winner = context.result!.winnerId
  tx.run('UPDATE test_wallet SET coins = coins + ? WHERE profile_id = ?', 500 * context.participants.length, winner)
  tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'winner_payout', ?)", context.matchId, winner, 500 * context.participants.length)
}
const refundEntries: DominoStoreEffect = (tx, context) => {
  for (const debit of tx.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", context.matchId)) {
    tx.run('UPDATE test_wallet SET coins = coins + ? WHERE profile_id = ?', Number(debit.amount), String(debit.profile_id))
    tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_refund', ?)", context.matchId, String(debit.profile_id), Number(debit.amount))
  }
}

// ── [1] Схема и връзка ──────────────────────────────────────────────────────

await check('[1] схема и връзка: PRAGMA, задължителни обекти, schema-missing, конфигурация', async () => {
  await withCtx((ctx) => {
    const real = (ctx.fault as FaultDb).real
    eq(String((real.prepare('PRAGMA journal_mode').get() as Loose).journal_mode).toLowerCase(), 'wal')
    eq(Number((real.prepare('PRAGMA synchronous').get() as Loose).synchronous), 2, 'synchronous = FULL')
    eq(Number((real.prepare('PRAGMA foreign_keys').get() as Loose).foreign_keys), 1)
    eq(Number((real.prepare('PRAGMA busy_timeout').get() as Loose).timeout), 0, 'busy_timeout = 0 (без блокиране на event loop)')
    const present = new Set(rowsOf(ctx.raw, "SELECT type || ':' || name AS id FROM sqlite_master").map((item) => String(item.id)))
    for (const item of DOMINO_STORE_REQUIRED_OBJECTS) ok(present.has(`${item.type}:${item.name}`), `${item.type} ${item.name} exists`)
    ok(DOMINO_STORE_REQUIRED_OBJECTS.length >= 20, 'required objects listed')
    eq(DOMINO_STORE_MAX_WAIT_MS, 50)
    eq(ctx.store.getStatsForServer().pending, 0)
  })
  // Липсваща схема.
  const bare = openCtxSafe({ applySchema: false })
  eq(bare.error?.code, 'schema-missing', 'empty database → schema-missing')
  bare.db.dispose()
  // Липсващ един обект (тригер) → schema-missing.
  const db = createIsolatedDominoTestDb()
  try {
    const raw = db.connect()
    raw.exec('DROP TRIGGER trg_domino_results_immutable')
    const attempt = tryOpen(db)
    eq(attempt?.code, 'schema-missing', 'a missing trigger → schema-missing')
    raw.exec('DROP INDEX ux_domino_players_active_profile')
    eq(tryOpen(db)?.code, 'schema-missing', 'a missing unique index → schema-missing')
  } finally { db.dispose() }
  // Конфигурация.
  const configured = createIsolatedDominoTestDb()
  try {
    for (const bad of [-1, 51, 1.5, Number.NaN]) {
      const real = configured.connect()
      throwsStore(() => createDominoMatchStoreForDatabase(new FaultDb(real), { busyTimeoutMs: bad }), 'configuration', `busyTimeoutMs ${bad}`)
    }
    const fine = createDominoMatchStoreForDatabase(new FaultDb(configured.connect()), { busyTimeoutMs: 50 })
    fine.close()
    ok(true, 'busyTimeoutMs 50 accepted')
  } finally { configured.dispose() }
  // Схемата не е в миграциите на сървъра и store-ът няма път за прилагането ѝ.
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  ok(DOMINO_STORE_SCHEMA_SQL.includes('CREATE TABLE IF NOT EXISTS domino_match_snapshots'), 'schema text is available for tests')
})

function tryOpen(db: DominoTestDb): DominoStoreError | null {
  try {
    createDominoMatchStoreForDatabase(new FaultDb(db.connect()), {}).close()
    return null
  } catch (error) {
    return error instanceof DominoStoreError ? error : (() => { throw error })()
  }
}

function openCtxSafe(options: { applySchema: boolean }): { db: DominoTestDb; error: DominoStoreError | null } {
  const db = createIsolatedDominoTestDb({ applySchema: options.applySchema })
  return { db, error: tryOpen(db) }
}

// ── [2] Създаване на мач ───────────────────────────────────────────────────

await check('[2] създаване: атомарно; откази; грешка при всеки оператор → нищо не е записано; защити на ниво база', async () => {
  await withCtx((ctx) => {
    const table = new Table(4, 21, { targetScore: 40 })
    const created = mustCommit(createOf(ctx, table, 'tbl-a'), 'create')
    eq([created.revision, created.verifiedAfterUnknown], [1, false])
    const text = serializeDominoMatchSnapshot({ revision: 1, savedAt: table.state.updatedAt, state: table.state })
    eq(created.sha256, sha256(text))
    eq(allCounts(ctx.raw), [1, 1, 4, 0, 0], 'snapshot + table + 4 players')
    const stored = snapshotRow(ctx.raw, table.state.matchId)
    eq([stored.snapshot_json, stored.snapshot_sha256, stored.revision, stored.match_status, stored.format_version], [text, sha256(text), 1, 'in-progress', 1])
    eq(computeDominoSnapshotSha256(text), sha256(text))
    const players = rowsOf(ctx.raw, 'SELECT profile_id, seat, status, commitment FROM domino_match_players WHERE match_id = ? ORDER BY seat', table.state.matchId)
    eq(players.map((item) => [item.profile_id, item.seat, item.status, item.commitment]), table.state.playerOrder.map((id, seat) => [id, seat, 'active', 1]))
    const record = ctx.store.getTableRecord(table.state.matchId)
    eq(record, { status: 'ok', value: { matchId: table.state.matchId, tableId: 'tbl-a', creatorProfileId: 'ann', entryFee: 500, capacity: 4, turnSeconds: 15, targetScore: 40, settings: { access: 'open' }, startedAt: table.state.updatedAt } })

    // Откази (нищо не се записва).
    const before = allCounts(ctx.raw)
    mustFail(createOf(ctx, table, 'tbl-other'), 'match-exists', 'not-written', 'same match id')
    const second = new Table(4, 22, { matchId: 'other-match' })
    mustFail(createOf(ctx, second, 'tbl-a'), 'table-already-started', 'not-written', 'same table id')
    const overlapping = new Table(2, 23, { matchId: 'overlap', playerIds: ['dan', 'eve'] })
    const conflict = mustFail(createOf(ctx, overlapping, 'tbl-b'), 'participant-active-elsewhere', 'not-written', 'a participant is already committed')
    eq(conflict.profileIds, ['dan'])
    eq(conflict.retryable, false)
    eq(allCounts(ctx.raw), before, 'refusals write nothing')

    // Грешки на викащия (дефект на кода) — изключение, нищо не е записано.
    const fresh = new Table(2, 24, { matchId: 'fresh', playerIds: ['gus', 'hal'] })
    const base = (): Loose => ({ snapshot: { revision: 1, savedAt: fresh.state.updatedAt, state: fresh.state }, table: tableRecordFor(fresh.state, 'tbl-f', { creatorProfileId: 'gus' }) })
    throwsStore(() => ctx.store.createMatch({ ...base(), snapshot: { revision: 2, savedAt: fresh.state.updatedAt, state: fresh.state } }), 'invalid-argument', 'revision must be 1')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, matchId: 'x' } }), 'invalid-argument', 'table.matchId must match')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, capacity: 4 } }), 'invalid-argument', 'capacity must match')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, turnSeconds: 5 } }), 'invalid-argument', 'turnSeconds must match')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, targetScore: 7 } }), 'invalid-argument', 'targetScore must match')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, creatorProfileId: 'zed' } }), 'invalid-argument', 'creator must be a participant')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, entryFee: -1 } }), 'invalid-argument', 'negative entry fee')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, entryFee: 1.5 } }), 'invalid-argument', 'fractional entry fee')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, tableId: '' } }), 'invalid-argument', 'empty table id')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, extra: 1 } }), 'invalid-argument', 'unknown table field')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, settings: { nested: {} } } }), 'invalid-argument', 'nested setting')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, settings: { 'bad key': 1 } } }), 'invalid-argument', 'bad setting key')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, settings: { s: 'x'.repeat(129) } } }), 'invalid-argument', 'long setting')
    throwsStore(() => ctx.store.createMatch({ ...base(), table: { ...base().table, settings: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])) } }), 'invalid-argument', 'too many settings')
    throwsStore(() => ctx.store.createMatch({ ...base(), snapshot: { revision: 1, savedAt: -5, state: fresh.state } }), 'invalid-candidate', 'invalid snapshot')
    throwsStore(() => ctx.store.createMatch(null as never), 'invalid-argument', 'null input')
    throwsStore(() => ctx.store.createMatch(base(), { maxWaitMs: 51 }), 'invalid-argument', 'wait over the limit')
    eq(allCounts(ctx.raw), before, 'programming errors write nothing')
  })

  // Грешка при ВСЕКИ оператор за запис: нищо не остава; следващ опит успява.
  const probe = openCtx()
  let writes = 0
  try {
    const table = new Table(4, 25)
    probe.fault.inject((call) => { if (call.kind === 'run') writes += 1; return false }, null)
    mustCommit(createOf(probe, table), 'probe')
    ok(writes === 6, `create = 1 snapshot + 1 table + 4 players = 6 statements (saw ${writes})`)
  } finally { probe.store.close(); probe.db.dispose() }
  for (let position = 1; position <= 6; position += 1) {
    await withCtx((ctx) => {
      const table = new Table(4, 26)
      ctx.fault.inject(nthRun(position), sqliteError(E_IOERR_WRITE))
      const failed = mustFail(createOf(ctx, table), 'io-error', 'not-written', `fault at statement ${position}`)
      eq(failed.retryable, true)
      eq(allCounts(ctx.raw), [0, 0, 0, 0, 0], `rollback after the fault at statement ${position}`)
      eq(ctx.raw.isTransaction, false)
      mustCommit(createOf(ctx, table), 'retry succeeds')
      eq(allCounts(ctx.raw), [1, 1, 4, 0, 0])
    })
  }
  // COMMIT, който не е изпълнен (транзакцията е жива) → връщане на всичко.
  await withCtx((ctx) => {
    const table = new Table(2, 27)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC))
    mustFail(createOf(ctx, table), 'io-error', 'not-written', 'COMMIT not executed')
    eq(allCounts(ctx.raw), [0, 0, 0, 0, 0])
  })

  // Ефекти: в същата транзакция, след основните записи; грешка/контрол на транзакцията → ROLLBACK на всичко.
  await withCtx((ctx) => {
    ctx.raw.exec('CREATE TABLE test_effect (match_id TEXT NOT NULL, note TEXT NOT NULL)')
    const table = new Table(2, 28)
    const seen: Loose[] = []
    const marker: DominoStoreEffect = (tx, context) => {
      seen.push(context)
      eq(Number((tx.get('SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ?', context.matchId) as Loose).n), 2, 'the core rows are already visible to the effect')
      tx.run('INSERT INTO test_effect (match_id, note) VALUES (?, ?)', context.matchId, 'created')
    }
    mustCommit(createOf(ctx, table, 'tbl-e1', [marker]), 'effect')
    eq(seen.map((context) => [context.kind, context.matchId, context.revision, context.participants, context.result]), [['create', table.state.matchId, 1, table.state.playerOrder, null]])
    eq(count(ctx.raw, 'test_effect'), 1)
    for (const [label, sql] of [['BEGIN', 'BEGIN'], ['COMMIT', 'COMMIT'], ['ROLLBACK', 'ROLLBACK'], ['SAVEPOINT', 'SAVEPOINT x'], ['PRAGMA', 'PRAGMA foreign_keys = OFF'], ['ATTACH', "ATTACH ':memory:' AS evil"]] as const) {
      const t2 = new Table(2, 29, { matchId: `fx-${label}`, playerIds: ['p1', 'p2'] })
      const failed = mustFail(createOf(ctx, t2, `tbl-fx-${label}`, [(tx) => { tx.run(sql) }]), 'effect-failed', 'not-written', `effect controls the transaction: ${label}`)
      eq(failed.retryable, false)
      eq(count(ctx.raw, 'domino_match_snapshots'), 1, 'nothing of the failed create remains')
    }
    const t3 = new Table(2, 30, { matchId: 'fx-throw', playerIds: ['p1', 'p2'] })
    mustFail(createOf(ctx, t3, 'tbl-fx-throw', [marker, () => { throw new Error('boom') }]), 'effect-failed', 'not-written', 'a throwing effect')
    eq(count(ctx.raw, 'test_effect'), 1, 'the first effect was rolled back together with the core rows')
    mustFail(createOf(ctx, t3, 'tbl-fx-sql', [(tx) => { tx.run('INSERT INTO test_effect (match_id) VALUES (?)', 'x') }]), 'effect-failed', 'not-written', 'a constraint error inside an effect')
    mustFail(createOf(ctx, t3, 'tbl-fx-busy', [() => { throw sqliteError(E_BUSY) }]), 'busy', 'not-written', 'an infrastructure error inside an effect keeps its class')
    eq(allCounts(ctx.raw), [1, 1, 2, 0, 0])
  })

  // Защити на ниво база (втора линия след кода).
  await withCtx((ctx) => {
    const table = new Table(2, 31, { matchId: 'guard-1', playerIds: ['u1', 'u2'] })
    mustCommit(createOf(ctx, table, 'tbl-g1'), 'guard match')
    const rival = new Table(2, 32, { matchId: 'guard-2', playerIds: ['v1', 'v2'] })
    mustCommit(createOf(ctx, rival, 'tbl-g2'), 'rival match')
    const insertPlayer = ctx.raw.prepare("INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('guard-2', ?, 3, 'active', 1)")
    throwsSql(() => insertPlayer.run('u1'), 'a second active participation is refused by the UNIQUE index')
    throwsSql(() => ctx.raw.prepare("INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('guard-2', 'w1', 2, 'leaving', 1)").run(), 'commitment requires status active')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'bogus' WHERE match_id = 'guard-2'").run(), 'status check')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'finished' WHERE match_id = 'guard-2'").run(), 'finished requires finished_at')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET revision = 0 WHERE match_id = 'guard-2'").run(), 'revision never decreases')
    throwsSql(() => ctx.raw.prepare("DELETE FROM domino_match_snapshots WHERE match_id = 'guard-2'").run(), 'evidence is never deleted (snapshots)')
    throwsSql(() => ctx.raw.prepare("DELETE FROM domino_match_players WHERE match_id = 'guard-2'").run(), 'evidence is never deleted (players)')
    throwsSql(() => ctx.raw.prepare("DELETE FROM domino_match_tables WHERE match_id = 'guard-2'").run(), 'evidence is never deleted (tables)')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_tables SET entry_fee = 1 WHERE match_id = 'guard-2'").run(), 'the table record is immutable')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_players SET seat = 0 WHERE match_id = 'guard-2' AND profile_id = 'v2'").run(), 'participant identity is immutable')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = 'not json' WHERE match_id = 'guard-2'").run(), 'json_valid check')
    throwsSql(() => ctx.raw.prepare("INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms) VALUES ('x', 1, 1, 'in-progress', '{}', 'short', 0, 0)").run(), 'sha256 length check')
    eq(rowOf(ctx.raw, 'PRAGMA foreign_key_check'), undefined, 'foreign keys are consistent')
    throwsSql(() => ctx.raw.prepare("INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('no-such-match', 'zz', 0, 'active', 0)").run(), 'foreign key to the snapshot')
  })
})

function throwsSql(fn: () => unknown, message: string): void {
  assertions += 1
  let thrown: unknown
  try { fn() } catch (error) { thrown = error }
  assert.ok(thrown instanceof Error && (thrown as Loose).code === 'ERR_SQLITE_ERROR', `${message}: expected a SQLite error, got ${String(thrown)}`)
}

// ── [3] Преходи и ревизии ──────────────────────────────────────────────────

await check('[3] преходи: compare-and-set, ревизия +1, затворени мачове, участници, пълни мачове със запис след всеки преход', async () => {
  await withCtx((ctx) => {
    for (const n of [2, 4] as const) {
      const table = new Table(n, 40 + n, { targetScore: n === 2 ? 25 : 45 })
      mustCommit(createOf(ctx, table), 'create')
      let steps = 0
      while (table.state.phase !== 'finished') {
        const result = mustCommit(stepAndSave(ctx, table), `${table.state.matchId} #${steps}`)
        eq(result.revision, table.revision)
        const stored = snapshotRow(ctx.raw, table.state.matchId)
        eq([stored.revision, stored.snapshot_sha256], [table.revision, result.sha256])
        const players = ctx.store.listParticipants(table.state.matchId)
        ok(players.status === 'ok', 'participants readable')
        if (players.status === 'ok') {
          eq(players.value.map((item) => [item.profileId, item.status, item.committed]), table.state.playerOrder.map((id) => [id, table.state.statuses[id], table.state.phase !== 'finished' && table.state.statuses[id] === 'active']))
        }
        steps += 1
      }
      const reloaded = loaded(ctx.store.loadMatch(table.state.matchId), 'final load')
      eq(JSON.stringify(reloaded.snapshot.state), JSON.stringify(table.state), 'the stored state is exactly the engine state')
      eq([reloaded.matchStatus, reloaded.revision], ['finished', table.revision])
      ok(steps > 20, `${n} players: a real match (${steps} transitions)`)
    }
    const audit = ctx.store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok, `audit: ${JSON.stringify(audit)}`)
  })

  await withCtx((ctx) => {
    const table = new Table(4, 50)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'first')
    const stale = candidateOf(table)
    mustCommit(stepAndSave(ctx, table), 'second')
    const current = snapshotRow(ctx.raw, table.state.matchId)
    // Остаряла ревизия, повторение на същия кандидат, бъдеща ревизия, непознат мач.
    mustFail(ctx.store.saveTransition(stale), 'revision-conflict', 'not-written', 'stale candidate')
    mustFail(ctx.store.saveTransition(candidateOf(table)), 'revision-conflict', 'not-written', 'the same candidate again')
    const future = { snapshot: { revision: table.revision + 5, savedAt: table.state.updatedAt, state: table.state }, expectedRevision: table.revision + 4 }
    mustFail(ctx.store.saveTransition(future), 'revision-conflict', 'not-written', 'future revision')
    const ghost = new Table(2, 51, { matchId: 'ghost', playerIds: ['x1', 'x2'] })
    ghost.apply(calm(ghost.state, 0.5))
    mustFail(ctx.store.saveTransition(candidateOf(ghost)), 'match-not-found', 'not-written', 'unknown match')
    eq(snapshotRow(ctx.raw, table.state.matchId).revision, current.revision, 'refusals do not change the row')
    // Дефекти на викащия.
    throwsStore(() => ctx.store.saveTransition({ ...candidateOf(table), expectedRevision: table.revision - 2 }), 'invalid-argument', 'revision must be expected + 1')
    throwsStore(() => ctx.store.saveTransition({ ...candidateOf(table), expectedRevision: 0 }), 'invalid-argument', 'expected revision ≥ 1')
    throwsStore(() => ctx.store.saveTransition({ snapshot: { revision: 5, savedAt: 1, state: table.state }, expectedRevision: 4 }), 'invalid-candidate', 'invalid snapshot (savedAt before updatedAt)')
    // Различни участници със същия мач → participants-mismatch.
    const impostor = new Table(4, 52, { matchId: table.state.matchId, playerIds: ['q1', 'q2', 'q3', 'q4'] })
    impostor.transitions = table.transitions
    impostor.apply(calm(impostor.state, 0.3))
    impostor.transitions = table.transitions + 1
    mustFail(ctx.store.saveTransition({ snapshot: { revision: table.revision + 1, savedAt: impostor.state.updatedAt, state: impostor.state }, expectedRevision: table.revision }), 'participants-mismatch', 'not-written', 'other participants')
    // След края: match-closed.
    playAndSave(ctx, table)
    eq(table.state.phase, 'finished')
    const closedCandidate = { snapshot: { revision: table.revision + 1, savedAt: table.state.updatedAt, state: table.state }, expectedRevision: table.revision }
    mustFail(ctx.store.saveTransition(closedCandidate), 'match-closed', 'not-written', 'after the end')
  })
})

// ── [4] Контролна сума ─────────────────────────────────────────────────────

await check('[4] контролна сума: SHA-256 на точния текст; подправяне; 100 % откриване при единични промени; по-нова версия; състояние на реда', async () => {
  await withCtx((ctx) => {
    const table = new Table(4, 60)
    mustCommit(createOf(ctx, table), 'create')
    playAndSave(ctx, table, (state) => state.round.chain.tiles.length >= 3)
    const matchId = table.state.matchId
    const original = snapshotRow(ctx.raw, matchId)
    eq(original.snapshot_sha256, sha256(original.snapshot_json))
    const good = loaded(ctx.store.loadMatch(matchId), 'load')
    eq([good.sha256, good.text], [original.snapshot_sha256, original.snapshot_json])
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    const restore = (): void => { ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 1, match_status = ? WHERE match_id = ?').run(original.snapshot_json, original.snapshot_sha256, 'in-progress', matchId) }
    // Подправен текст (валидно друго състояние), същата сума → несъвпадение.
    const text: string = original.snapshot_json
    // Търси се единична промяна на цифра, при която текстът остава ВАЛИДЕН snapshot (клас повреди, който валидаторът сам не открива).
    let altered = ''
    for (let index = 0; index < text.length && altered === ''; index += 1) {
      if (!/\d/.test(text[index]!)) continue
      const candidate = text.slice(0, index) + String((Number(text[index]) + 1) % 10) + text.slice(index + 1)
      if (parseDominoMatchSnapshot(candidate).status === 'valid') altered = candidate
    }
    ok(altered !== '', 'the altered text is itself a VALID snapshot (the validator alone would accept it)')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(altered, matchId)
    let result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).reason, (result as Loose).category], ['rejected', 'checksum-mismatch', 'corrupted'])
    ok(isDominoLoadProvenUnrecoverable(result), 'a checksum mismatch is a proven corruption')
    restore()
    // Подправена сума.
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run('0'.repeat(64), matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).reason], ['rejected', 'checksum-mismatch'])
    restore()
    loaded(ctx.store.loadMatch(matchId), 'restored')

    // Единична промяна на всеки знак (цифра → друга цифра, друг знак): ВСЯКА се открива от сумата; част от тях биха минали валидатора.
    let mutations = 0
    let silentForValidator = 0
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!
      const replacement = /\d/.test(char) ? String((Number(char) + 1) % 10) : char === 'a' ? 'b' : char === 't' ? 'f' : char === '"' ? "'" : char === '1' ? '2' : 'x'
      if (replacement === char) continue
      const mutated = text.slice(0, index) + replacement + text.slice(index + 1)
      ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(mutated, matchId)
      const loadedMutated = ctx.store.loadMatch(matchId)
      assertions += 1
      assert.ok(loadedMutated.status === 'rejected' && loadedMutated.reason === 'checksum-mismatch', `mutation at ${index} is detected by the checksum first`)
      mutations += 1
      if (parseDominoMatchSnapshot(mutated).status === 'valid') silentForValidator += 1
    }
    restore()
    ok(mutations > 800, `${mutations} single-character changes`)
    ok(silentForValidator > 5, `${silentForValidator} of them are valid snapshots the validator alone would accept — the checksum catches them`)
    console.log(`        ${mutations} единични промени на знак: всички открити от контролната сума; ${silentForValidator} от тях биха минали валидатора (валидно друго състояние)`)

    // Етап 4Ж, D3: колоната `format_version` е ИЗВЪН контролната сума — при ВАЛИДНА сума версията е тази от самия запис (колоната само се отбелязва за поправка).
    ctx.raw.prepare('UPDATE domino_match_snapshots SET format_version = 2 WHERE match_id = ?').run(matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).versionColumnMismatch], ['loaded', true], 'a valid checksum: the version of the record itself is used, the column is only flagged')
    // Етап 4Ж2, N3: невалидна сума при колона > 1, когато САМИЯТ текст заявява познатия формат и версия 1, е ДОКАЗАНА повреда (запис на по-нов код пише по-нова версия в текста).
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run('f'.repeat(64), matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).category, (result as Loose).reason], ['rejected', 'corrupted', 'checksum-mismatch'])
    ok(isDominoLoadProvenUnrecoverable(result), 'a damaged checksum and column over a version-1 text is a proven corruption')
    restore()
    // Невалидна сума при колона > 1 върху текст от по-нова версия (чужда сума) е неразличима от запис на по-нов код: по-нова версия (не повреда, не се анулира).
    const foreign = text.replace('"version":1', '"version":2')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = ?').run(foreign, 'f'.repeat(64), matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).category, (result as Loose).reason], ['rejected', 'newer-version', 'unsupported-version'])
    ok(!isDominoLoadProvenUnrecoverable(result), 'a newer version is not a ground for cancellation')
    restore()
    const newer = text.replace('"version":1', '"version":2')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = ?').run(newer, sha256(newer), matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).category, (result as Loose).reason], ['rejected', 'newer-version', 'unsupported-version'])
    ok(!isDominoLoadProvenUnrecoverable(result), 'a newer envelope version is not a ground for cancellation')
    restore()
    // Валидна сума, повреден snapshot (невалидно състояние) → corrupted, но НЕ по сумата.
    const broken = text.replace('"phase":"round-active"', '"phase":"round-pause"')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = ?').run(broken, sha256(broken), matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).category], ['rejected', 'corrupted'])
    ok((result as Loose).reason !== 'checksum-mismatch', 'a consistent checksum with a broken state is rejected by the validator')
    ok(isDominoLoadProvenUnrecoverable(result), 'a corrupted snapshot is a proven corruption')
    restore()
    // Състояние на реда.
    ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'finished', finished_at_ms = 1 WHERE match_id = ?").run(matchId)
    result = ctx.store.loadMatch(matchId)
    eq([result.status, (result as Loose).reason], ['rejected', 'status-mismatch'])
    ctx.raw.exec('DROP TRIGGER trg_domino_snapshots_terminal_immutable')
    ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'in-progress', finished_at_ms = NULL WHERE match_id = ?").run(matchId)
    loaded(ctx.store.loadMatch(matchId), 'restored again')
    eq(ctx.store.loadMatch('missing'), { status: 'not-found', matchId: 'missing' })
    ok(!isDominoLoadProvenUnrecoverable({ status: 'not-found', matchId: 'missing' }), 'a missing row is not a ground for cancellation')
  })
})

// ── [5] BUSY ────────────────────────────────────────────────────────────────

await check('[5] BUSY: без блокиране; ограничено изчакване и възстановяване на busy_timeout; повторение; график', async () => {
  await withCtx(async (ctx) => {
    const table = new Table(4, 70)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    const holder = ctx.db.connect()
    holder.exec('BEGIN IMMEDIATE')
    try {
      table.apply(calm(table.state, table.rng()))
      const candidate = candidateOf(table)
      let started = performance.now()
      const busy = mustFail(ctx.store.saveTransition(candidate), 'busy', 'not-written', 'foreign write lock')
      const elapsed = performance.now() - started
      eq(busy.retryable, true)
      ok(elapsed < 100, `no blocking: ${elapsed.toFixed(1)} ms`)
      eq(snapshotRow(ctx.raw, table.state.matchId).revision, table.revision - 1, 'nothing written')
      eq(ctx.store.hasUnconfirmed(table.state.matchId), false, 'a BUSY write is certainly not written — no pending candidate')
      // Четенето е свободно (WAL).
      loaded(ctx.store.loadMatch(table.state.matchId), 'read under the foreign lock')
      // Ограничено изчакване — само за този запис; после busy_timeout е отново 0.
      started = performance.now()
      mustFail(ctx.store.saveTransition(candidate, { maxWaitMs: 30 }), 'busy', 'not-written', 'bounded wait')
      const waited = performance.now() - started
      ok(waited >= 20 && waited < 400, `bounded wait ≈ 30 ms (${waited.toFixed(1)} ms)`)
      eq(Number(((ctx.fault as FaultDb).real.prepare('PRAGMA busy_timeout').get() as Loose).timeout), 0, 'busy_timeout restored to 0')
      throwsStore(() => ctx.store.saveTransition(candidate, { maxWaitMs: DOMINO_STORE_MAX_WAIT_MS + 1 }), 'invalid-argument', 'wait over the limit')
      throwsStore(() => ctx.store.saveTransition(candidate, { maxWaitMs: -1 }), 'invalid-argument', 'negative wait')
      // Другите записи при чужд lock.
      const other = new Table(2, 71, { matchId: 'busy-2', playerIds: ['b1', 'b2'] })
      mustFail(createOf(ctx, other), 'busy', 'not-written', 'create under the foreign lock')
      mustFail(ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 1 }), 'busy', 'not-written', 'cancel under the foreign lock')
      mustFail(ctx.store.markStopped([{ matchId: table.state.matchId, expectedRevision: table.revision - 1 }], table.state.updatedAt + 10), 'busy', 'not-written', 'markStopped under the foreign lock')
      mustFail(ctx.store.markResultSeen(table.state.matchId, 'ann', 1), 'busy', 'not-written', 'markResultSeen under the foreign lock')
      mustFail(ctx.store.markOutboxDelivered(1, 1), 'busy', 'not-written', 'markOutboxDelivered under the foreign lock')
      eq(ctx.failStops, [], 'BUSY never triggers a fail-stop')
    } finally { holder.exec('ROLLBACK') }
    // След освобождаването същият кандидат се записва (повторението е безопасно) и event loop-ът е свободен.
    const ticks: number[] = []
    const timer = setInterval(() => ticks.push(performance.now()), 5)
    mustCommit(ctx.store.saveTransition(candidateOf(table)), 'the same candidate after the lock is released')
    await sleep(80)
    clearInterval(timer)
    ok(ticks.length >= 1, 'the event loop keeps running')
    eq(ctx.store.getStatsForServer().pending, 0)
  })
  eq([...DOMINO_STORE_RETRY_DELAYS_MS], [500, 1000, 2000, 4000, 8000, 15000])
  eq([0, 1, 2, 3, 4, 5, 6, 50].map(dominoStoreRetryDelayMs), [500, 1000, 2000, 4000, 8000, 15000, 15000, 15000])
  eq([-1, Number.NaN, 1.5].map(dominoStoreRetryDelayMs), [500, 500, 500], 'invalid attempts → the first delay')
})

// ── [6] IOERR и други грешки ───────────────────────────────────────────────

await check('[6] IOERR и други грешки: класификация, ROLLBACK, fail-stop при незатворена транзакция, дефект на кода не се маскира', async () => {
  const cases: Array<[string, number, string, boolean]> = [
    ['IOERR_WRITE', E_IOERR_WRITE, 'io-error', true], ['IOERR_FSYNC', E_IOERR_FSYNC, 'io-error', true], ['FULL', E_FULL, 'disk-full', true],
    ['LOCKED', E_LOCKED, 'locked', true], ['BUSY', E_BUSY, 'busy', true], ['CORRUPT', E_CORRUPT, 'database-corrupt', false], ['ERROR', E_GENERIC, 'database-error', false],
  ]
  for (const [label, code, reason, retryable] of cases) {
    await withCtx((ctx) => {
      const table = new Table(4, 80)
      mustCommit(createOf(ctx, table), 'create')
      mustCommit(stepAndSave(ctx, table), 'step')
      const before = snapshotRow(ctx.raw, table.state.matchId)
      table.apply(calm(table.state, table.rng()))
      const candidate = candidateOf(table)
      // 1) при самия запис на snapshot-а
      ctx.fault.inject(isSql(/^UPDATE domino_match_snapshots/, 'run'), sqliteError(code))
      let failed = mustFail(ctx.store.saveTransition(candidate), reason, 'not-written', `${label} at the UPDATE`)
      eq(failed.retryable, retryable, `${label} retryable`)
      eq(snapshotRow(ctx.raw, table.state.matchId).snapshot_sha256, before.snapshot_sha256, 'row unchanged')
      eq(ctx.raw.isTransaction, false, 'rolled back')
      // 2) при BEGIN IMMEDIATE
      ctx.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(code))
      failed = mustFail(ctx.store.saveTransition(candidate), reason, 'not-written', `${label} at BEGIN`)
      // 3) COMMIT, който не е изпълнен (транзакцията е жива)
      ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(code))
      mustFail(ctx.store.saveTransition(candidate), reason, 'not-written', `${label} at COMMIT (not executed)`)
      eq(snapshotRow(ctx.raw, table.state.matchId).revision, before.revision, 'still the old revision')
      eq(ctx.store.hasUnconfirmed(table.state.matchId), false, 'a certain failure leaves no pending candidate')
      mustCommit(ctx.store.saveTransition(candidate), `${label}: the same candidate succeeds afterwards`)
      eq(ctx.failStops, [])
    })
  }
  // Четене: недостъпност ≠ „няма данни“.
  await withCtx((ctx) => {
    const table = new Table(2, 81)
    mustCommit(createOf(ctx, table), 'create')
    ctx.fault.inject(isSql(/FROM domino_match_players WHERE profile_id/, 'get'), sqliteError(E_IOERR_WRITE))
    eq(ctx.store.findActiveMatchForProfile('ann'), { status: 'unavailable', reason: 'io-error', retryable: true }, 'unavailable is not "no participation"')
    eq(ctx.store.findActiveMatchForProfile('ann'), { status: 'ok', value: table.state.matchId })
    ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY))
    const load = ctx.store.loadMatch(table.state.matchId) as Loose
    eq([load.status, load.reason, load.retryable], ['unavailable', 'busy', true])
    ok(!isDominoLoadProvenUnrecoverable(load), 'temporary unavailability is not a ground for cancellation')
  })
  // ROLLBACK, който не успява → транзакцията остава отворена → fail-stop (грешката излиза от стека).
  await withCtx((ctx) => {
    const table = new Table(4, 82)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    ctx.fault.inject(isSql(/^UPDATE domino_match_snapshots/, 'run'), sqliteError(E_IOERR_WRITE))
    ctx.fault.inject(isSql(/^ROLLBACK/, 'exec'), sqliteError(E_IOERR_WRITE), { times: 5 })
    let thrown: unknown
    try { ctx.store.saveTransition(candidateOf(table)) } catch (error) { thrown = error }
    ok(thrown instanceof SqliteTransactionStillOpenError, `fail-stop error: ${String(thrown)}`)
    eq(ctx.failStops.length, 1, 'failStop called once')
    ctx.fault.clear()
    ctx.raw.exec('SELECT 1')
    ;(ctx.fault as FaultDb).real.exec('ROLLBACK')
  })
  // Дефект на кода (не-SQLite изключение) се пуска нагоре и не се маскира като отказ; транзакцията е върната.
  await withCtx((ctx) => {
    const table = new Table(2, 83)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    ctx.fault.inject(isSql(/^UPDATE domino_match_snapshots/, 'run'), new TypeError('a bug'))
    let thrown: unknown
    try { ctx.store.saveTransition(candidateOf(table)) } catch (error) { thrown = error }
    ok(thrown instanceof TypeError, 'a non-SQLite error propagates')
    eq((ctx.fault as FaultDb).real.isTransaction, false, 'the transaction is rolled back')
    mustCommit(ctx.store.saveTransition(candidateOf(table)), 'the store is usable afterwards')
    ctx.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), new RangeError('bug at begin'))
    table.apply(calm(table.state, table.rng()))
    let thrownBegin: unknown
    try { ctx.store.saveTransition(candidateOf(table)) } catch (error) { thrownBegin = error }
    ok(thrownBegin instanceof RangeError, 'a non-SQLite error at BEGIN propagates')
    mustCommit(ctx.store.saveTransition(candidateOf(table)), 'usable again')
  })
})

// ── [7] Неясен COMMIT ───────────────────────────────────────────────────────

await check('[7] неясен COMMIT: автоматична проверка (ревизия + сума), без повторно прилагане, замръзване и разрешаване; create / cancel / markStopped', async () => {
  // Записан → committed (verifiedAfterUnknown), без повторно прилагане.
  await withCtx((ctx) => {
    const table = new Table(4, 90)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    table.apply(calm(table.state, table.rng()))
    const candidate = candidateOf(table)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const result = mustCommit(ctx.store.saveTransition(candidate), 'COMMIT executed, then an error')
    eq(result.verifiedAfterUnknown, true)
    eq(snapshotRow(ctx.raw, table.state.matchId).revision, table.revision, 'written exactly once')
    eq(ctx.store.hasUnconfirmed(table.state.matchId), false)
    const stats = ctx.store.getStatsForServer()
    eq([stats.unknownCommits, stats.verifiedWritten, stats.pending], [1, 1, 0])
    // Повторение на същия кандидат НЕ се прилага втори път.
    mustFail(ctx.store.saveTransition(candidate), 'revision-conflict', 'not-written', 'the written candidate is never applied again')
    eq(snapshotRow(ctx.raw, table.state.matchId).revision, table.revision)
  })
  // Затворена транзакция без запис → not-written (сигурно), кандидатът не се пази.
  await withCtx((ctx) => {
    const table = new Table(4, 91)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    const candidate = candidateOf(table)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    mustFail(ctx.store.saveTransition(candidate), 'io-error', 'not-written', 'the transaction ended without a write')
    eq(ctx.store.hasUnconfirmed(table.state.matchId), false)
    eq(ctx.store.getStatsForServer().verifiedNotWritten, 1)
    mustCommit(ctx.store.saveTransition(candidate), 'the same candidate is written afterwards')
  })
  // Непроверим → unknown: замръзване (никакъв BEGIN), resolveUnconfirmed, приемане на кандидата.
  await withCtx((ctx) => {
    const table = new Table(4, 92)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    const candidate = candidateOf(table)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const readFault = ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 100 })
    mustFail(ctx.store.saveTransition(candidate), 'io-error', 'unknown', 'COMMIT executed and the verification is unreadable')
    eq(ctx.store.hasUnconfirmed(table.state.matchId), true)
    const begins = ctx.fault.execLog.filter((sql) => /^BEGIN/.test(sql)).length
    // Следващ запис за ТОЗИ мач е отказан без да пипа базата; другите мачове не са засегнати.
    mustFail(ctx.store.saveTransition(candidate), 'unconfirmed-pending', 'not-written', 'frozen until resolved')
    eq(ctx.fault.execLog.filter((sql) => /^BEGIN/.test(sql)).length, begins, 'no write was attempted while the candidate is pending')
    eq(ctx.store.resolveUnconfirmed(table.state.matchId), { status: 'unknown', kind: 'transition', matchId: table.state.matchId })
    eq(ctx.store.getStatsForServer().pending, 1)
    readFault.remaining = 0
    const resolution = ctx.store.resolveUnconfirmed(table.state.matchId) as Loose
    eq([resolution.status, resolution.kind, resolution.revision, resolution.sha256], ['written', 'transition', table.revision, snapshotRow(ctx.raw, table.state.matchId).snapshot_sha256])
    eq(JSON.stringify(resolution.snapshot.state), JSON.stringify(table.state), 'the retained candidate is handed back for adoption')
    eq(ctx.store.hasUnconfirmed(table.state.matchId), false)
    eq(ctx.store.resolveUnconfirmed(table.state.matchId), { status: 'none' })
    mustCommit(stepAndSave(ctx, table), 'writes continue after the resolution')
  })
  // Непроверим, после се оказва НЕзаписан.
  await withCtx((ctx) => {
    const table = new Table(2, 93)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    const candidate = candidateOf(table)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    const readFault = ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 100 })
    mustFail(ctx.store.saveTransition(candidate), 'io-error', 'unknown', 'unreadable verification')
    readFault.remaining = 0
    eq(ctx.store.resolveUnconfirmed(table.state.matchId), { status: 'not-written', kind: 'transition', matchId: table.state.matchId, expectedRevision: table.revision - 1 })
    mustCommit(ctx.store.saveTransition(candidate), 'the same candidate is written after the resolution')
  })
  // Несъвпадение на сумата след неясен COMMIT (друг текст на същата ревизия) → остава unknown (не се приема).
  await withCtx((ctx) => {
    const table = new Table(2, 94)
    mustCommit(createOf(ctx, table), 'create')
    table.apply(calm(table.state, table.rng()))
    const candidate = candidateOf(table)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const readFault = ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 100 })
    mustFail(ctx.store.saveTransition(candidate), 'io-error', 'unknown', 'unreadable verification')
    readFault.remaining = 0
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    const row = snapshotRow(ctx.raw, table.state.matchId)
    const other = (row.snapshot_json as string).replace('"savedAt":', '"savedAt":1')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = ?').run(other, sha256(other), table.state.matchId)
    eq((ctx.store.resolveUnconfirmed(table.state.matchId) as Loose).status, 'unknown', 'a different text on the same revision is not accepted as the candidate')
    eq(ctx.store.hasUnconfirmed(table.state.matchId), true)
  })
  // Край на мача: неясният COMMIT не дублира резултата и outbox.
  await withCtx((ctx) => {
    const table = new Table(2, 96, { targetScore: 15 })
    mustCommit(createOf(ctx, table), 'create')
    for (;;) {
      table.apply(calm(table.state, table.rng()))
      if (table.state.phase === 'finished') break
      mustCommit(ctx.store.saveTransition(candidateOf(table)), 'step')
    }
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const result = mustCommit(ctx.store.saveTransition(candidateOf(table)), 'the finishing transition with an unclear COMMIT')
    eq(result.verifiedAfterUnknown, true)
    eq(allCounts(ctx.raw).slice(3), [1, 1], 'exactly one result and one outbox event')
    eq(rowsOf(ctx.raw, 'SELECT event_type FROM domino_outbox').map((item) => item.event_type), ['match-finished'])
    const audit = ctx.store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok, 'audit')
  })
  // create с неясен COMMIT.
  await withCtx((ctx) => {
    const table = new Table(4, 97)
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    eq(mustCommit(createOf(ctx, table), 'create with an unclear COMMIT').verifiedAfterUnknown, true)
    eq(allCounts(ctx.raw), [1, 1, 4, 0, 0])
    const table2 = new Table(4, 98, { matchId: 'c2', playerIds: ['k1', 'k2', 'k3', 'k4'] })
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    mustFail(createOf(ctx, table2), 'io-error', 'not-written', 'create: transaction ended without a write')
    eq(allCounts(ctx.raw), [1, 1, 4, 0, 0])
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1 })
    mustFail(createOf(ctx, table2), 'io-error', 'unknown', 'create: unreadable verification')
    eq((ctx.store.resolveUnconfirmed('c2') as Loose).status, 'not-written')
    mustCommit(createOf(ctx, table2), 'create after the resolution')
  })
  // cancel с неясен COMMIT; markStopped с неясен COMMIT.
  await withCtx((ctx) => {
    const table = new Table(4, 99)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const cancelled = ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: table.state.updatedAt + 1 }) as Loose
    eq([cancelled.status, cancelled.verifiedAfterUnknown, cancelled.participants], ['cancelled', true, table.state.playerOrder])
    eq(count(ctx.raw, 'domino_outbox'), 1, 'exactly one cancel event')
    eq(ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 1 }), { status: 'already-cancelled', matchId: table.state.matchId })
    eq(count(ctx.raw, 'domino_outbox'), 1)
  })
  await withCtx((ctx) => {
    const table = new Table(4, 100)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const stopAt = table.state.updatedAt + 50
    const result = ctx.store.markStopped([{ matchId: table.state.matchId, expectedRevision: table.revision }], stopAt) as Loose
    eq([result.status, result.verifiedAfterUnknown, result.entries.map((entry: Loose) => entry.status)], ['done', true, ['marked']])
    eq(JSON.parse(snapshotRow(ctx.raw, table.state.matchId).snapshot_json).stoppedAt, stopAt)
    const again = ctx.store.markStopped([{ matchId: table.state.matchId, expectedRevision: table.revision }], stopAt) as Loose
    eq(again.entries.map((entry: Loose) => entry.status), ['already-marked'], 'idempotent')
  })
  // Един мач в „чака проверка“ не засяга друг.
  await withCtx((ctx) => {
    const a = new Table(2, 101, { matchId: 'pa', playerIds: ['a1', 'a2'] })
    const b = new Table(2, 102, { matchId: 'pb', playerIds: ['b1', 'b2'] })
    mustCommit(createOf(ctx, a), 'a')
    mustCommit(createOf(ctx, b), 'b')
    a.apply(calm(a.state, 0.4))
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    ctx.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1 })
    mustFail(ctx.store.saveTransition(candidateOf(a)), 'io-error', 'unknown', 'a is pending')
    mustCommit(stepAndSave(ctx, b), 'b is not affected by a pending candidate of a')
    eq(ctx.store.hasUnconfirmed('pa'), true)
    eq(ctx.store.hasUnconfirmed('pb'), false)
  })
})

// ── [8] Участници ──────────────────────────────────────────────────────────

await check('[8] участници: индексирано търсене по профил, UNIQUE гаранция, статуси и ангажимент, unavailable ≠ „няма участие“', async () => {
  await withCtx((ctx) => {
    const a = new Table(4, 110, { matchId: 'pa', playerIds: ['a1', 'a2', 'a3', 'a4'] })
    const b = new Table(2, 111, { matchId: 'pb', playerIds: ['b1', 'b2'] })
    mustCommit(createOf(ctx, a), 'a')
    mustCommit(createOf(ctx, b), 'b')
    eq(ctx.store.findActiveMatchForProfile('a3'), { status: 'ok', value: 'pa' })
    eq(ctx.store.findActiveMatchForProfile('b2'), { status: 'ok', value: 'pb' })
    eq(ctx.store.findActiveMatchForProfile('nobody'), { status: 'ok', value: null })
    const commitments = ctx.store.listActiveCommitments()
    ok(commitments.status === 'ok')
    if (commitments.status === 'ok') eq([...commitments.value.entries()].sort(), [['a1', 'pa'], ['a2', 'pa'], ['a3', 'pa'], ['a4', 'pa'], ['b1', 'pb'], ['b2', 'pb']])
    // Индексът се ползва (нужен за O(1) търсене и за гаранцията).
    const plan = rowsOf(ctx.raw, 'EXPLAIN QUERY PLAN SELECT match_id FROM domino_match_players WHERE profile_id = ? AND commitment = 1', 'a1').map((item) => String(item.detail)).join(' | ')
    ok(plan.includes('ux_domino_players_active_profile'), `the lookup uses the partial unique index: ${plan}`)
    const planUnseen = rowsOf(ctx.raw, 'EXPLAIN QUERY PLAN SELECT p.match_id FROM domino_match_players p JOIN domino_match_results r ON r.match_id = p.match_id WHERE p.profile_id = ? AND p.result_due = 1 AND p.result_seen_at_ms IS NULL', 'a1').map((item) => String(item.detail)).join(' | ')
    ok(planUnseen.includes('idx_domino_players_unseen'), `the unseen-result lookup uses its partial index: ${planUnseen}`)
    // Гаранция срещу второ активно участие (код и база).
    const clash = new Table(2, 112, { matchId: 'pc', playerIds: ['a2', 'c2'] })
    eq(mustFail(createOf(ctx, clash), 'participant-active-elsewhere', 'not-written', 'second active participation').profileIds, ['a2'])
    // Напускане: ангажиментът отпада веднага (одобрените правила за напускане), мачът продължава.
    playAndSave(ctx, a, (state) => state.phase === 'round-active' && state.timing?.kind === 'turn')
    a.apply({ kind: 'leave', playerId: 'a2', at: a.state.updatedAt + 5 })
    mustCommit(ctx.store.saveTransition(candidateOf(a)), 'a2 leaves')
    eq(ctx.store.findActiveMatchForProfile('a2'), { status: 'ok', value: null }, 'a leaving player is no longer committed')
    const participants = ctx.store.listParticipants('pa')
    ok(participants.status === 'ok')
    if (participants.status === 'ok') eq(participants.value.map((item) => [item.profileId, item.status, item.committed]), [['a1', 'active', true], ['a2', 'leaving', false], ['a3', 'active', true], ['a4', 'active', true]])
    mustCommit(createOf(ctx, clash), 'a profile that has left may join another match at once')
    eq(ctx.store.findActiveMatchForProfile('a2'), { status: 'ok', value: 'pc' })
    // След края на рунда напусналият е елиминиран — статусът следва двигателя.
    playAndSave(ctx, a, (state) => state.statuses['a2'] === 'eliminated')
    const afterRound = ctx.store.listParticipants('pa')
    if (afterRound.status === 'ok') eq(afterRound.value.find((item) => item.profileId === 'a2')!.status, 'eliminated')
    // Край на мача: ангажиментите отпадават.
    playAndSave(ctx, a)
    eq(a.state.phase, 'finished')
    for (const id of ['a1', 'a3', 'a4']) eq(ctx.store.findActiveMatchForProfile(id), { status: 'ok', value: null }, `${id} is free after the end`)
    eq(ctx.store.findActiveMatchForProfile('b1'), { status: 'ok', value: 'pb' }, 'other matches are untouched')
    const audit = ctx.store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok, `audit ${JSON.stringify(audit)}`)
    // Освободен профил може да започне нов мач.
    const again = new Table(2, 113, { matchId: 'pd', playerIds: ['a1', 'a3'] })
    mustCommit(createOf(ctx, again), 'a finished profile joins a new match')
  })
})

// ── [9] Outbox ──────────────────────────────────────────────────────────────

await check('[9] outbox: краен ефект атомарно с прехода, анулиране, идемпотентност, тригери на ниво база, независимо потвърждение', async () => {
  await withCtx((ctx) => {
    const table = new Table(2, 120, { targetScore: 15 })
    mustCommit(createOf(ctx, table), 'create')
    for (;;) {
      table.apply(calm(table.state, table.rng()))
      if (table.state.phase === 'finished') break
      mustCommit(ctx.store.saveTransition(candidateOf(table)), 'step')
    }
    // Грешка при COMMIT на последния преход: нищо от резултата, участниците и outbox не остава (атомарност).
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC))
    mustFail(ctx.store.saveTransition(candidateOf(table)), 'io-error', 'not-written', 'finishing transition fails at COMMIT')
    eq(allCounts(ctx.raw).slice(3), [0, 0], 'no result and no outbox event')
    eq(snapshotRow(ctx.raw, table.state.matchId).match_status, 'in-progress')
    eq(ctx.store.getMatchResult(table.state.matchId), { status: 'ok', value: null })
    // Грешка при записа на outbox → всичко се връща.
    ctx.fault.inject(isSql(/^INSERT INTO domino_outbox/, 'run'), sqliteError(E_IOERR_WRITE))
    mustFail(ctx.store.saveTransition(candidateOf(table)), 'io-error', 'not-written', 'fault at the outbox insert')
    eq(allCounts(ctx.raw).slice(3), [0, 0])
    eq(snapshotRow(ctx.raw, table.state.matchId).revision, table.revision - 1)
    mustCommit(ctx.store.saveTransition(candidateOf(table)), 'the finishing transition')
    eq(allCounts(ctx.raw).slice(3), [1, 1])
    const result = table.state.result!
    const outbox = ctx.store.getOutboxForMatch(table.state.matchId)
    ok(outbox.status === 'ok')
    if (outbox.status === 'ok') {
      eq(outbox.value.length, 1)
      const event = outbox.value[0]!
      eq([event.eventType, event.idempotencyKey, event.deliveredAt, event.deliveryAttempts], ['match-finished', `domino:match-finished:${table.state.matchId}`, null, 0])
      const payload = event.payload as Loose
      eq([payload.winnerId, payload.reason, payload.winnerControlledByBot, payload.revision, payload.initialPlayerCount], [result.winnerId, result.reason, result.winnerControlledByBot, table.revision, 2])
      eq(payload.participants.map((item: Loose) => [item.profileId, item.score]), table.state.playerOrder.map((id) => [id, table.state.scores[id]]))
    }
    eq(ctx.store.getMatchResult(table.state.matchId), { status: 'ok', value: { matchId: table.state.matchId, winnerProfileId: result.winnerId, reason: result.reason, winnerControlledByBot: result.winnerControlledByBot, initialPlayerCount: 2, finalRevision: table.revision, finishedAt: table.state.updatedAt } })
    // Защита на ниво база: един краен ефект на мач; крайните редове не се променят и не се изтриват.
    throwsSql(() => ctx.raw.prepare("INSERT INTO domino_outbox (match_id, event_type, idempotency_key, payload_json, created_at_ms) VALUES (?, 'match-cancelled', 'x', '{}', 1)").run(table.state.matchId), 'a finished match cannot get a cancel event (UNIQUE terminal)')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'cancelled', cancelled_at_ms = 1, finished_at_ms = NULL WHERE match_id = ?").run(table.state.matchId), 'a finished match cannot become cancelled (trigger)')
    throwsSql(() => ctx.raw.prepare('UPDATE domino_match_results SET winner_profile_id = ? WHERE match_id = ?').run('zz', table.state.matchId), 'a fixed result is immutable')
    throwsSql(() => ctx.raw.prepare('DELETE FROM domino_match_results WHERE match_id = ?').run(table.state.matchId), 'a fixed result is never deleted')
    throwsSql(() => ctx.raw.prepare('DELETE FROM domino_outbox WHERE match_id = ?').run(table.state.matchId), 'outbox events are never deleted')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_outbox SET payload_json = '{}' WHERE match_id = ?").run(table.state.matchId), 'the payload is immutable')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?").run('1'.repeat(64), table.state.matchId), 'a terminal row is immutable')
    // Анулиране на приключил мач и повторен краен преход са отказани.
    eq(mustFail(ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 5 }), 'result-fixed', 'not-written', 'cancel of a finished match').retryable, false)
    mustFail(ctx.store.saveTransition(candidateOf(table)), 'match-closed', 'not-written', 'finished is final')
    // Потвърждение на outbox: идемпотентно, независимо от result_seen_at.
    const pending = ctx.store.listPendingOutbox(10)
    ok(pending.status === 'ok' && pending.value.length === 1)
    const id = pending.status === 'ok' ? pending.value[0]!.outboxId : 0
    eq(ctx.store.markOutboxDelivered(id, 777), { status: 'done', value: 'delivered' })
    eq(ctx.store.markOutboxDelivered(id, 888), { status: 'done', value: 'already-delivered' })
    eq(ctx.store.markOutboxDelivered(99999, 1), { status: 'done', value: 'not-found' })
    const delivered = ctx.store.getOutboxForMatch(table.state.matchId)
    if (delivered.status === 'ok') eq([delivered.value[0]!.deliveredAt, delivered.value[0]!.deliveryAttempts], [777, 1])
    eq(ctx.store.listPendingOutbox(10), { status: 'ok', value: [] })
    const unseen = ctx.store.findUnseenResults(table.state.playerOrder[0]!)
    ok(unseen.status === 'ok' && unseen.value.length === 1, 'the delivery of the outbox does not mark the result as seen')
    throwsStore(() => ctx.store.listPendingOutbox(0), 'invalid-argument', 'limit')
  })

  // Анулиране: атомарно, участниците от таблицата им (не от snapshot-а), идемпотентно.
  await withCtx((ctx) => {
    const table = new Table(4, 121)
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    ctx.fault.inject(isSql(/^INSERT INTO domino_outbox/, 'run'), sqliteError(E_IOERR_WRITE))
    mustFail(ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 9 }), 'io-error', 'not-written', 'fault at the cancel event')
    eq(snapshotRow(ctx.raw, table.state.matchId).match_status, 'in-progress', 'status rolled back with the failed event')
    eq(count(ctx.raw, 'domino_outbox'), 0)
    const cancelled = ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 123456, detail: 'checksum-mismatch' }) as Loose
    eq([cancelled.status, cancelled.participants, cancelled.verifiedAfterUnknown], ['cancelled', table.state.playerOrder, false])
    const stored = snapshotRow(ctx.raw, table.state.matchId)
    eq([stored.match_status, stored.cancelled_at_ms, stored.revision], ['cancelled', 123456, table.revision])
    eq(stored.snapshot_sha256, sha256(stored.snapshot_json), 'the snapshot text and its checksum are untouched')
    const events = ctx.store.getOutboxForMatch(table.state.matchId)
    if (events.status === 'ok') {
      eq(events.value.length, 1)
      const event = events.value[0]!
      eq([event.eventType, event.idempotencyKey], ['match-cancelled', `domino:match-cancelled:${table.state.matchId}`])
      const payload = event.payload as Loose
      eq([payload.reason, payload.detail, payload.cancelledAt, payload.initialPlayerCount], ['unrecoverable', 'checksum-mismatch', 123456, 4])
      eq(payload.participants.map((item: Loose) => item.profileId), table.state.playerOrder)
    }
    for (const id of table.state.playerOrder) eq(ctx.store.findActiveMatchForProfile(id), { status: 'ok', value: null }, `${id} is free after the cancellation`)
    eq(ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 5 }), { status: 'already-cancelled', matchId: table.state.matchId })
    eq(count(ctx.raw, 'domino_outbox'), 1, 'cancellation is idempotent')
    mustFail(ctx.store.saveTransition(candidateOf(table)), 'match-closed', 'not-written', 'a cancelled match accepts no transitions')
    eq(mustFail(ctx.store.cancelMatch({ matchId: 'missing', reason: 'unrecoverable', at: 5 }), 'match-not-found', 'not-written', 'unknown match').retryable, false)
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_snapshots SET match_status = 'in-progress', cancelled_at_ms = NULL WHERE match_id = ?").run(table.state.matchId), 'a cancelled match cannot be revived')
    throwsStore(() => ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'admin' as never, at: 1 }), 'invalid-argument', 'only the approved reason')
    throwsStore(() => ctx.store.cancelMatch({ matchId: table.state.matchId, reason: 'unrecoverable', at: 1, detail: 'Bad Detail' }), 'invalid-argument', 'detail pattern')
    const audit = ctx.store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok && audit.value.cancelled === 1, 'audit')
  })
})

// ── [10] Краен резултат и анулиране при повреден snapshot ──────────────────

await check('[10] резултатът е четим при повреден snapshot; анулиране само на незавършен мач; политика за невъзстановим мач', async () => {
  await withCtx((ctx) => {
    const table = new Table(2, 130, { targetScore: 15, matchId: 'fin' })
    mustCommit(createOf(ctx, table), 'create')
    playAndSave(ctx, table)
    const row = snapshotRow(ctx.raw, 'fin')
    ctx.raw.exec('DROP TRIGGER trg_domino_snapshots_terminal_immutable')
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = '{\"garbage\":true}' WHERE match_id = 'fin'").run()
    const load = ctx.store.loadMatch('fin') as Loose
    eq([load.status, load.reason], ['rejected', 'checksum-mismatch'])
    const result = table.state.result!
    eq(ctx.store.getMatchResult('fin'), { status: 'ok', value: { matchId: 'fin', winnerProfileId: result.winnerId, reason: result.reason, winnerControlledByBot: result.winnerControlledByBot, initialPlayerCount: 2, finalRevision: table.revision, finishedAt: table.state.updatedAt } }, 'the financial result does not depend on the snapshot')
    const participants = ctx.store.listParticipants('fin')
    ok(participants.status === 'ok' && participants.value.length === 2 && participants.value.every((item) => item.finalScore === table.state.scores[item.profileId]))
    eq((ctx.store.findUnseenResults(table.state.playerOrder[0]!) as Loose).value.length, 1, 'the unseen result is discoverable')
    const outbox = ctx.store.getOutboxForMatch('fin')
    ok(outbox.status === 'ok' && outbox.value.length === 1)
    // Анулирането на приключил мач е отказано дори при нечетим snapshot.
    mustFail(ctx.store.cancelMatch({ matchId: 'fin', reason: 'unrecoverable', at: 1 }), 'result-fixed', 'not-written', 'cancel of a finished match with an unreadable snapshot')
    ctx.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(row.snapshot_json, 'fin')
  })

  await withCtx((ctx) => {
    // Незавършен мач с повреден snapshot: анулира се без да се чете игровото състояние; участниците са от таблицата им.
    const table = new Table(4, 131, { matchId: 'dead' })
    mustCommit(createOf(ctx, table), 'create')
    mustCommit(stepAndSave(ctx, table), 'step')
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = 'not json at all' WHERE match_id = 'dead'").run()
    const load = ctx.store.loadMatch('dead')
    ok(isDominoLoadProvenUnrecoverable(load), 'proven unrecoverable')
    const cancelled = ctx.store.cancelMatch({ matchId: 'dead', reason: 'unrecoverable', at: 4242, detail: 'snapshot-corrupted' }) as Loose
    eq([cancelled.status, cancelled.participants], ['cancelled', table.state.playerOrder])
    eq(allCounts(ctx.raw), [1, 1, 4, 0, 1])
    for (const id of table.state.playerOrder) eq(ctx.store.findActiveMatchForProfile(id), { status: 'ok', value: null })
  })

  // Вече фиксиран резултат: не се анулира (непоследователен ред: статус „in-progress“, но има ред с резултат / snapshot с краен резултат).
  await withCtx((ctx) => {
    const table = new Table(2, 132, { matchId: 'odd1', targetScore: 15, playerIds: ['o1', 'o2'] })
    mustCommit(createOf(ctx, table), 'create')
    ctx.raw.prepare("INSERT INTO domino_match_results (match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms) VALUES ('odd1', 'o1', 'target', 0, 2, 1, 1)").run()
    eq(mustFail(ctx.store.cancelMatch({ matchId: 'odd1', reason: 'unrecoverable', at: 1 }), 'result-fixed', 'not-written', 'a result row exists').retryable, false)
    eq(snapshotRow(ctx.raw, 'odd1').match_status, 'in-progress', 'nothing changed')

    const other = new Table(2, 133, { matchId: 'odd2', targetScore: 15, playerIds: ['p1', 'p2'] })
    mustCommit(createOf(ctx, other), 'create')
    const finishing = new Table(2, 133, { matchId: 'odd2', targetScore: 15, playerIds: ['p1', 'p2'] })
    finishing.until(() => false)
    ok(finishing.state.phase === 'finished')
    const text = serializeDominoMatchSnapshot({ revision: finishing.revision, savedAt: finishing.state.updatedAt, state: finishing.state })
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, revision = ? WHERE match_id = 'odd2'").run(text, sha256(text), finishing.revision)
    eq(mustFail(ctx.store.cancelMatch({ matchId: 'odd2', reason: 'unrecoverable', at: 1 }), 'result-fixed', 'not-written', 'the snapshot already carries a final result').retryable, false)
  })

  // Политиката за „доказано невъзстановим“.
  const table = (status: DominoLoadResult['status'], extra: Loose): DominoLoadResult => ({ status, matchId: 'm', ...extra }) as DominoLoadResult
  eq(isDominoLoadProvenUnrecoverable(table('rejected', { category: 'corrupted', reason: 'invalid-json', rejection: null })), true)
  eq(isDominoLoadProvenUnrecoverable(table('rejected', { category: 'corrupted', reason: 'checksum-mismatch', rejection: null })), true)
  eq(isDominoLoadProvenUnrecoverable(table('rejected', { category: 'corrupted', reason: 'status-mismatch', rejection: null })), true)
  eq(isDominoLoadProvenUnrecoverable(table('rejected', { category: 'newer-version', reason: 'unsupported-version', rejection: null })), false)
  eq(isDominoLoadProvenUnrecoverable(table('unavailable', { reason: 'busy', retryable: true })), false)
  eq(isDominoLoadProvenUnrecoverable(table('not-found', {})), false)
  eq(isDominoLoadProvenUnrecoverable(table('loaded', {})), false)
})

// ── [11] result_seen_at ────────────────────────────────────────────────────

await check('[11] result_seen_at: откриване по профил, затваряне, независимост от outbox, преживява повторно отваряне', async () => {
  await withCtx((ctx) => {
    const a = new Table(4, 140, { matchId: 'ra', playerIds: ['a1', 'a2', 'a3', 'a4'], targetScore: 40 })
    mustCommit(createOf(ctx, a), 'a')
    playAndSave(ctx, a, (state) => state.phase === 'round-active' && state.timing?.kind === 'turn')
    a.apply({ kind: 'leave', playerId: 'a4', at: a.state.updatedAt + 5 })
    mustCommit(ctx.store.saveTransition(candidateOf(a)), 'a4 leaves')
    playAndSave(ctx, a)
    eq(a.state.phase, 'finished')
    const result = a.state.result!
    // Играчите без право (напуснал) нямат резултат за гледане; останалите — имат.
    const participants = ctx.store.listParticipants('ra')
    ok(participants.status === 'ok')
    if (participants.status === 'ok') {
      eq(participants.value.map((item) => [item.profileId, item.resultDue]), [['a1', true], ['a2', true], ['a3', true], ['a4', false]])
      eq(participants.value.every((item) => !item.committed), true)
    }
    const dueIds = ['a1', 'a2', 'a3']
    for (const id of dueIds) {
      const unseen = ctx.store.findUnseenResults(id)
      ok(unseen.status === 'ok' && unseen.value.length === 1, `${id} has one unseen result`)
      if (unseen.status === 'ok') eq([unseen.value[0]!.matchId, unseen.value[0]!.result.winnerProfileId, unseen.value[0]!.participant.resultSeenAt], ['ra', result.winnerId, null])
    }
    eq((ctx.store.findUnseenResults('a4') as Loose).value, [], 'a player who left has no result to see')
    eq(ctx.store.markResultSeen('ra', 'a4', 10), { status: 'done', value: 'not-due' })
    eq(ctx.store.markResultSeen('ra', 'nobody', 10), { status: 'done', value: 'not-found' })
    eq(ctx.store.markResultSeen('zz', 'a1', 10), { status: 'done', value: 'not-found' })
    // Без връзка, браузър или време: резултатът е на профила; повторно отваряне на базата не го губи.
    ctx.reopen()
    eq((ctx.store.findUnseenResults('a1') as Loose).value.length, 1, 'survives a restart')
    // Потвърждението на outbox НЕ затваря резултата.
    const pending = ctx.store.listPendingOutbox(10)
    if (pending.status === 'ok') for (const event of pending.value) eq(ctx.store.markOutboxDelivered(event.outboxId, 50), { status: 'done', value: 'delivered' })
    eq((ctx.store.findUnseenResults('a1') as Loose).value.length, 1, 'outbox delivery does not close the result')
    // Изричното затваряне: идемпотентно, само на този профил.
    eq(ctx.store.markResultSeen('ra', 'a1', 1234), { status: 'done', value: 'marked' })
    eq(ctx.store.markResultSeen('ra', 'a1', 9999), { status: 'done', value: 'already-seen' })
    eq((ctx.store.findUnseenResults('a1') as Loose).value, [])
    eq((ctx.store.findUnseenResults('a2') as Loose).value.length, 1, 'other participants are unaffected')
    const seen = ctx.store.listParticipants('ra')
    if (seen.status === 'ok') eq(seen.value.find((item) => item.profileId === 'a1')!.resultSeenAt, 1234)
    // Резултати от няколко мача, по ред на края.
    const b = new Table(2, 141, { matchId: 'rb', playerIds: ['a2', 'b2'], targetScore: 15, start: a.state.updatedAt + 5000 })
    mustCommit(createOf(ctx, b), 'b with a profile that has an unseen result')
    playAndSave(ctx, b)
    const both = ctx.store.findUnseenResults('a2') as Loose
    eq(both.value.map((item: Loose) => item.matchId), ['ra', 'rb'])
    // Изискванията за аргументите.
    throwsStore(() => ctx.store.markResultSeen('', 'a1', 1), 'invalid-argument', 'empty match id')
    throwsStore(() => ctx.store.markResultSeen('ra', 'a1', -1), 'invalid-argument', 'negative time')
    // Идемпотентност след неясен запис: повторението дава already-seen.
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const unknown = ctx.store.markResultSeen('ra', 'a2', 2000)
    mustFail(unknown, 'io-error', 'unknown', 'unclear COMMIT of an idempotent action')
    eq(ctx.store.markResultSeen('ra', 'a2', 2001), { status: 'done', value: 'already-seen' }, 'the retry is harmless')
    const closedByA2 = ctx.store.listParticipants('ra') as Loose
    eq(closedByA2.value.find((item: Loose) => item.profileId === 'a2').resultSeenAt, 2000)
  })
})

// ── [12] Възстановяване по мач ─────────────────────────────────────────────

await check('[12] възстановяване по мач: повреда на един мач не пречи на останалите; ревизия +1; без повторна компенсация; часовник назад', async () => {
  await withCtx((ctx) => {
    const tables: Table[] = []
    for (let index = 0; index < 5; index += 1) {
      const table = new Table(index % 2 === 0 ? 2 : 4, 150 + index, { matchId: `rm-${index}`, playerIds: index % 2 === 0 ? [`p${index}a`, `p${index}b`] : [`p${index}a`, `p${index}b`, `p${index}c`, `p${index}d`] })
      mustCommit(createOf(ctx, table), `create ${index}`)
      playAndSave(ctx, table, () => table.transitions >= 6 + index)
      tables.push(table)
    }
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    // rm-1: повреден текст; rm-2: по-нова версия; rm-3: четим, но с грешна сума; rm-4: недостъпен при четене.
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = '{}' WHERE match_id = 'rm-1'").run()
    { // истински запис от по-нова версия: текстът е версия 2 със сума, която му съвпада, и колоната е 2
      const row = ctx.raw.prepare("SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = 'rm-2'").get() as { snapshot_json: string }
      const newer = row.snapshot_json.replace('"version":1', '"version":2')
      ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = 'rm-2'").run(newer, sha256(newer))
    }
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = 'rm-3'").run('f'.repeat(64))
    ctx.reopen()
    // Редът на четене е по match_id: петото четене е на rm-4.
    let reads = 0
    ctx.fault.inject((call) => call.kind === 'get' && SNAPSHOT_SELECT.test(call.sql) && ++reads === 5, sqliteError(E_IOERR_WRITE))
    const active = ctx.store.loadActiveMatches()
    ok(active.status === 'ok')
    if (active.status !== 'ok') return
    const byId = new Map(active.results.map((item) => [item.matchId, item]))
    eq(active.results.length, 5, 'every in-progress match is reported')
    eq(byId.get('rm-0')!.status, 'loaded')
    eq([byId.get('rm-1')!.status, (byId.get('rm-1') as Loose).category], ['rejected', 'corrupted'])
    eq([byId.get('rm-2')!.status, (byId.get('rm-2') as Loose).category], ['rejected', 'newer-version'])
    eq([byId.get('rm-3')!.status, (byId.get('rm-3') as Loose).reason], ['rejected', 'checksum-mismatch'])
    eq([byId.get('rm-4')!.status, (byId.get('rm-4') as Loose).retryable], ['unavailable', true])
    eq(active.results.filter(isDominoLoadProvenUnrecoverable).map((item) => item.matchId), ['rm-1', 'rm-3'], 'only proven corruption is a ground for cancellation')
    // Здравите се възстановяват, а повредените не ги блокират.
    const good = loaded(byId.get('rm-0')!, 'rm-0')
    const recoveryAt = good.snapshot.savedAt + 7 * MINUTE
    const candidate = prepareDominoRecoveryCandidate(good, recoveryAt)
    ok(candidate.status === 'ready')
    if (candidate.status !== 'ready') return
    eq([candidate.input.snapshot.revision, candidate.input.expectedRevision, candidate.input.snapshot.savedAt, candidate.input.snapshot.stoppedAt], [good.revision + 1, good.revision, recoveryAt, null])
    eq(candidate.restore.anchor, 'saved-at')
    eq(candidate.restore.shiftMs, 7 * MINUTE)
    ctx.fault.clear()
    const written = mustCommit(ctx.store.saveTransition(candidate.input), 'recovery write')
    eq(written.revision, good.revision + 1)
    const reloaded = loaded(ctx.store.loadMatch('rm-0'), 'reload')
    eq(JSON.stringify(reloaded.snapshot.state), JSON.stringify(shiftDominoMatchTime(good.snapshot.state, 7 * MINUTE)), 'times shifted, nothing else changed')
    eq([reloaded.snapshot.savedAt, reloaded.snapshot.stoppedAt], [recoveryAt, null])
    // Компенсацията не може да се приложи повторно.
    mustFail(ctx.store.saveTransition(candidate.input), 'revision-conflict', 'not-written', 'the same recovery candidate again')
    const second = prepareDominoRecoveryCandidate(reloaded, recoveryAt + 3 * MINUTE)
    ok(second.status === 'ready')
    if (second.status === 'ready') {
      eq(second.restore.shiftMs, 3 * MINUTE, 'the next recovery starts from the NEW savedAt — the first downtime is not compensated twice')
      eq(second.input.snapshot.revision, good.revision + 2)
      mustCommit(ctx.store.saveTransition(second.input), 'second recovery')
    }
    // Часовникът е върнат назад: оставащото игрово време се запазва.
    const clockBack = loaded(ctx.store.loadMatch('rm-0'), 'for the clock-back case')
    const backAt = clockBack.snapshot.savedAt - HOUR
    const back = prepareDominoRecoveryCandidate(clockBack, backAt)
    ok(back.status === 'ready')
    if (back.status === 'ready') {
      eq([back.restore.shiftMs, back.restore.clockRegressionMs, back.restore.downtimeMs], [-HOUR, HOUR, 0])
      eq(back.input.snapshot.savedAt, backAt)
      mustCommit(ctx.store.saveTransition(back.input), 'clock-back write is accepted (no monotonic constraint on savedAt)')
      const due = (state: DominoMatchState): number => (state.timing === null ? 0 : ('deadlineAt' in state.timing ? state.timing.deadlineAt : state.timing.endsAt)) - state.updatedAt
      eq(due(back.input.snapshot.state), due(clockBack.snapshot.state), 'the remaining game time is preserved')
    }
    // Приключен мач не се възстановява.
    const finishedTable = new Table(2, 160, { matchId: 'rm-fin', playerIds: ['f1', 'f2'], targetScore: 15 })
    mustCommit(createOf(ctx, finishedTable), 'fin')
    playAndSave(ctx, finishedTable)
    eq(prepareDominoRecoveryCandidate(loaded(ctx.store.loadMatch('rm-fin'), 'fin'), finishedTable.state.updatedAt + 1000), { status: 'rejected', reason: 'not-in-progress' })
    eq(prepareDominoRecoveryCandidate(good, Number.NaN as never), { status: 'rejected', reason: 'invalid-recovery-time' })
    // Анулиране на доказано повредените (rm-1, rm-3) не засяга останалите.
    for (const id of ['rm-1', 'rm-3']) eq((ctx.store.cancelMatch({ matchId: id, reason: 'unrecoverable', at: 99, detail: 'proven-corruption' }) as Loose).status, 'cancelled')
    eq(snapshotRow(ctx.raw, 'rm-2').match_status, 'in-progress', 'the newer-version match stays untouched')
    eq(snapshotRow(ctx.raw, 'rm-4').match_status, 'in-progress', 'the unavailable match stays untouched')
    eq((ctx.store.loadActiveMatches() as Loose).results.map((item: Loose) => item.matchId), ['rm-0', 'rm-2', 'rm-4'])
  })
})

// ── [13] stoppedAt ──────────────────────────────────────────────────────────

await check('[13] stoppedAt: без промяна на ревизията и savedAt; контролната сума се обновява атомарно; идемпотентност; пакет', async () => {
  await withCtx((ctx) => {
    const tables: Table[] = []
    for (let index = 0; index < 4; index += 1) {
      const table = new Table(2, 170 + index, { matchId: `st-${index}`, playerIds: [`s${index}a`, `s${index}b`], targetScore: index === 3 ? 15 : 40 })
      mustCommit(createOf(ctx, table), `create ${index}`)
      playAndSave(ctx, table, () => table.transitions >= 5)
      tables.push(table)
    }
    const before = tables.map((table) => snapshotRow(ctx.raw, table.state.matchId))
    const stopAt = Math.max(...tables.map((table) => table.state.updatedAt)) + 40
    const entries = tables.slice(0, 3).map((table) => ({ matchId: table.state.matchId, expectedRevision: table.revision }))
    const done = ctx.store.markStopped(entries, stopAt) as Loose
    eq([done.status, done.entries.map((entry: Loose) => entry.status)], ['done', ['marked', 'marked', 'marked']])
    for (const [index, table] of tables.slice(0, 3).entries()) {
      const row = snapshotRow(ctx.raw, table.state.matchId)
      const snapshot = JSON.parse(row.snapshot_json)
      eq([row.revision, snapshot.revision, snapshot.savedAt, snapshot.stoppedAt], [before[index].revision, before[index].revision, table.state.updatedAt, stopAt], 'revision and savedAt are unchanged')
      eq(row.snapshot_sha256, sha256(row.snapshot_json), 'the checksum is refreshed together with the text')
      ok(row.snapshot_sha256 !== before[index].snapshot_sha256, 'the checksum changed')
      eq(JSON.stringify(snapshot.state), JSON.stringify(table.state), 'the game state is untouched')
      const load = loaded(ctx.store.loadMatch(table.state.matchId), 'load')
      eq(load.snapshot.stoppedAt, stopAt)
      eq(restoreDominoSnapshotTime(load.snapshot, stopAt + 5000).status === 'restored' && (restoreDominoSnapshotTime(load.snapshot, stopAt + 5000) as Loose).anchor, 'stopped-at')
      eq(done.entries[index].sha256, row.snapshot_sha256)
    }
    eq(snapshotRow(ctx.raw, tables[3]!.state.matchId).snapshot_sha256, before[3].snapshot_sha256, 'a match that was not listed is untouched')
    // Идемпотентност и по-късно време.
    const again = ctx.store.markStopped(entries, stopAt) as Loose
    eq(again.entries.map((entry: Loose) => entry.status), ['already-marked', 'already-marked', 'already-marked'])
    const later = ctx.store.markStopped(entries.slice(0, 1), stopAt + 100) as Loose
    eq(later.entries.map((entry: Loose) => entry.status), ['marked'], 'a later stop time updates the marker')
    // Състояния на записите.
    const mixed = ctx.store.markStopped([
      { matchId: 'st-0', expectedRevision: tables[0]!.revision + 3 },
      { matchId: 'missing', expectedRevision: 1 },
      { matchId: 'st-3', expectedRevision: tables[3]!.revision },
    ], stopAt + 200) as Loose
    eq(mixed.entries.map((entry: Loose) => entry.status), ['revision-conflict', 'not-found', 'marked'], 'per-entry statuses; the rest of the batch is applied')
    const early = ctx.store.markStopped([{ matchId: 'st-1', expectedRevision: tables[1]!.revision }], 1) as Loose
    eq(early.entries.map((entry: Loose) => entry.status), ['already-marked'], 'an earlier time never lowers the marker')
    const tooEarly = ctx.store.markStopped([{ matchId: 'st-2', expectedRevision: tables[2]!.revision }], 1) as Loose
    eq(tooEarly.entries.map((entry: Loose) => entry.status), ['already-marked'])
    // stoppedAt преди savedAt на мач без маркер.
    const fresh = new Table(2, 174, { matchId: 'st-fresh', playerIds: ['sf1', 'sf2'] })
    mustCommit(createOf(ctx, fresh), 'fresh')
    eq((ctx.store.markStopped([{ matchId: 'st-fresh', expectedRevision: 1 }], fresh.state.updatedAt - 1) as Loose).entries[0].status, 'invalid-time')
    // Нечетим ред не пречи на останалите; приключен — closed.
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = '{\"x\":1}' WHERE match_id = 'st-fresh'").run()
    const batch = ctx.store.markStopped([{ matchId: 'st-fresh', expectedRevision: 1 }, { matchId: 'st-2', expectedRevision: tables[2]!.revision }], stopAt + 900) as Loose
    eq(batch.entries.map((entry: Loose) => entry.status), ['unreadable', 'marked'])
    playAndSave(ctx, tables[3]!)
    eq((ctx.store.markStopped([{ matchId: 'st-3', expectedRevision: tables[3]!.revision }], stopAt + 5000) as Loose).entries[0].status, 'closed')
    // Атомарност на пакета: грешка при втория запис → никой не е маркиран.
    const t4 = new Table(2, 175, { matchId: 'st-a', playerIds: ['sa1', 'sa2'] })
    const t5 = new Table(2, 176, { matchId: 'st-b', playerIds: ['sb1', 'sb2'] })
    mustCommit(createOf(ctx, t4), 'a')
    mustCommit(createOf(ctx, t5), 'b')
    const shaA = snapshotRow(ctx.raw, 'st-a').snapshot_sha256
    const shaB = snapshotRow(ctx.raw, 'st-b').snapshot_sha256
    let updates = 0
    ctx.fault.inject((call) => call.kind === 'run' && /^UPDATE domino_match_snapshots SET snapshot_json/.test(call.sql) && ++updates === 2, sqliteError(E_IOERR_WRITE))
    mustFail(ctx.store.markStopped([{ matchId: 'st-a', expectedRevision: 1 }, { matchId: 'st-b', expectedRevision: 1 }], t5.state.updatedAt + 10), 'io-error', 'not-written', 'fault at the second update')
    eq([snapshotRow(ctx.raw, 'st-a').snapshot_sha256, snapshotRow(ctx.raw, 'st-b').snapshot_sha256], [shaA, shaB], 'the whole batch is rolled back')
    // Следващ преход изчиства маркера (нов snapshot без stoppedAt) с ревизия +1.
    const marked = ctx.store.markStopped([{ matchId: 'st-a', expectedRevision: 1 }], t4.state.updatedAt + 20) as Loose
    eq(marked.entries[0].status, 'marked')
    mustCommit(stepAndSave(ctx, t4), 'the next transition')
    eq(JSON.parse(snapshotRow(ctx.raw, 'st-a').snapshot_json).stoppedAt, null)
    throwsStore(() => ctx.store.markStopped([{ matchId: 'st-a', expectedRevision: 0 }], 5), 'invalid-argument', 'revision ≥ 1')
    throwsStore(() => ctx.store.markStopped([], -1), 'invalid-argument', 'negative time')
    eq((ctx.store.markStopped([], 5) as Loose).entries, [], 'an empty batch is a no-op')
  })
})

// ── [14] Данни на масата ───────────────────────────────────────────────────

await check('[14] данни на масата: трайно извън snapshot-а, четими при повреден snapshot, непроменими', async () => {
  await withCtx((ctx) => {
    const table = new Table(4, 180, { matchId: 'tb', turnSeconds: 20 })
    const record = tableRecordFor(table.state, 'tbl-x', { entryFee: 1200, creatorProfileId: 'cid', settings: { access: 'locked', voice: true, note: null, level: 3 } })
    mustCommit(ctx.store.createMatch({ snapshot: { revision: 1, savedAt: table.state.updatedAt, state: table.state }, table: record }), 'create')
    const stored = ctx.store.getTableRecord('tb')
    eq(stored, { status: 'ok', value: { ...record, settings: { access: 'locked', level: 3, note: null, voice: true } } })
    ctx.raw.exec('PRAGMA ignore_check_constraints = ON')
    ctx.raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = 'garbage' WHERE match_id = 'tb'").run()
    eq(ctx.store.getTableRecord('tb'), stored, 'the table record does not depend on the snapshot')
    throwsSql(() => ctx.raw.prepare("UPDATE domino_match_tables SET table_id = 'other' WHERE match_id = 'tb'").run(), 'immutable')
    eq(ctx.store.getTableRecord('absent'), { status: 'ok', value: null })
    const cancelled = ctx.store.cancelMatch({ matchId: 'tb', reason: 'unrecoverable', at: 1 }) as Loose
    eq(cancelled.status, 'cancelled')
    eq(ctx.store.getTableRecord('tb'), stored, 'the record survives the cancellation (entry fee reference stays)')
  })
})

// ── [15] Ефекти в същата транзакция (модел на финансите) ───────────────────

await check('[15] ефекти в същата транзакция: атомарна удръжка при старт, изплащане при край и връщане при анулиране — точно веднъж', async () => {
  await withCtx((ctx) => {
    addTestEconomy(ctx.raw, { e1: 1000, e2: 1000, e3: 1000, e4: 400 })
    // Старт: удръжките и мачът са едно; недостатъчен баланс на последния играч → нищо.
    const poor = new Table(4, 190, { matchId: 'eco-poor', playerIds: ['e1', 'e2', 'e3', 'e4'] })
    mustFail(createOf(ctx, poor, 'tbl-poor', [debitEntries]), 'effect-failed', 'not-written', 'insufficient balance of the last participant')
    eq([coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2'), coinsOf(ctx.raw, 'e3'), coinsOf(ctx.raw, 'e4')], [1000, 1000, 1000, 400], 'no coin moved')
    eq([allCounts(ctx.raw), count(ctx.raw, 'test_ledger')], [[0, 0, 0, 0, 0], 0])
    // Успешен старт.
    const good = new Table(2, 191, { matchId: 'eco-1', playerIds: ['e1', 'e2'], targetScore: 15 })
    mustCommit(createOf(ctx, good, 'tbl-1', [debitEntries]), 'start with the debit')
    eq([coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2'), count(ctx.raw, 'test_ledger')], [500, 500, 2])
    // Край: изплащане в същата транзакция; неясен COMMIT не удвоява изплащането.
    for (;;) {
      good.apply(calm(good.state, good.rng()))
      if (good.state.phase === 'finished') break
      mustCommit(ctx.store.saveTransition(candidateOf(good)), 'step')
    }
    const winner = good.state.result!.winnerId
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const finish = mustCommit(ctx.store.saveTransition({ ...candidateOf(good), effects: [payWinner] }), 'finish with the payout')
    eq(finish.verifiedAfterUnknown, true)
    eq(coinsOf(ctx.raw, winner), 500 + 1000, 'paid exactly once')
    eq(rowsOf(ctx.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = 'eco-1' AND entry_type = 'winner_payout'")[0].n, 1)
    mustFail(ctx.store.saveTransition({ ...candidateOf(good), effects: [payWinner] }), 'match-closed', 'not-written', 'no second payout')
    eq(rowsOf(ctx.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = 'eco-1' AND entry_type = 'winner_payout'")[0].n, 1)
    // Грешка в изплащането при край → мачът НЕ става приключен (всичко или нищо).
    const bad = new Table(2, 192, { matchId: 'eco-2', playerIds: ['e3', 'e4'], targetScore: 15 })
    ctx.raw.prepare("UPDATE test_wallet SET coins = 1000 WHERE profile_id = 'e4'").run()
    mustCommit(createOf(ctx, bad, 'tbl-2', [debitEntries]), 'second match')
    for (;;) {
      bad.apply(calm(bad.state, bad.rng()))
      if (bad.state.phase === 'finished') break
      mustCommit(ctx.store.saveTransition(candidateOf(bad)), 'step')
    }
    mustFail(ctx.store.saveTransition({ ...candidateOf(bad), effects: [() => { throw new Error('payout failed') }] }), 'effect-failed', 'not-written', 'payout failure')
    eq(snapshotRow(ctx.raw, 'eco-2').match_status, 'in-progress', 'the result is not fixed without the payout')
    eq(count(ctx.raw, 'domino_match_results'), 1, 'only the first match has a result')
    mustCommit(ctx.store.saveTransition({ ...candidateOf(bad), effects: [payWinner] }), 'the retry pays')
    // Анулиране: връщане на реално удържаното точно веднъж.
    const third = new Table(2, 193, { matchId: 'eco-3', playerIds: ['e1', 'e2'] })
    mustCommit(createOf(ctx, third, 'tbl-3', [debitEntries]), 'third match')
    const afterDebit = [coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2')]
    const cancel1 = ctx.store.cancelMatch({ matchId: 'eco-3', reason: 'unrecoverable', at: 5, effects: [refundEntries] }) as Loose
    eq(cancel1.status, 'cancelled')
    eq([coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2')], [afterDebit[0]! + 500, afterDebit[1]! + 500], 'the real entries are returned')
    eq(ctx.store.cancelMatch({ matchId: 'eco-3', reason: 'unrecoverable', at: 6, effects: [refundEntries] }), { status: 'already-cancelled', matchId: 'eco-3' })
    eq([coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2')], [afterDebit[0]! + 500, afterDebit[1]! + 500], 'a repeated cancellation refunds nothing again')
    eq(rowsOf(ctx.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = 'eco-3' AND entry_type = 'entry_refund'")[0].n, 2)
    // Неясен COMMIT на анулирането → пак точно веднъж.
    const fourth = new Table(2, 194, { matchId: 'eco-4', playerIds: ['e1', 'e2'] })
    mustCommit(createOf(ctx, fourth, 'tbl-4', [debitEntries]), 'fourth match')
    const before = [coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2')]
    ctx.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    eq((ctx.store.cancelMatch({ matchId: 'eco-4', reason: 'unrecoverable', at: 7, effects: [refundEntries] }) as Loose).verifiedAfterUnknown, true)
    eq([coinsOf(ctx.raw, 'e1'), coinsOf(ctx.raw, 'e2')], [before[0]! + 500, before[1]! + 500])
    // Вече фиксиран резултат не може да бъде превърнат в анулиран мач, дори с ефект за връщане.
    mustFail(ctx.store.cancelMatch({ matchId: 'eco-1', reason: 'unrecoverable', at: 8, effects: [refundEntries] }), 'result-fixed', 'not-written', 'cancel of a paid match')
    eq(rowsOf(ctx.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = 'eco-1' AND entry_type = 'entry_refund'")[0].n, 0, 'a finished match is never refunded')
    // Контекстът на ефектите.
    const contexts: Loose[] = []
    const watcher: DominoStoreEffect = (_tx, context) => { contexts.push({ kind: context.kind, revision: context.revision, hasResult: context.result !== null }) }
    const fifth = new Table(2, 195, { matchId: 'eco-5', playerIds: ['x1', 'x2'], targetScore: 15 })
    mustCommit(createOf(ctx, fifth, 'tbl-5', [watcher]), 'fifth')
    mustCommit(ctx.store.saveTransition({ ...(fifth.apply(calm(fifth.state, 0.2)), candidateOf(fifth)), effects: [watcher] }), 'transition')
    for (;;) {
      fifth.apply(calm(fifth.state, fifth.rng()))
      const last = fifth.state.phase === 'finished'
      mustCommit(ctx.store.saveTransition({ ...candidateOf(fifth), effects: [watcher] }), 'step')
      if (last) break
    }
    eq(contexts[0], { kind: 'create', revision: 1, hasResult: false })
    eq(contexts[1], { kind: 'transition', revision: 2, hasResult: false })
    eq(contexts.at(-1), { kind: 'finish', revision: fifth.revision, hasResult: true })
  })
})

// ── [16] Симулации ──────────────────────────────────────────────────────────

type SimTally = { matches: number; transitions: number; restarts: number; stopped: number; saved: number; backward: number; forward: number; humanWins: number; botWins: number; lastRemaining: number; leaves: number }

/**
 * Два мача със същите семена и модел на действията: A — непрекъснат в паметта; B — през store-а: запис след ВСЕК преход, проверка на участниците
 * и четим snapshot след всеки запис; понякога „рестарт“ — маркер stoppedAt (при контролирано спиране), затваряне и отваряне на базата, четене,
 * компенсация на престоя, запис на ревизия +1. Решенията, ботовете, точките и крайният резултат са същите; ревизията е 1 + преходи + рестарти.
 */
function simulateStored(ctx: Ctx, n: 2 | 4, seed: number, tally: SimTally): void {
  const target = n === 2 ? 30 : 60
  const ids = idsFor(n)
  const matchId = `sim-${n}-${seed}`
  const a = new Table(n, seed, { targetScore: target, matchId })
  const b = new Table(n, seed, { targetScore: target, matchId })
  mustCommit(ctx.store.createMatch({ snapshot: { revision: 1, savedAt: b.state.updatedAt, state: b.state }, table: tableRecordFor(b.state, `tbl-${matchId}`, { creatorProfileId: ids[0]! }) }), `${matchId} create`)
  const rngA = makeRng(seed + 17)
  const rngB = makeRng(seed + 17)
  const restartRng = makeRng(seed + 99)
  let offset = 0
  let storeRevision = 1
  let restartsInMatch = 0
  let lastSavedAt = b.state.updatedAt
  for (let guard = 0; guard < 20_000 && a.state.phase !== 'finished'; guard += 1) {
    const rA = drawNumbers(rngA)
    const rB = drawNumbers(rngB)
    const actionA = decide(a.state, rA)
    let actionB = decide(b.state, rB)
    eq([actionB.kind, actionB.at, actionB.decision], [actionA.kind, actionA.at + offset, actionA.decision], `${matchId}: the same decision`)
    if (restartRng() < 0.04) {
      const at0 = b.state.updatedAt
      const stopAt = Math.max(at0 + Math.floor(restartRng() * (actionB.at - at0 + 1)), lastSavedAt)
      const mode = restartRng() < 0.5 ? 'stopped' : 'saved'
      const downtime = [SECOND, 30 * SECOND, 5 * MINUTE, HOUR, DAY][Math.floor(restartRng() * 5)]!
      const roll = restartRng()
      const correction = roll < 0.1 ? -HOUR : roll < 0.2 ? HOUR : 0
      const recoveryAt = stopAt + downtime + correction
      if (mode === 'stopped') {
        const marked = ctx.store.markStopped([{ matchId, expectedRevision: storeRevision }], stopAt) as Loose
        eq(marked.entries[0].status, 'marked', `${matchId}: stoppedAt marker`)
      }
      ctx.reopen()
      const active = ctx.store.loadActiveMatches()
      ok(active.status === 'ok')
      const mine = (active as Loose).results.find((item: Loose) => item.matchId === matchId)
      const load = loaded(mine, `${matchId} recovery load`)
      eq(load.revision, storeRevision)
      const prepared = prepareDominoRecoveryCandidate(load, recoveryAt)
      if (prepared.status !== 'ready') throw new Error(`${matchId}: ${JSON.stringify(prepared)}`)
      const anchorAt = mode === 'stopped' ? stopAt : lastSavedAt
      eq(prepared.restore.shiftMs, recoveryAt - anchorAt)
      mustCommit(ctx.store.saveTransition(prepared.input), `${matchId} recovery write`)
      storeRevision += 1
      restartsInMatch += 1
      lastSavedAt = recoveryAt
      b.state = prepared.restore.state
      offset += prepared.restore.shiftMs
      tally.restarts += 1
      tally[mode] += 1
      if (correction < 0) tally.backward += 1
      if (correction > 0) tally.forward += 1
      actionB = decide(b.state, rB)
      eq([actionB.kind, actionB.at, actionB.decision], [actionA.kind, actionA.at + offset, actionA.decision], `${matchId}: the same decision after the restart`)
    }
    if (actionA.kind === 'leave') tally.leaves += 1
    const eventsA = a.apply(actionA)
    const eventsB = b.apply(actionB)
    eq(eventsB.map((event) => event.type), eventsA.map((event) => event.type), 'the same events')
    storeRevision += 1
    const saved = ctx.store.saveTransition({ snapshot: { revision: storeRevision, savedAt: b.state.updatedAt, state: b.state }, expectedRevision: storeRevision - 1 })
    mustCommit(saved, `${matchId} save #${guard}`)
    lastSavedAt = b.state.updatedAt
    tally.transitions += 1
    // Прочетеното състояние е точно състоянието на двигателя; участниците следват статусите.
    if (guard % 3 === 0 || b.state.phase === 'finished') {
      const read = loaded(ctx.store.loadMatch(matchId), `${matchId} read`)
      eq(JSON.stringify(read.snapshot.state), JSON.stringify(b.state), `${matchId}: the stored state is the engine state`)
      eq(read.revision, storeRevision)
      const players = rowsOf(ctx.raw, 'SELECT profile_id, status, commitment FROM domino_match_players WHERE match_id = ? ORDER BY seat', matchId)
      eq(players.map((item) => [item.profile_id, item.status, item.commitment]), b.state.playerOrder.map((id) => [id, b.state.statuses[id], b.state.phase !== 'finished' && b.state.statuses[id] === 'active' ? 1 : 0]), `${matchId}: participants mirror the statuses`)
    }
  }
  eq(a.state.phase, 'finished', `${matchId}: finished`)
  eq(b.state.phase, 'finished')
  eq(b.state.result, a.state.result, 'the same final result')
  eq(b.state.scores, a.state.scores, 'the same points')
  eq(storeRevision, 1 + b.transitions + restartsInMatch, 'revision = 1 + transitions + recoveries')
  // Краен резултат, outbox и участници.
  const result = b.state.result!
  const stored = ctx.store.getMatchResult(matchId) as Loose
  eq([stored.value.winnerProfileId, stored.value.reason, stored.value.winnerControlledByBot, stored.value.finalRevision], [result.winnerId, result.reason, result.winnerControlledByBot, storeRevision])
  const events = rowsOf(ctx.raw, 'SELECT event_type FROM domino_outbox WHERE match_id = ?', matchId)
  eq(events.map((item) => item.event_type), ['match-finished'], `${matchId}: exactly one terminal event`)
  for (const id of ids) eq((ctx.store.findActiveMatchForProfile(id) as Loose).value, null, `${id} is free after ${matchId}`)
  const due = ids.filter((id) => b.state.statuses[id] === 'active')
  for (const id of due) {
    const unseen = (ctx.store.findUnseenResults(id) as Loose).value.filter((item: Loose) => item.matchId === matchId)
    eq(unseen.length, 1, `${id}: one unseen result`)
    eq(ctx.store.markResultSeen(matchId, id, b.state.updatedAt + 1), { status: 'done', value: 'marked' })
  }
  for (const id of ids) eq((ctx.store.findUnseenResults(id) as Loose).value.length, 0, `${id}: nothing unseen after closing`)
  if (result.reason === 'last-remaining') tally.lastRemaining += 1
  else if (result.winnerControlledByBot) tally.botWins += 1
  else tally.humanWins += 1
  tally.matches += 1
}

await check('[16] симулации: 200 мача (100 × 2, 100 × 4) със запис след всеки преход и рестарти с престой срещу непрекъснат мач', async () => {
  await withCtx((ctx) => {
    const tally: SimTally = { matches: 0, transitions: 0, restarts: 0, stopped: 0, saved: 0, backward: 0, forward: 0, humanWins: 0, botWins: 0, lastRemaining: 0, leaves: 0 }
    for (const n of [2, 4] as const) for (let index = 1; index <= 100; index += 1) simulateStored(ctx, n, 80_000 + n * 1000 + index, tally)
    console.log(`        ${tally.matches} мача; ${tally.transitions} прехода, всеки записан в SQLite; ${tally.restarts} рестарта (stoppedAt ${tally.stopped}, savedAt ${tally.saved}; часовник назад ${tally.backward}, напред ${tally.forward}); напускания ${tally.leaves}`)
    console.log(`        победи — човек ${tally.humanWins}, бот ${tally.botWins}, последен останал ${tally.lastRemaining}`)
    ok(tally.restarts > 150 && tally.stopped > 50 && tally.saved > 50 && tally.backward > 5 && tally.forward > 5, `coverage of restarts: ${JSON.stringify(tally)}`)
    ok(tally.humanWins > 20 && tally.botWins > 5 && tally.lastRemaining > 3, `coverage of results: ${JSON.stringify(tally)}`)
    const audit = ctx.store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok && audit.value.finished === 200 && audit.value.inProgress === 0, `audit: ${JSON.stringify(audit)}`)
    eq(count(ctx.raw, 'domino_outbox'), 200)
    eq(count(ctx.raw, 'domino_match_results'), 200)
  })
})

// ── [17] Повторно влизане, затворен store, два писача ──────────────────────

await check('[17] повторно влизане, затворен store, два писача върху един файл', async () => {
  await withCtx((ctx) => {
    const table = new Table(2, 200, { matchId: 're' })
    // Ефект, който вика store-а (повторно влизане) → ROLLBACK и използваем store.
    const reentrant: DominoStoreEffect = () => { ctx.store.createMatch({ snapshot: { revision: 1, savedAt: table.state.updatedAt, state: table.state }, table: tableRecordFor(table.state, 'x') }) }
    mustFail(createOf(ctx, table, 'tbl-re', [reentrant]), 'effect-failed', 'not-written', 're-entrant call')
    eq(allCounts(ctx.raw), [0, 0, 0, 0, 0])
    mustCommit(createOf(ctx, table, 'tbl-re'), 'the store is usable after the re-entrant attempt')
    // Два писача (две връзки) върху един файл: втората ревизия е отказана.
    const writerA = ctx.store
    const rival = createDominoMatchStoreForDatabase(new FaultDb(ctx.db.connect()), { failStop: (error) => { throw error } })
    table.apply(calm(table.state, 0.5))
    const candidate = candidateOf(table)
    const loadedByRival = loaded(rival.loadMatch('re'), 'rival load')
    eq(loadedByRival.revision, 1)
    mustCommit(writerA.saveTransition(candidate), 'writer A')
    mustFail(rival.saveTransition(candidate), 'revision-conflict', 'not-written', 'writer B with the same expected revision')
    eq(snapshotRow(ctx.raw, 're').revision, 2)
    // Участие от втория писач: уникалността се пази и между връзките.
    const clash = new Table(2, 201, { matchId: 'rc', playerIds: [table.state.playerOrder[0]!, 'zz'] })
    eq(mustFail(rival.createMatch({ snapshot: { revision: 1, savedAt: clash.state.updatedAt, state: clash.state }, table: tableRecordFor(clash.state, 'tbl-rc', { creatorProfileId: 'zz' }) }), 'participant-active-elsewhere', 'not-written', 'cross-connection uniqueness').profileIds, [table.state.playerOrder[0]!])
    rival.close()
    // Затворен store.
    writerA.close()
    throwsStore(() => writerA.loadMatch('re'), 'store-closed', 'closed store: load')
    throwsStore(() => writerA.saveTransition(candidate), 'store-closed', 'closed store: save')
    throwsStore(() => writerA.findActiveMatchForProfile('ann'), 'store-closed', 'closed store: lookup')
    writerA.close() // идемпотентно
  })
})

// ── [18] Измервания ─────────────────────────────────────────────────────────

await check('[18] измервания (локално, НЕ доказателство за VPS): цена на записа, четене, пакетно маркиране', async () => {
  await withCtx((ctx) => {
    const table = new Table(4, 210, { matchId: 'meas', targetScore: 120 })
    mustCommit(createOf(ctx, table), 'create')
    const times: number[] = []
    const sizes: number[] = []
    for (let step = 0; step < 300 && table.state.phase !== 'finished'; step += 1) {
      table.apply(calm(table.state, table.rng()))
      const started = performance.now()
      mustCommit(ctx.store.saveTransition(candidateOf(table)), 'step')
      times.push(performance.now() - started)
      sizes.push(ctx.store.getStatsForServer().lastBytes)
    }
    const pct = (values: number[], p: number): number => [...values].sort((x, y) => x - y)[Math.min(values.length - 1, Math.floor(values.length * p))]!
    console.log(`        запис на преход (WAL + FULL, ${times.length} прехода), ms: p50 ${pct(times, 0.5).toFixed(2)} / p95 ${pct(times, 0.95).toFixed(2)} / p99 ${pct(times, 0.99).toFixed(2)} / max ${Math.max(...times).toFixed(2)}; snapshot ≤ ${Math.max(...sizes)} байта`)
    ok(times.length > 100 && Math.max(...sizes) < 6000)
    const readStarted = performance.now()
    for (let i = 0; i < 200; i += 1) ctx.store.loadMatch('meas')
    console.log(`        четене и проверка (сума + валидатор), µs на мач: ${(((performance.now() - readStarted) / 200) * 1000).toFixed(0)}`)
  })
})

// ── [19] Изолация и документация ───────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

await check('[19] изолация: store-ът ползва само двигателя, snapshot модула и общите SQLite защити; не е свързан с runtime и сървъра; без production миграция; документацията', () => {
  const storeDir = resolve(__dirname, '../src/games/domino/store')
  eq(readdirSync(storeDir).sort(), ['dominoMatchStore.ts', 'dominoStoreRecovery.ts', 'dominoStoreSchema.ts', 'dominoStoreTypes.ts', 'index.ts'])
  eq(readdirSync(resolve(__dirname, '../src/games/domino')).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  const allowed = new Set(['../engine/index.js', '../persistence/index.js', '../../../db/sqliteTransactionGuard.js', '../../../db/sqliteBusyTimeout.js', '../../../diagnostics/sqliteErrorDiagnostics.js', 'node:crypto', 'node:perf_hooks', 'node:sqlite', 'node:util'])
  for (const file of readdirSync(storeDir)) {
    const source = readFileSync(join(storeDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => allowed.has(specifier) || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/\b(setTimeout|setInterval|setImmediate|Math\.random|process\.env|console\.|WebSocket|require\()/.test(code), `${file}: no timers, randomness, environment, logging or sockets`)
    ok(!/(Belot|Svara|Ludo|belot|svara|ludo)/.test(code), `${file}: no other game`)
    ok(!/runtime\//.test(code), `${file}: not tied to the runtime`)
    ok(!/\b(better-sqlite3|sqlite3)\b/.test(code), `${file}: only the built-in node:sqlite`)
  }
  ok(!/BEGIN\s+(DEFERRED|EXCLUSIVE)/i.test(stripComments(readFileSync(join(storeDir, 'dominoMatchStore.ts'), 'utf8'))), 'writes use BEGIN IMMEDIATE only')
  ok(/synchronous = FULL/.test(readFileSync(join(storeDir, 'dominoMatchStore.ts'), 'utf8')), 'durability is not reduced (synchronous = FULL)')
  ok(!/applyDominoStoreSchema|exec\(\s*DOMINO_STORE_SCHEMA_SQL/.test(readFileSync(join(storeDir, 'dominoMatchStore.ts'), 'utf8')), 'the store has no code path that applies the schema')
  const storeIndex = readFileSync(join(storeDir, 'index.ts'), 'utf8')
  ok(!/createDominoMatchStoreForDatabase/.test(stripComments(storeIndex)), 'the internal entry is not re-exported')
  // Нищо извън Домино не ползва store-а; runtime и persistence не го ползват; няма миграция.
  const srcDir = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  for (const file of walk(srcDir).filter((path) => path.endsWith('.ts'))) {
    const relative = file.slice(srcDir.length + 1).replace(/\\/g, '/')
    if (relative.startsWith('games/domino/store/')) continue
    // Етап 4Г: възстановяването при старт е единственият допустим потребител на store-а (структурни типове и чистите правила на 4Б); runtime не го ползва.
    if (relative.startsWith('games/domino/recovery/')) continue
    // Етап 4Д: контролираното спиране ползва само типа на `markStopped` (структурно) — също допустим потребител; runtime не ползва store-а.
    if (relative.startsWith('games/domino/shutdown/')) continue
    // Етап 6: финансовият слой (`finance/`) ползва само типовете на store-а (ефекти в неговата транзакция, четене на outbox през порт) и чете таблиците на Домино само за сверяване (само четене).
    if (relative.startsWith('games/domino/finance/')) continue
    // Етап 5Д: модулът на мачовете и оркестраторът (integration/) са единствените потребители на store-а извън Етап 4 — те свързват лобито с runtime, възстановяването и спирането.
    if (relative === 'games/domino/integration/dominoMatchModule.ts' || relative === 'games/domino/integration/dominoMatchOrchestrator.ts' || relative === 'games/domino/integration/dominoMatchChannel.ts' || relative === 'games/domino/integration/dominoProfileDeletion.ts') continue
    // Етап 9Б: общата статистика само БРОИ приключилите мачове за админ отчета „Изиграни игри“ (един COUNT върху `domino_match_snapshots` по индекса за приключване; не импортира store-а и нищо не пише).
    if (relative === 'db/playerProgressStore.ts') {
      const code = stripComments(readFileSync(file, 'utf8'))
      ok(!/domino\/store|\.\.\/store\/|dominoMatchStore/.test(code), `${relative}: does not import the domino store`)
      continue
    }
    ok(!/domino\/store|\.\.\/store\/|dominoMatchStore|domino_match_snapshots/.test(stripComments(readFileSync(file, 'utf8'))), `${relative}: does not use the domino store`)
  }
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-store-stage4b'], 'tsx scripts/checkDominoStoreStage4B.ts')
  eq(packageJson.scripts['bench:domino-store'], 'tsx scripts/benchDominoStore.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    'Етап 4Б', 'check:domino-store-stage4b', 'bench:domino-store', 'dominoMatchStore.ts', 'dominoStoreSchema.ts', 'dominoStoreRecovery.ts', 'domino_match_players', 'domino_outbox', 'snapshot_sha256',
    'match-cancelled', 'result_seen_at', 'resolveUnconfirmed', 'saveTransition', 'markStopped', 'cancelMatch', 'DominoStoreEffect', 'busy_timeout', 'crash след COMMIT', 'ACK',
    '### 27.10 Окончателни архитектурни решения', '## 28. Етап 4Б', 'без production миграции', 'ReconnectAdapter', 'CROSS_GAME_COMMITMENT_FINDERS', 'startup barrier',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  const unresolved = doc.slice(doc.indexOf('### 27.8 Въпроси преди Етап 4Б'), doc.indexOf('### 27.9'))
  ok(!/НЕРЕШЕНИ/.test(unresolved.split('\n').slice(0, 6).join('\n')), 'section 27.8 is no longer marked as unresolved')
  ok(DAY === 24 * HOUR && DOMINO_STORE_SCHEMA_SQL.length > 1000, 'constants')
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino store Stage 4B (check:domino-store-stage4b): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

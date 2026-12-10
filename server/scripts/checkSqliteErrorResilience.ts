/**
 * Етап 9Д.2 — SQLite грешки без срив на процеса (в процеса на теста).
 *
 *  [A] класификация на РЕАЛНИ грешки на node:sqlite: SQLITE_BUSY (чужд
 *      BEGIN IMMEDIATE), SQLITE_LOCKED (DROP при активен statement),
 *      SQLITE_FULL (max_page_count на временна база), SQLITE_ERROR,
 *      SQLITE_NOTADB; не-SQLite грешки и повредена база не се толерират;
 *  [B] диагностика: ограничено логване при продължителна серия, ред при
 *      възстановяване, ограничени броячи, общ лимит на редовете;
 *  [C] tournamentEconomyStore при РЕАЛЕН чужд write lock: списъкът на
 *      поканите при свързване без запис и без изтеклите покани; без опцията
 *      поведението е непроменено (грешката се хвърля); след освобождаване
 *      изтичането се прилага веднъж; изтекла покана не може да се приеме;
 *      таксите и записванията не се променят; няма отворена транзакция;
 *  [E] ротация на мисиите и почистване на поддръжката: оригиналната грешка се
 *      запазва, прекратена от SQLite транзакция, неясен COMMIT, незатворена
 *      транзакция → фатално;
 *  [D] СИМУЛИРАНИ грешки на границата на node:sqlite: FULL/IOERR/LOCKED/
 *      обща при BEGIN, грешка при COMMIT (неизпълнен и изпълнен = неясен
 *      резултат), повредена база (не се толерира), COMMIT + ROLLBACK
 *      (незатворена транзакция → фатална грешка, не се толерира).
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createTournamentEconomyStore } from '../src/db/tournamentEconomyStore.js'
import { createTournamentStore } from '../src/db/tournamentStore.js'
import { createMissionStore } from '../src/db/missionStore.js'
import { createSupportStore } from '../src/db/supportStore.js'
import {
  classifySqliteError,
  createSqliteErrorDiagnostics,
  isTolerableSqliteErrorFor,
  SQLITE_GUARDED_OPERATIONS,
  type SqliteGuardedOperation,
} from '../src/diagnostics/sqliteErrorDiagnostics.js'
// @ts-expect-error — plain JS тестов модул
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
function capture(fn: () => unknown): unknown {
  try { fn() } catch (error) { return error }
  return null
}

console.log('\nSQLite error resilience (Етап 9Д.2)\n')
installSqliteFaultInjection()

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDir = join(serverRoot, 'database', 'migrations')
async function applyMigrations(database: DatabaseSync): Promise<void> {
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec(`CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`)
  const names = (await readdir(migrationsDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && extname(e.name).toLowerCase() === '.sql').map((e) => e.name).sort((a, b) => a.localeCompare(b, 'en'))
  for (const name of names) {
    const sql = (await readFile(join(migrationsDir, name), 'utf8')).trim()
    if (sql.length === 0) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { database.exec(sql); continue }
    database.exec('BEGIN;')
    try { database.exec(sql); database.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(name); database.exec('COMMIT;') } catch (error) {
      try { database.exec('ROLLBACK;') } catch { /* keep */ }
      throw new Error(`migration ${name}: ${String(error)}`)
    }
  }
}

const tempDir = await mkdtemp(join(tmpdir(), 'pika-sqlite-9d2-'))
try {
  // ─── [A] класификация на реални грешки ─────────────────────────────────────
  const T = (op: SqliteGuardedOperation, error: unknown) => isTolerableSqliteErrorFor(op, error)
  await check('[A1] real SQLITE_BUSY (foreign BEGIN IMMEDIATE): allowlisted busy, tolerated for every guarded operation', () => {
    const file = join(tempDir, 'busy.sqlite')
    const a = new DatabaseSync(file); a.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (x)')
    const b = new DatabaseSync(file)
    a.exec('BEGIN IMMEDIATE')
    const error = capture(() => b.exec('BEGIN IMMEDIATE'))
    a.exec('ROLLBACK'); a.close(); b.close()
    const c = classifySqliteError(error)
    assert(c?.kind === 'busy' && c.allowlisted && T('monitoringHistory.record', error) && T('wsConnect.auth', error) && T('wsConnect.bootstrap', error), JSON.stringify(c))
  })
  await check('[A2] real SQLITE_LOCKED (DROP TABLE while a statement is active): allowlisted locked', () => {
    const d = new DatabaseSync(':memory:')
    d.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1), (2)')
    const it = d.prepare('SELECT x FROM t').iterate(); it.next()
    const error = capture(() => d.exec('DROP TABLE t'))
    it.return?.(); d.close()
    const c = classifySqliteError(error)
    assert(c?.kind === 'locked' && c.allowlisted && T('wsConnect.auth', error), JSON.stringify({ c, error: String(error) }))
  })
  await check('[A3] real SQLITE_FULL: tolerated only where proven (periodic jobs), NOT for WS auth/bootstrap refusal', () => {
    const d = new DatabaseSync(join(tempDir, 'full.sqlite'))
    d.exec('CREATE TABLE t (x BLOB); PRAGMA max_page_count = 3')
    const error = capture(() => { for (let i = 0; i < 50; i++) d.prepare('INSERT INTO t VALUES (randomblob(4000))').run() })
    d.close()
    const c = classifySqliteError(error)
    assert(c?.kind === 'full' && c.allowlisted, JSON.stringify(c))
    assert(T('monitoringHistory.record', error) && T('missions.midnightRotation', error) && !T('wsConnect.auth', error) && !T('wsConnect.bootstrap', error), 'per-operation')
  })
  await check('[A4] real SQLITE_ERROR, CONSTRAINT_UNIQUE (2067), READONLY (8) and NOTADB are NOT tolerated anywhere', async () => {
    const d = new DatabaseSync(':memory:')
    const generic = capture(() => d.exec('SELEC 1'))
    d.exec('CREATE TABLE u (x UNIQUE); INSERT INTO u VALUES (1)')
    const constraint = capture(() => d.exec('INSERT INTO u VALUES (1)')); d.close()
    const ro = new DatabaseSync(join(tempDir, 'full.sqlite'), { readOnly: true })
    const readonly = capture(() => ro.exec('CREATE TABLE z (x)')); ro.close()
    const notDb = join(tempDir, 'not-a-db.sqlite'); await writeFile(notDb, 'x'.repeat(4096))
    const bad = capture(() => { const x = new DatabaseSync(notDb); try { x.exec('SELECT * FROM sqlite_master') } finally { x.close() } })
    const codes = [generic, constraint, readonly, bad].map((e) => classifySqliteError(e)?.errcode)
    assert(JSON.stringify(codes) === JSON.stringify([1, 2067, 8, 26]), `codes ${JSON.stringify(codes)}`)
    for (const e of [generic, constraint, readonly, bad]) for (const op of SQLITE_GUARDED_OPERATIONS) assert(!T(op, e), `${op} tolerated ${classifySqliteError(e)?.errcode}`)
  })
  await check('[A5] extended codes: BUSY_RECOVERY/SNAPSHOT/TIMEOUT, LOCKED_SHAREDCACHE, IOERR_READ/WRITE/FSYNC allowlisted', () => {
    for (const code of [261, 517, 773, 262, 266, 778, 1034]) {
      const e = makeSimulatedSqliteError(code, 'x')
      assert(classifySqliteError(e)?.allowlisted === true && T('monitoringHistory.record', e), `code ${code}`)
    }
    assert(!T('wsConnect.auth', makeSimulatedSqliteError(778, 'disk I/O error')), 'IOERR must not be tolerated for auth refusal')
  })
  await check('[A6] IOERR_CORRUPTFS (8458) / IOERR_DATA (8202) = corruption; SHORT_READ, UNLOCK, NOMEM, IN_PAGE, unknown subtypes/codes, missing errcode NOT tolerated', () => {
    for (const code of [8458, 8202]) {
      const c = classifySqliteError(makeSimulatedSqliteError(code, 'x'))
      assert(c?.kind === 'corrupt' && !c.allowlisted, `code ${code} ${JSON.stringify(c)}`)
    }
    const rejected = [8458, 8202, 522, 2058, 3082, 8714, 10 | (99 << 8), 5 | (9 << 8), 6 | (2 << 8), 13 | (1 << 8), 99, 11, 267, 26]
    for (const code of rejected) for (const op of SQLITE_GUARDED_OPERATIONS) assert(!T(op, makeSimulatedSqliteError(code, 'x')), `${op} tolerated ${code}`)
    const noErrcode = Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR' })
    assert(classifySqliteError(noErrcode)?.allowlisted === false && !T('monitoringHistory.record', noErrcode), 'missing errcode')
    assert(classifySqliteError(new TypeError('x')) === null && !T('monitoringHistory.record', new TypeError('x')), 'TypeError')
    assert(!T('monitoringHistory.record', Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' })), 'ERR_INVALID_STATE')
  })

  // ─── [B] диагностика ───────────────────────────────────────────────────────
  await check('[B1] a long streak (10 000 failures over 10 min) logs 1 + ≤10 summary lines; recovery logs once', () => {
    let t = 1_000_000
    const lines: string[] = []
    const diag = createSqliteErrorDiagnostics({ write: (l) => lines.push(l), now: () => t })
    const busy = makeSimulatedSqliteError(5, 'database is locked')
    for (let i = 0; i < 10_000; i++) { diag.recordFailure('monitoringHistory.record', busy, 'skipped_until_next_cycle'); t += 60 }
    const duringStreak = lines.length
    diag.recordSuccess('monitoringHistory.record')
    diag.recordSuccess('monitoringHistory.record') // без серия — без ред
    const snap = diag.snapshot().operations['monitoringHistory.record']!
    assert(duringStreak >= 2 && duringStreak <= 11, `lines during streak ${duringStreak}`)
    assert(lines.length === duringStreak + 1 && /"event":"recovered".*"failures":10000/.test(lines.at(-1)!), lines.at(-1)!)
    assert(snap.failures === 10_000 && snap.byKind.busy === 10_000 && snap.recoveries === 1 && snap.activeStreak === null && snap.lastStreak?.count === 10_000, JSON.stringify(snap))
    assert(lines.every((l) => l.length < 400 && !/payload|snapshot_json|profile/i.test(l)), 'line content')
  })
  await check('[B2] global line cap across operations; dropped count is reported; unknown operation never throws', () => {
    let t = 0
    const lines: string[] = []
    const diag = createSqliteErrorDiagnostics({ write: (l) => lines.push(l), now: () => t, maxLinesPerWindow: 5, windowMs: 1000, summaryIntervalMs: 0 })
    const ops: SqliteGuardedOperation[] = ['monitoringHistory.record', 'monitoringHistory.purge', 'cpuIncident.purge', 'playerProgress.refillCatalogBotWallets']
    for (let i = 0; i < 100; i++) diag.recordFailure(ops[i % 4]!, makeSimulatedSqliteError(13, 'database or disk is full'), 'skipped_until_next_cycle')
    assert(lines.length === 5, `capped ${lines.length}`)
    t = 1500
    diag.recordFailure('cpuIncident.purge', makeSimulatedSqliteError(13, 'full'), 'skipped_until_next_cycle')
    assert(lines.some((l) => /lines_dropped/.test(l) && /"dropped":95/.test(l)), lines.join('\n'))
    diag.recordFailure('not.an.operation' as SqliteGuardedOperation, new Error('x'), 'skipped_until_next_cycle')
    assert(Object.keys(diag.snapshot().operations).length === 4, 'bounded keys')
    assert(diag.tolerate('monitoringHistory.record', new TypeError('bug'), 'skipped_until_next_cycle') === false, 'TypeError tolerated')
  })

  // ─── [C]/[D] tournamentEconomyStore ────────────────────────────────────────
  const dbPath = join(tempDir, 'economy.sqlite')
  const seed = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
  await applyMigrations(seed)
  const profiles = Array.from({ length: 12 }, () => randomUUID())
  for (const [i, id] of profiles.entries()) {
    seed.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, `P${i}`, `p${i}`)
    seed.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, 1_000_000)
  }
  seed.close()
  const economy = await createTournamentEconomyStore(dbPath)
  const tournaments = await createTournamentStore(dbPath)
  const created = tournaments.createTournament({ name: '9Д2', creatorProfileId: profiles[11]!, visibility: 'public', entryFee: 5_000, startMode: 'fill', playerCapacity: 16 })
  if (!created.ok) throw new Error(`tournament: ${created.reason}`)
  const tournamentId = created.tournament.tournamentId
  const [a, b, c, d, e, f, g, h] = profiles as [string, string, string, string, string, string, string, string]
  const view = new DatabaseSync(dbPath)
  view.exec('PRAGMA busy_timeout = 5000')
  const q = <T>(sql: string, ...p: unknown[]) => view.prepare(sql).all(...(p as never[])) as T[]
  const money = () => q<{ s: number }>('SELECT SUM(yellow_coins_balance) s FROM profile_wallets')[0]!.s
  const ledgerCount = () => q<{ n: number }>('SELECT COUNT(*) n FROM tournament_economy_ledger')[0]!.n
  const inviteStatus = (id: string) => q<{ status: string }>('SELECT status FROM tournament_partner_invites WHERE invite_id = ?', id)[0]?.status
  const expiredEvents = (id: string) => q<{ n: number }>(`SELECT COUNT(*) n FROM tournament_events WHERE event_type = 'partner_invite_expired' AND payload_json LIKE ?`, `%${id}%`)[0]!.n
  function makeInvite(inviter: string, invitee: string, overdue: boolean): string {
    const r = economy.createPartnerInviteAtomically(tournamentId, inviter, invitee)
    if (!r.ok) throw new Error(`invite: ${r.reason}`)
    const id = r.invite.inviteId
    if (overdue) {
      const raw = q<{ expires_at: string }>('SELECT expires_at FROM tournament_partner_invites WHERE invite_id = ?', id)[0]!.expires_at
      const past = new Date(Date.now() - 60_000)
      const value = raw.includes('T') ? past.toISOString() : past.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')
      view.prepare('UPDATE tournament_partner_invites SET expires_at = ? WHERE invite_id = ?').run(value, id)
    }
    return id
  }
  const diag = createSqliteErrorDiagnostics({ write: () => {} })
  const tolerant = { tolerateExpiryFailure: (error: unknown) => diag.tolerate('wsConnect.expirePartnerInvites', error, 'degraded_read_only') }
  const valid = makeInvite(a, b, false)
  const overdue = makeInvite(c, d, true)

  await check('[C1] real foreign write lock: without the option the call still throws SQLITE_BUSY (unchanged behaviour)', () => {
    const lock = new DatabaseSync(dbPath); lock.exec('BEGIN IMMEDIATE')
    try {
      const error = capture(() => economy.listUndismissedPendingPartnerInvitesForProfile(d))
      assert(classifySqliteError(error)?.kind === 'busy', String(error))
    } finally { lock.exec('ROLLBACK'); lock.close() }
  })
  await check('[C2] real foreign write lock + tolerance: no write, overdue invite hidden, valid invite shown, no fee/ledger change', () => {
    const money0 = money(), ledger0 = ledgerCount()
    const lock = new DatabaseSync(dbPath); lock.exec('BEGIN IMMEDIATE')
    let forD: unknown[], forB: Array<{ inviteId: string }>
    try {
      forD = economy.listUndismissedPendingPartnerInvitesForProfile(d, tolerant)
      forB = economy.listUndismissedPendingPartnerInvitesForProfile(b, tolerant)
    } finally { lock.exec('ROLLBACK'); lock.close() }
    assert(forD.length === 0, `overdue shown ${JSON.stringify(forD)}`)
    assert(forB.length === 1 && forB[0]!.inviteId === valid, JSON.stringify(forB))
    assert(inviteStatus(overdue) === 'pending' && expiredEvents(overdue) === 0, 'written during lock')
    assert(money() === money0 && ledgerCount() === ledger0, 'money/ledger changed')
  })
  await check('[C3] the expired-but-pending invite cannot be accepted (atomic re-check); invitee is not entered, no fee is taken', () => {
    const money0 = money(), ledger0 = ledgerCount(), wallet0 = q<{ b: number }>('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', d)[0]!.b
    const result = economy.acceptPartnerInviteAtomically(tournamentId, overdue as never, d)
    assert(!result.ok && result.reason === 'invite_not_pending', JSON.stringify(result))
    // Заварено поведение: отказът прави ROLLBACK и на маркирането в същата
    // транзакция — поканата остава 'pending' в базата, но е неизползваема.
    assert(inviteStatus(overdue) === 'pending', `status ${inviteStatus(overdue)}`)
    const again = economy.acceptPartnerInviteAtomically(tournamentId, overdue as never, d)
    assert(!again.ok && again.reason === 'invite_not_pending', JSON.stringify(again))
    assert(q('SELECT 1 FROM tournament_entries WHERE tournament_id = ? AND profile_id = ? AND status = ?', tournamentId, d, 'confirmed').length === 0, 'invitee entered')
    assert(money() === money0 && ledgerCount() === ledger0 && q<{ b: number }>('SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', d)[0]!.b === wallet0, 'fee moved')
  })
  await check('[C4] after release the expiry runs normally (once), the store connection has no open transaction', () => {
    const late = makeInvite(e, f, true)
    const list = economy.listUndismissedPendingPartnerInvitesForProfile(f, tolerant)
    assert(list.length === 0 && inviteStatus(late) === 'expired' && expiredEvents(late) === 1, `late ${inviteStatus(late)} ${expiredEvents(late)}`)
    economy.listUndismissedPendingPartnerInvitesForProfile(f, tolerant)
    assert(expiredEvents(late) === 1, 'expired twice')
    // Нова мутация в същата връзка — би паднала при незатворена транзакция.
    const accepted = economy.acceptPartnerInviteAtomically(tournamentId, valid as never, b)
    assert(accepted.ok, JSON.stringify(accepted))
  })

  // ─── [D] симулирани грешки ─────────────────────────────────────────────────
  const cases: Array<[string, number, string]> = [
    ['SQLITE_FULL', 13, 'database or disk is full'],
    ['SQLITE_IOERR_WRITE', 10 | (3 << 8), 'disk I/O error'],
    ['SQLITE_LOCKED', 6, 'database table is locked'],
    ['SQLITE_BUSY_SNAPSHOT', 5 | (2 << 8), 'database is locked'],
  ]
  for (const [name, errcode, errstr] of cases) {
    await check(`[D] simulated ${name} on BEGIN IMMEDIATE → degraded read-only list, invite untouched, store usable afterwards`, () => {
      const inv = makeInvite(g, h, true)
      addSqliteFault({ id: name, sql: /^BEGIN IMMEDIATE/, errcode, errstr, remaining: 1, methods: ['exec'] })
      const list = economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
      const hits = clearSqliteFaults()[0].hits
      assert(hits === 1 && list.length === 0 && inviteStatus(inv) === 'pending', `${hits} ${list.length} ${inviteStatus(inv)}`)
      economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
      assert(inviteStatus(inv) === 'expired' && expiredEvents(inv) === 1, 'recovery')
    })
  }
  await check('[D] simulated SQLITE_ERROR and IOERR_DATA on BEGIN IMMEDIATE are NOT tolerated (original error propagates, invite untouched)', () => {
    const inv = makeInvite(g, h, true)
    for (const [errcode, errstr] of [[1, 'SQL logic error'], [8202, 'disk I/O error']] as const) {
      addSqliteFault({ id: 'x', sql: /^BEGIN IMMEDIATE/, errcode, errstr, remaining: 1, methods: ['exec'] })
      const error = capture(() => economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant))
      clearSqliteFaults()
      assert((error as { errcode?: number })?.errcode === errcode, String(error))
    }
    assert(inviteStatus(inv) === 'pending', 'written')
    economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
    assert(inviteStatus(inv) === 'expired', 'recovery')
  })
  await check('[D] simulated IOERR on COMMIT (not executed) → ROLLBACK, invite still pending; next run expires it once', () => {
    const inv = makeInvite(g, h, true)
    addSqliteFault({ id: 'commit', sql: /^COMMIT/, errcode: 10 | (4 << 8), errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const list = economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
    clearSqliteFaults()
    assert(list.length === 0 && inviteStatus(inv) === 'pending' && expiredEvents(inv) === 0, `${inviteStatus(inv)}`)
    economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
    assert(inviteStatus(inv) === 'expired' && expiredEvents(inv) === 1, 'recovery')
  })
  await check('[D] COMMIT executed but reported as failed (ambiguous outcome) → nothing assumed: list read from committed state, no second expiry', () => {
    const inv = makeInvite(g, h, true)
    addSqliteFault({ id: 'commit-after', sql: /^COMMIT/, errcode: 10 | (4 << 8), errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const list = economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
    clearSqliteFaults()
    assert(list.length === 0 && inviteStatus(inv) === 'expired' && expiredEvents(inv) === 1, `${inviteStatus(inv)} ${expiredEvents(inv)}`)
    economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant)
    assert(expiredEvents(inv) === 1, 'expired twice')
  })
  await check('[D] simulated SQLITE_CORRUPT is NOT tolerated (the error propagates as before)', () => {
    // Етап 10.3: без изтекла покана няма транзакция (read-only pre-check) —
    // грешката трябва да се предизвика от реално изтичане.
    makeInvite(g, h, true)
    addSqliteFault({ id: 'corrupt', sql: /^BEGIN IMMEDIATE/, errcode: 11, errstr: 'database disk image is malformed', remaining: 1, methods: ['exec'] })
    const error = capture(() => economy.listUndismissedPendingPartnerInvitesForProfile(h, tolerant))
    clearSqliteFaults()
    assert(classifySqliteError(error)?.kind === 'corrupt', String(error))
  })
  await check('[D] COMMIT and ROLLBACK both fail → transaction still open → fatal non-SQLite error, NOT tolerated', async () => {
    const isolatedPath = join(tempDir, 'economy-open-tx.sqlite')
    // Етап 10.3: изолираното копие трябва да съдържа изтекла покана (иначе
    // pre-check-ът не отваря транзакция) — копие на основната база с такава.
    makeInvite(g, h, true)
    view.exec(`VACUUM INTO '${isolatedPath.replace(/'/g, "''")}'`)
    const isolated = await createTournamentEconomyStore(isolatedPath)
    addSqliteFault({ id: 'commit', sql: /^COMMIT/, errcode: 10, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    addSqliteFault({ id: 'rollback', sql: /^ROLLBACK/, errcode: 10, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    let toleratedCalls = 0
    const error = capture(() => isolated.listUndismissedPendingPartnerInvitesForProfile('x', { tolerateExpiryFailure: (err) => { toleratedCalls++; return diag.tolerate('wsConnect.expirePartnerInvites', err, 'degraded_read_only') } }))
    clearSqliteFaults()
    assert(error instanceof Error && /transaction still open/.test(error.message) && classifySqliteError(error) === null, String(error))
    assert(toleratedCalls === 1, 'tolerance consulted once')
  })
  view.close()

  // ─── [E] транзакционна защита: ротация на мисиите, почистване на поддръжката ─
  async function freshDb(name: string): Promise<string> {
    const path = join(tempDir, `${name}.sqlite`)
    const d = new DatabaseSync(path, { enableForeignKeyConstraints: true }); await applyMigrations(d); d.close()
    return path
  }
  const errcodeOf = (error: unknown) => (error as { errcode?: number } | null)?.errcode
  const IOERR_FSYNC = 10 | (4 << 8)
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Sofia' })

  async function missionFixture(name: string) {
    const path = await freshDb(name)
    const d = new DatabaseSync(path)
    d.exec("DELETE FROM mission_templates; DELETE FROM admin_settings WHERE setting_key = 'last_mission_reset_date'")
    const ins = d.prepare(`INSERT INTO mission_templates (mission_id, mission_type, title, target_count, reward_yellow_coins, is_active, is_staged, sort_order) VALUES (?, 'win_games', ?, 1, 10, 1, ?, 0)`)
    ins.run('old-active', 'Old', 0); ins.run('new-staged', 'New', 1)
    d.close()
    const store = await createMissionStore(path)
    const state = () => {
      const x = new DatabaseSync(path, { readOnly: true })
      try {
        const rows = x.prepare('SELECT mission_id, is_staged FROM mission_templates ORDER BY mission_id').all() as Array<{ mission_id: string; is_staged: number }>
        const reset = (x.prepare("SELECT setting_value v FROM admin_settings WHERE setting_key = 'last_mission_reset_date'").get() as { v: string } | undefined)?.v ?? null
        return JSON.stringify({ rows: rows.map((r) => `${r.mission_id}:${r.is_staged}`), reset })
      } finally { x.close() }
    }
    return { store, state }
  }
  const before = JSON.stringify({ rows: ['new-staged:1', 'old-active:0'], reset: null })
  const rotated = JSON.stringify({ rows: ['new-staged:0'], reset: today })

  const missions = await missionFixture('missions')
  await check('[E1] missions: FULL inside the rotation transaction → ROLLBACK, ORIGINAL error preserved (not "no transaction is active"), nothing changed', () => {
    addSqliteFault({ id: 'promote', sql: /UPDATE mission_templates SET is_staged = 0/, errcode: 13, errstr: 'database or disk is full', remaining: 1, methods: ['run'] })
    const error = capture(() => missions.store.maybePromoteStaged())
    clearSqliteFaults()
    assert(errcodeOf(error) === 13 && isTolerableSqliteErrorFor('missions.midnightRotation', error), String(error))
    assert(missions.state() === before, missions.state())
  })
  await check('[E2] missions: transaction already terminated by SQLite (COMMIT fails after a real rollback) → original IOERR preserved, no ROLLBACK error, nothing changed', () => {
    addSqliteFault({ id: 'commit-autorollback', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    const error = capture(() => missions.store.maybePromoteStaged())
    clearSqliteFaults()
    assert(errcodeOf(error) === IOERR_FSYNC && isTolerableSqliteErrorFor('missions.midnightRotation', error), String(error))
    assert(missions.state() === before, missions.state())
  })
  await check('[E3] missions: ambiguous COMMIT (executed, then reported as failed) → original error, NOT assumed failed: rotation persisted once; next run is a no-op (no second rotation)', () => {
    addSqliteFault({ id: 'commit-after', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const error = capture(() => missions.store.maybePromoteStaged())
    clearSqliteFaults()
    assert(errcodeOf(error) === IOERR_FSYNC, String(error))
    assert(missions.state() === rotated, missions.state())
    missions.store.maybePromoteStaged()
    assert(missions.state() === rotated, `second rotation: ${missions.state()}`)
  })
  await check('[E4] missions: COMMIT and ROLLBACK both fail → transaction still open → fatal non-SQLite error, NOT tolerated', async () => {
    const isolated = await missionFixture('missions-open-tx')
    addSqliteFault({ id: 'commit', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    addSqliteFault({ id: 'rollback', sql: /^ROLLBACK/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const error = capture(() => isolated.store.maybePromoteStaged())
    clearSqliteFaults()
    assert(error instanceof Error && /transaction still open/.test(error.message) && classifySqliteError(error) === null, String(error))
    assert(!isTolerableSqliteErrorFor('missions.midnightRotation', error), 'tolerated')
  })

  async function supportFixture(name: string) {
    const path = await freshDb(name)
    const d = new DatabaseSync(path)
    const ins = d.prepare(`INSERT INTO support_messages (message_id, profile_id, body, is_from_admin, created_at) VALUES (?, ?, 'x', ?, datetime('now', '-10 days'))`)
    ins.run('m1', 'p-support', 0); ins.run('m2', 'p-support', 1)
    d.close()
    const store = await createSupportStore(path, { hasPendingSupportRequestDelete: () => false })
    const count = () => { const x = new DatabaseSync(path, { readOnly: true }); try { return (x.prepare('SELECT COUNT(*) n FROM support_messages').get() as { n: number }).n } finally { x.close() } }
    return { store, count }
  }
  const support = await supportFixture('support')
  await check('[E5] support cleanup: FULL inside the transaction → ROLLBACK, original error preserved, messages intact', () => {
    addSqliteFault({ id: 'delete', sql: /DELETE FROM support_messages/, errcode: 13, errstr: 'database or disk is full', remaining: 1, methods: ['run'] })
    const error = capture(() => support.store.cleanupInactiveConversations())
    clearSqliteFaults()
    assert(errcodeOf(error) === 13 && isTolerableSqliteErrorFor('support.cleanupInactiveConversations', error), String(error))
    assert(support.count() === 2, `count ${support.count()}`)
  })
  await check('[E6] support cleanup: transaction terminated by SQLite (COMMIT fails after a real rollback) → original IOERR preserved, messages intact', () => {
    addSqliteFault({ id: 'commit-autorollback', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], autoRollback: true })
    const error = capture(() => support.store.cleanupInactiveConversations())
    clearSqliteFaults()
    assert(errcodeOf(error) === IOERR_FSYNC, String(error))
    assert(support.count() === 2, `count ${support.count()}`)
  })
  await check('[E7] support cleanup: ambiguous COMMIT → original error, deletion persisted once; next run deletes nothing more', () => {
    addSqliteFault({ id: 'commit-after', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'], after: true })
    const error = capture(() => support.store.cleanupInactiveConversations())
    clearSqliteFaults()
    assert(errcodeOf(error) === IOERR_FSYNC && support.count() === 0, `${String(error)} count ${support.count()}`)
    assert(support.store.cleanupInactiveConversations() === 0 && support.count() === 0, 'second cleanup')
  })
  await check('[E8] support cleanup: COMMIT and ROLLBACK both fail → transaction still open → fatal non-SQLite error, NOT tolerated', async () => {
    const isolated = await supportFixture('support-open-tx')
    addSqliteFault({ id: 'commit', sql: /^COMMIT/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    addSqliteFault({ id: 'rollback', sql: /^ROLLBACK/, errcode: IOERR_FSYNC, errstr: 'disk I/O error', remaining: 1, methods: ['exec'] })
    const error = capture(() => isolated.store.cleanupInactiveConversations())
    clearSqliteFaults()
    assert(error instanceof Error && /transaction still open/.test(error.message) && classifySqliteError(error) === null, String(error))
    assert(!isTolerableSqliteErrorFor('support.cleanupInactiveConversations', error), 'tolerated')
  })
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}

console.log(`\nSQLite error resilience: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

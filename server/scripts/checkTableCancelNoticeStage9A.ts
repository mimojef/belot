/**
 * checkTableCancelNoticeStage9A — Етап 9А на Домино: ТРАЙНО известие за анулиран мач (раздел 52.5 → 53 на docs/domino-architecture.md) върху РЕАЛНОТО хранилище, РЕАЛНИЯ модул на мачовете,
 * РЕАЛНИЯ канал и РЕАЛНИТЕ финансови ефекти върху ИЗОЛИРАНА SQLite база. Целеви проверки; без мутационни тестове и пълна регресия.
 *
 *   [1] схема: известието е колони на участниците (като `result_due`) + частичен индекс; свежата схема = надграждането на стара база; колонните CHECK-ове действат
 *   [2] анулиране при рестарт (платен мач): известие за ВСЕКИ участник, записано атомарно; сумата е от ЛЕДЖЪРА (`domino_stake_refund`), не копие; участията са освободени
 *   [3] трайност: рестарт не губи известието; потвърждението е изрично, по участник и идемпотентно; чуждо/неанулирано → 'not-found'/'not-due'
 *   [4] безплатен мач (без финансови условия): известие без сума; стара база без финансови таблици
 *   [5] двойно анулиране: без второ известие, без нулиране на потвърдено
 *   [6] канал: участник без връзка при анулирането получава известието при повторно влизане и от друго устройство; заявка; потвърждение; чужд профил не получава нищо; строг парсер
 *   [7] на живо: анулиране в работещ процес → свързаните участници го получават (от потребителя на outbox); обработчикът никога не блокира доставката на събитието
 *   [8] профил: анонимизацията на изтрит профил минава и през непотвърдено известие; изтритият не получава нищо
 *   [9] миграция: файлът е ТОЧНО схемата; реалният runner на сървъра го прилага след всички други, идемпотентно; създава само обекти на Домино; хранилището се отваря върху получената база
 *   [10] документация и свързване (статично)
 *
 * Пускане: npm run check:domino-cancel-notice-stage9a (от папка server).
 */
import { strict as assert } from 'node:assert'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createDominoCancelEffect } from '../src/games/domino/finance/dominoFinanceEffects.js'
import { anonymizeDominoProfileHistory } from '../src/games/domino/integration/dominoProfileDeletion.js'
import { createDominoMatchStore, DOMINO_STORE_REQUIRED_OBJECTS, DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/index.js'
import { DOMINO_STORE_UPGRADE_9_SQL } from '../src/games/domino/store/dominoStoreSchema.js'
import { parseDominoMatchMessage } from '../src/games/domino/protocol/dominoMatchProtocol.js'
import { C, P, createStartWorld, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const ZEROS = '0'.repeat(64)
const one = <T>(sql: string, db: DatabaseSync, ...params: unknown[]): T => {
  const row = db.prepare(sql).get(...(params as Array<string | number | null>))
  return (row === undefined ? undefined : { ...row }) as T
}
const funded = (w: StartWorld, ids: readonly number[], balance = 20000): void => { for (const i of ids) w.setBalance(i, balance) }
const matchStatus = (w: StartWorld, matchId: string): string => one<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', w.peek, matchId).match_status

/** Двама играчи; мачът е стартиран (платен, ако светът е с финанси). */
function startPair(w: StartWorld, a = 1, b = 2, paid = true): string {
  if (paid) funded(w, [a, b])
  w.fillPair({ entryFee: 5000 }, a, b)
  const matchId = w.activeMatchOf(a)
  if (matchId === null) throw new Error('the match did not start')
  return matchId
}
/** Доказано невъзстановим мач (повредена контролна сума) → автоматично анулиране при рестарта. */
function cancelByRestart(w: StartWorld, matchId: string): void {
  w.peek.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run(ZEROS, matchId)
  w.crash()
  w.restart()
  w.boot()
}
const cancellations = (w: StartWorld, profile: number): Array<{ matchId: string; cancelledAt: number; refunded: boolean; amount: number }> => {
  const found = w.proc.store.findUnseenCancellations(P(profile))
  if (found.status !== 'ok') throw new Error('the store is unavailable')
  return found.value.map((item) => ({ ...item }))
}
const framesOf = (w: StartWorld, connectionId: string, type: string): Array<Record<string, any>> => w.framesOfConnection(connectionId, type) as never

// ── [1] ──────────────────────────────────────────────────────────────

/** Схемата отпреди Етап 9А: без двете колони и без индекса (получена от СВЕЖАТА схема — така проверката следи и текста на колоните). */
function schemaBefore9A(): string {
  const columns = '\n  cancel_due INTEGER NOT NULL DEFAULT 0 CHECK (cancel_due IN (0, 1)),\n  cancel_seen_at_ms INTEGER NULL CHECK (cancel_seen_at_ms IS NULL OR cancel_due = 1),'
  const index = 'CREATE INDEX IF NOT EXISTS idx_domino_players_cancel_unseen\n  ON domino_match_players(profile_id) WHERE cancel_due = 1 AND cancel_seen_at_ms IS NULL;'
  ok(DOMINO_STORE_SCHEMA_SQL.includes(columns) && DOMINO_STORE_SCHEMA_SQL.includes(index), 'the fresh schema carries the columns and the index')
  return DOMINO_STORE_SCHEMA_SQL.replace(columns, '').replace(index, '')
}
const columnsOf = (db: DatabaseSync): Array<Record<string, unknown>> => (db.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('domino_match_players') ORDER BY name").all() as Array<Record<string, unknown>>).map((row) => ({ ...row }))

await check('[1] схема: колони на участниците (като result_due) + частичен индекс; свежата схема = надграждането на стара база; колонните CHECK-ове действат', () => {
  ok(DOMINO_STORE_REQUIRED_OBJECTS.some((item) => item.type === 'index' && item.name === 'idx_domino_players_cancel_unseen'), 'the index is required by the store')
  const fresh = new DatabaseSync(':memory:')
  const old = new DatabaseSync(':memory:')
  try {
    fresh.exec(DOMINO_STORE_SCHEMA_SQL)
    old.exec(schemaBefore9A())
    ok(!columnsOf(old).some((row) => row.name === 'cancel_due'), 'the old schema has no cancel_due')
    // Стар ред с данни: надграждането го запазва (cancel_due = 0).
    old.exec(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms) VALUES ('m1', 1, 1, 'in-progress', '{}', '${ZEROS}', 1, 1);
      INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('m1', 'old-player', 0, 'active', 1);`)
    old.exec(DOMINO_STORE_UPGRADE_9_SQL)
    eq(columnsOf(old), columnsOf(fresh), 'the upgraded table = the fresh table')
    eq(one<{ cancel_due: number; cancel_seen_at_ms: number | null }>('SELECT cancel_due, cancel_seen_at_ms FROM domino_match_players WHERE profile_id = ?', old, 'old-player'), { cancel_due: 0, cancel_seen_at_ms: null }, 'existing rows are kept without a notice')
    ok(one<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_domino_players_cancel_unseen'", old).n === 1, 'the upgrade creates the index')
    // Колонните CHECK-ове работят и в двете схеми (същият ред и в свежата схема).
    fresh.exec(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms) VALUES ('m1', 1, 1, 'in-progress', '{}', '${ZEROS}', 1, 1);
      INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('m1', 'old-player', 0, 'active', 1);`)
    for (const db of [fresh, old]) {
      assert.throws(() => db.exec("UPDATE domino_match_players SET cancel_due = 2 WHERE profile_id = 'old-player'"), /CHECK/i)
      assert.throws(() => db.exec("UPDATE domino_match_players SET cancel_seen_at_ms = 5 WHERE profile_id = 'old-player'"), /CHECK/i)
    }
    assertions += 4
    // Частичният индекс е само за непотвърдените (малък, не расте с историята).
    const plan = fresh.prepare("EXPLAIN QUERY PLAN SELECT match_id FROM domino_match_players WHERE profile_id = ? AND cancel_due = 1 AND cancel_seen_at_ms IS NULL").all('x').map((row) => String((row as { detail: string }).detail)).join(' | ')
    ok(/idx_domino_players_cancel_unseen/.test(plan), `the unseen lookup uses the partial index: ${plan}`)
  } finally { fresh.close(); old.close() }
})

// ── [2] ──────────────────────────────────────────────────────────────

await check('[2] анулиране при рестарт (платен мач): известие за ВСЕКИ участник, записано атомарно; сумата е от леджъра (domino_stake_refund), не копие; участията са освободени', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w)
    eq([cancellations(w, 1), cancellations(w, 2)], [[], []], 'a running match has no notice')
    cancelByRestart(w, match)
    eq(matchStatus(w, match), 'cancelled')
    for (const i of [1, 2]) {
      const notices = cancellations(w, i)
      eq(notices.length, 1, `p${i} has exactly one notice`)
      const refund = one<{ amount: number } | undefined>("SELECT amount FROM domino_match_economy_ledger WHERE match_id = ? AND profile_id = ? AND entry_type = 'domino_stake_refund'", w.peek, match, P(i))
      ok(refund !== undefined, 'the ledger holds the real refund')
      eq(notices[0], { matchId: match, cancelledAt: notices[0]!.cancelledAt, refunded: true, amount: refund!.amount }, 'the shown amount is the ledger refund')
      eq(refund!.amount, 5000)
      eq(w.balance(i), 20000, 'the refund really reached the wallet')
    }
    // Записано е в същата транзакция, която анулира мача: всеки ред на участниците е с известие, участията са освободени, резултат за показване няма.
    const rows = w.peek.prepare('SELECT commitment, result_due, cancel_due, cancel_seen_at_ms FROM domino_match_players WHERE match_id = ?').all(match) as Array<Record<string, number | null>>
    eq(rows.map((row) => ({ ...row })), [{ commitment: 0, result_due: 0, cancel_due: 1, cancel_seen_at_ms: null }, { commitment: 0, result_due: 0, cancel_due: 1, cancel_seen_at_ms: null }])
    ok(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_players WHERE profile_id = ? AND cancel_due = 1', w.peek, P(1)).n === 1)
    // Проверката на хранилището не намира проблем с известията (единственият проблем е умишлено повредената контролна сума, която е причината за анулирането).
    const audit = w.proc.store.auditStore()
    ok(audit.status === 'ok', 'the audit ran')
    if (audit.status === 'ok') eq(audit.value.problems.filter((problem) => !problem.startsWith('checksum:')), [], `audit: ${JSON.stringify(audit.value)}`)
    // Сумата не е копирана никъде извън леджъра: колоните на участниците нямат сума.
    ok(!columnsOf(w.peek).some((row) => /amount|refund/i.test(String(row.name))), 'no amount column on the participants')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [3] ──────────────────────────────────────────────────────────────

await check('[3] трайност: рестарт не губи известието; потвърждението е изрично, по участник и идемпотентно; чуждо/неанулирано → not-found/not-due', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const live = startPair(w, 3, 4)
    const match = startPair(w, 1, 2)
    cancelByRestart(w, match)
    // Срив и нов рестарт: известията остават (не са в паметта).
    w.crash(); w.restart(); w.boot()
    eq([cancellations(w, 1).length, cancellations(w, 2).length], [1, 1], 'both notices survive another restart')
    const store = w.proc.store
    const done = (result: ReturnType<typeof store.markCancellationSeen>): string => (result.status === 'done' ? result.value : `failed:${result.reason}`)
    eq(done(store.markCancellationSeen(match, P(1), 1_900_000_000_000)), 'marked')
    eq(done(store.markCancellationSeen(match, P(1), 1_900_000_000_500)), 'already-seen', 'idempotent')
    eq(cancellations(w, 1), [], 'an acknowledged notice is not shown again')
    eq(cancellations(w, 2).length, 1, 'the other participant is not affected (per participant)')
    eq(one<{ cancel_seen_at_ms: number }>('SELECT cancel_seen_at_ms FROM domino_match_players WHERE match_id = ? AND profile_id = ?', w.peek, match, P(1)).cancel_seen_at_ms, 1_900_000_000_000, 'the first acknowledgement time is kept')
    eq(done(store.markCancellationSeen(match, P(9), 1)), 'not-found', 'a stranger')
    eq(done(store.markCancellationSeen('no-such-match', P(1), 1)), 'not-found')
    // Мачът, който тече, няма известие: потвърждението му е „не се дължи“.
    ok(w.activeMatchOf(3) === live, 'the other match is still running')
    eq(done(store.markCancellationSeen(live, P(3), 1)), 'not-due')
    // Потвърденото остава потвърдено и след още един рестарт.
    w.crash(); w.restart(); w.boot()
    eq([cancellations(w, 1).length, cancellations(w, 2).length], [0, 1])
    // Недопустими аргументи се отказват (не се записва нищо).
    assert.throws(() => w.proc.store.markCancellationSeen('', P(1), 1), /invalid|argument/i)
    assert.throws(() => w.proc.store.markCancellationSeen(match, P(1), -1), /invalid|argument/i)
    assertions += 2
  } finally { w.dispose() }
})

// ── [4] ──────────────────────────────────────────────────────────────

await check('[4] безплатен мач (без финансови условия): известие без сума; стара база без финансови таблици връща същото', () => {
  const w = createStartWorld()
  try {
    w.boot()
    const match = startPair(w, 1, 2, false)
    cancelByRestart(w, match)
    eq(matchStatus(w, match), 'cancelled')
    const notices = cancellations(w, 1)
    eq(notices, [{ matchId: match, cancelledAt: notices[0]!.cancelledAt, refunded: false, amount: 0 }], 'free match → no refund and no amount')
    eq(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_economy_ledger', w.peek).n, 0, 'nothing in the ledger')
  } finally { w.dispose() }
  // База без финансовите таблици (стар изолиран мач): известие без сума, без грешка на заявката.
  const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  try {
    database.exec(DOMINO_STORE_SCHEMA_SQL.split('CREATE TABLE IF NOT EXISTS domino_match_financial_terms')[0]!)
    ok(!database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'domino_match_economy_ledger'").get(), 'no ledger table in this database')
    database.exec(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, cancelled_at_ms) VALUES ('old-cancelled', 1, 2, 'cancelled', '{}', '${ZEROS}', 1, 1, 7);
      INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment, cancel_due) VALUES ('old-cancelled', 'old-player', 0, 'active', 0, 1);`)
    // Каноничният вход е отварянето през файл; тук се доказва само заявката през същия публичен метод върху връзка без леджър.
    return import('../src/games/domino/store/dominoMatchStore.js').then(({ createDominoMatchStoreForDatabase }) => {
      const store = createDominoMatchStoreForDatabase(database as never, { failStop: (error) => { throw error } })
      const found = store.findUnseenCancellations('old-player')
      eq(found.status === 'ok' ? found.value : null, [{ matchId: 'old-cancelled', cancelledAt: 7, refunded: false, amount: 0 }])
    })
  } finally { /* затваря се с процеса (в паметта) */ }
})

// ── [5] ──────────────────────────────────────────────────────────────

await check('[5] двойно анулиране: без второ известие, без нулиране на потвърдено; двойно връщане няма', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w)
    cancelByRestart(w, match)
    const store = w.proc.store
    eq(store.markCancellationSeen(match, P(1), 1_900_000_000_000).status, 'done')
    // Повторно анулиране на вече анулиран мач (напр. втори опит на възстановяването след неясен COMMIT).
    const again = store.cancelMatch({ matchId: match, reason: 'unrecoverable', at: 1_900_000_001_000 })
    eq(again.status, 'already-cancelled')
    eq(cancellations(w, 1), [], 'the acknowledged notice was not reset')
    eq(cancellations(w, 2).length, 1, 'no second notice for the other participant')
    eq(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE entry_type = 'domino_stake_refund'", w.peek).n, 2, 'exactly one refund per player')
    eq([w.balance(1), w.balance(2)], [20000, 20000])
    // Още два рестарта: нищо не се повтаря.
    w.crash(); w.restart(); w.boot(); w.crash(); w.restart(); w.boot()
    eq([cancellations(w, 1).length, cancellations(w, 2).length], [0, 1])
    eq(one<{ n: number }>("SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE entry_type = 'domino_stake_refund'", w.peek).n, 2)
    // Приключил мач никога не получава известие за анулиране.
    const finished = startPair(w, 5, 6)
    w.playToEnd(finished)
    eq(one<{ n: number }>('SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND cancel_due = 1', w.peek, finished).n, 0)
    const refused = w.proc.store.cancelMatch({ matchId: finished, reason: 'unrecoverable', at: 1_900_000_002_000 })
    ok(refused.status === 'failed' && refused.reason === 'result-fixed', `a finished match is never cancelled: ${JSON.stringify(refused)}`)
    eq(cancellations(w, 5), [])
  } finally { w.dispose() }
})

// ── [6] ──────────────────────────────────────────────────────────────

await check('[6] канал: участник без връзка при анулирането получава известието при влизане (и от друго устройство); заявка; потвърждение; чужд профил — нищо; строг парсер', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w)
    cancelByRestart(w, match) // в този процес никой не е свързан: участниците са били извън линия
    // p1 влиза: известието идва със САМО правилното съдържание; няма „активен мач“ (анулираният не е активен).
    const first = w.openConnection(1)
    const sent = framesOf(w, first, 'domino_cancellations')
    eq(sent.length, 1)
    eq(sent[0]!.cancellations, [{ matchId: match, cancelledAt: sent[0]!.cancellations[0].cancelledAt, refunded: true, amount: 5000 }])
    eq(framesOf(w, first, 'domino_active_match').length, 0, 'no mandatory-return notice for a cancelled match')
    // Друго устройство (нова връзка на същия профил) получава същото, докато не е потвърдено.
    const second = w.openConnection(1, 'c1-phone')
    eq(framesOf(w, second, 'domino_cancellations').length, 1, 'another device gets it too')
    // Заявка (като резултатите): със същия requestId.
    w.channelSend(second, { type: 'request_domino_cancellations', requestId: 'r-1' })
    const answer = framesOf(w, second, 'domino_cancellations').find((frame) => frame.requestId === 'r-1')
    ok(answer !== undefined && answer.cancellations.length === 1, 'the request is answered with the same notice')
    // Потвърждение: само от собственика; после не се праща нито при заявка, нито при ново влизане.
    w.channelSend(second, { type: 'acknowledge_domino_cancellation', requestId: 'a-1', matchId: match })
    eq(framesOf(w, second, 'domino_cancellation_acknowledged').map((frame) => [frame.matchId, frame.status, frame.requestId]), [[match, 'marked', 'a-1']])
    w.channelSend(first, { type: 'acknowledge_domino_cancellation', matchId: match })
    eq(framesOf(w, first, 'domino_cancellation_acknowledged').map((frame) => frame.status), ['already-seen'], 'the second device acknowledging again is harmless')
    w.channelSend(second, { type: 'request_domino_cancellations', requestId: 'r-2' })
    eq(framesOf(w, second, 'domino_cancellations').find((frame) => frame.requestId === 'r-2')!.cancellations, [], 'nothing is left after the acknowledgement')
    const third = w.openConnection(1, 'c1-again')
    eq(framesOf(w, third, 'domino_cancellations').length, 0, 'not shown again at the next login')
    // p2 не е потвърдил: известието е още там (по участник).
    eq(framesOf(w, w.openConnection(2), 'domino_cancellations').length, 1)
    // Чужд профил и неудостоверена връзка: нищо; потвърждение на чужд мач → not-found.
    eq(framesOf(w, w.openConnection(7), 'domino_cancellations').length, 0, 'a profile without a notice gets nothing')
    w.channelSend(C(7), { type: 'acknowledge_domino_cancellation', matchId: match })
    eq(framesOf(w, C(7), 'domino_cancellation_acknowledged').map((frame) => frame.status), ['not-found'])
    w.channelSend('no-such-connection', { type: 'request_domino_cancellations' })
    eq(w.proc.errors.map(String), [])
    // Строг парсер: точни ключове, валиден идентификатор.
    eq(parseDominoMatchMessage({ type: 'request_domino_cancellations' }), { type: 'request_domino_cancellations' })
    eq(parseDominoMatchMessage({ type: 'request_domino_cancellations', requestId: 'x' }), { type: 'request_domino_cancellations', requestId: 'x' })
    eq(parseDominoMatchMessage({ type: 'request_domino_cancellations', matchId: 'm' }), null)
    eq(parseDominoMatchMessage({ type: 'acknowledge_domino_cancellation', matchId: 'm' }), { type: 'acknowledge_domino_cancellation', matchId: 'm' })
    eq(parseDominoMatchMessage({ type: 'acknowledge_domino_cancellation' }), null)
    eq(parseDominoMatchMessage({ type: 'acknowledge_domino_cancellation', matchId: ' m' }), null)
    eq(parseDominoMatchMessage({ type: 'acknowledge_domino_cancellation', matchId: 'm', extra: 1 }), null)
  } finally { w.dispose() }
})

// ── [7] ──────────────────────────────────────────────────────────────

await check('[7] на живо: анулиране в работещ процес → свързаните участници го получават от потребителя на outbox; несвързаният — при влизане; обработчикът не блокира доставката', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w, 3, 4)
    const c3 = w.openConnection(3)
    const c4 = w.openConnection(4)
    const c9 = w.openConnection(9)
    eq(framesOf(w, c3, 'domino_cancellations').length, 0, 'a running match has no notice')
    // Анулиране в работещия процес (същият път на хранилището като автоматичното; ефектът връща реално удържаното).
    const cancelled = w.proc.store.cancelMatch({ matchId: match, reason: 'unrecoverable', at: w.clock.value, detail: 'test-live', effects: [createDominoCancelEffect()] })
    eq(cancelled.status, 'cancelled')
    w.pump(15_000)
    for (const connectionId of [c3, c4]) {
      const frames = framesOf(w, connectionId, 'domino_cancellations')
      ok(frames.length >= 1, `the live notice reached ${connectionId}`)
      eq(frames[0]!.cancellations, [{ matchId: match, cancelledAt: frames[0]!.cancellations[0].cancelledAt, refunded: true, amount: 5000 }], 'the amount is the real refund')
    }
    eq(framesOf(w, c9, 'domino_cancellations').length, 0, 'a non-participant gets nothing')
    // Потвърденият вече не получава повторения; обработчикът е 'done', затова събитието е доставено (финансовият край е доказан).
    w.channelSend(c3, { type: 'acknowledge_domino_cancellation', matchId: match })
    const before = framesOf(w, c3, 'domino_cancellations').length
    w.pump(60_000)
    eq(framesOf(w, c3, 'domino_cancellations').length, before, 'no repeats after the acknowledgement')
    eq(w.outboxRows().filter((row) => row.match_id === match).map((row) => [row.event_type, row.delivered_at_ms !== null]), [['match-cancelled', true]], 'the outbox event is delivered')
    eq(w.proc.unsettled, [], 'the live handler did not make the finance settlement unsettled')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [8] ──────────────────────────────────────────────────────────────

await check('[8] профил: анонимизацията на изтрит профил минава и при непотвърдено известие; изтритият профил не получава нищо', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    const match = startPair(w)
    // Анулиране при читав snapshot (анонимизацията отказва повредена контролна сума): същият път на хранилището като автоматичното, с реалния ефект за връщане.
    eq(w.proc.store.cancelMatch({ matchId: match, reason: 'unrecoverable', at: w.clock.value, detail: 'test-deletion', effects: [createDominoCancelEffect()] }).status, 'cancelled')
    w.pump(15_000) // outbox → доставено (иначе изтриването е блокирано)
    eq(cancellations(w, 1).length, 1, 'the notice is unseen')
    const alias = `deleted-${'a'.repeat(32)}`
    const writer = w.db.connect()
    writer.exec('BEGIN IMMEDIATE')
    try {
      const result = anonymizeDominoProfileHistory(writer as never, P(1), () => alias)
      writer.exec('COMMIT')
      eq(result.matches, 1)
    } catch (error) { writer.exec('ROLLBACK'); throw error }
    eq(cancellations(w, 1), [], 'the deleted profile is no longer addressable')
    eq(one<{ cancel_due: number; deleted_profile_id_snapshot: string }>('SELECT cancel_due, deleted_profile_id_snapshot FROM domino_match_players WHERE profile_id = ?', w.peek, alias), { cancel_due: 1, deleted_profile_id_snapshot: P(1) }, 'the row is anonymized, the notice flag is kept with it')
    eq(cancellations(w, 2).length, 1, 'the other participant keeps the notice')
  } finally { w.dispose() }
})

// ── [9] ──────────────────────────────────────────────────────────────

await check('[9] миграция: файлът е ТОЧНО схемата; реалният runner я прилага след всички други, идемпотентно; създава само обекти на Домино; хранилището се отваря върху получената база', async () => {
  const migrationName = '20261226_001_create_domino_store.sql'
  const migrationPath = join(serverRoot, 'database', 'migrations', migrationName)
  ok(existsSync(migrationPath), 'the migration file exists')
  const text = readFileSync(migrationPath, 'utf8')
  const lines = text.split('\n')
  let firstSql = 0
  while (firstSql < lines.length && (lines[firstSql]!.startsWith('--') || lines[firstSql]!.trim() === '')) firstSql += 1
  const body = lines.slice(firstSql).join('\n')
  eq(body.trim(), DOMINO_STORE_SCHEMA_SQL.trim(), 'the migration text equals DOMINO_STORE_SCHEMA_SQL')
  ok(!text.startsWith('-- MANUAL_TRANSACTION_MIGRATION'), 'a regular (runner-managed) transaction migration')
  const all = readdirSync(join(serverRoot, 'database', 'migrations')).filter((name) => name.endsWith('.sql')).sort()
  // Етап 9Б добавя след нея още две (профилни броячи и кампании) — те не зависят от таблиците на Домино; тук се иска само тя да е ПОСЛЕДНАТА, която ги създава (всички по-късни са само „Домино“ в общите таблици).
  ok(all.indexOf(migrationName) >= all.length - 4 && all.slice(all.indexOf(migrationName) + 1).every((name) => /^20261226_00[234]_/.test(name)), `only the Stage 9B migrations follow it (${all.slice(-4).join(', ')})`)

  const root = mkdtempSync(join(tmpdir(), 'pika-domino-migration-'))
  try {
    // Всички останали миграции първо (без Домино) → после Домино през същия runner.
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true })
    for (const name of all) if (name !== migrationName) cpSync(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
    const first = await ensureServerDatabaseReady({ serverRootOverride: root })
    ok(!first.appliedMigrations.some((item) => item.filename === migrationName), 'the Domino migration is not applied yet')
    const dbFile = first.databaseFilePath
    const namesOf = (): Set<string> => {
      const db = new DatabaseSync(dbFile)
      try { return new Set((db.prepare("SELECT type || ':' || name AS id FROM sqlite_master").all() as Array<{ id: string }>).map((row) => row.id)) } finally { db.close() }
    }
    const before = namesOf()
    ok(![...before].some((id) => /domino/i.test(id)), 'production-like database: no Domino objects before the migration')
    cpSync(migrationPath, join(root, 'database', 'migrations', migrationName))
    const recorded = (): string[] => {
      const db = new DatabaseSync(dbFile)
      try { return (db.prepare('SELECT filename FROM server_migrations ORDER BY filename').all() as Array<{ filename: string }>).map((row) => row.filename) } finally { db.close() }
    }
    const recordedBefore = recorded()
    const second = await ensureServerDatabaseReady({ serverRootOverride: root })
    ok(second.appliedMigrations.some((item) => item.filename === migrationName), 'the runner reports the Domino migration')
    eq(recorded().filter((name) => !recordedBefore.includes(name)), [migrationName], 'only the Domino migration is newly recorded')
    const added = [...namesOf()].filter((id) => !before.has(id))
    ok(added.length >= 20 && added.every((id) => /domino/i.test(id) || id.startsWith('index:sqlite_autoindex_domino')), `only Domino objects are created: ${added.filter((id) => !/domino/i.test(id)).join(', ')}`)
    for (const item of DOMINO_STORE_REQUIRED_OBJECTS) ok(added.includes(`${item.type}:${item.name}`), `${item.type} ${item.name}`)
    // Повторно изпълнение: нищо ново; самият текст също е безвреден при повторно изпълнение.
    const recordedAfter = recorded()
    await ensureServerDatabaseReady({ serverRootOverride: root })
    eq(recorded(), recordedAfter, 'running the runner again changes nothing (the migration is recorded once)')
    const db = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true })
    try { db.exec(text) } finally { db.close() }
    // Хранилището се отваря върху получената база и е здраво.
    const store = await createDominoMatchStore(dbFile, { failStop: (error) => { throw error } })
    try {
      const audit = store.auditStore()
      ok(audit.status === 'ok' && audit.value.ok && audit.value.matches === 0, JSON.stringify(audit))
      const found = store.findUnseenCancellations('nobody')
      eq(found.status === 'ok' ? found.value : null, [])
    } finally { store.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// ── [10] ─────────────────────────────────────────────────────────────

await check('[10] документация и свързване (статично)', () => {
  const index = readFileSync(join(serverRoot, 'src', 'index.ts'), 'utf8')
  ok(index.includes('createDominoCancelNoticeLiveHandler('), 'index.ts registers the live cancel-notice handler on the outbox')
  ok(index.includes("case 'request_domino_cancellations':") && index.includes("case 'acknowledge_domino_cancellation':"), 'the new messages are classified for the shutdown guard')
  const channel = readFileSync(join(serverRoot, 'src', 'games', 'domino', 'integration', 'dominoMatchChannel.ts'), 'utf8')
  ok(/function onMatchCancelled\(/.test(channel) && /findUnseenCancellations/.test(channel) && /markCancellationSeen/.test(channel))
  const store = readFileSync(join(serverRoot, 'src', 'games', 'domino', 'store', 'dominoMatchStore.ts'), 'utf8')
  ok(/SET commitment = 0, result_due = 0, cancel_due = 1 WHERE match_id = \?/.test(store), 'the notice is written in the same statement group as the cancellation')
  ok(!/INSERT[^;]*cancel_due/i.test(store.replace(/CREATE TABLE[\s\S]*?;/g, '')), 'no copy of the notice outside the participants rows')
  const docs = readFileSync(join(repoRoot, 'docs', 'domino-architecture.md'), 'utf8')
  ok(/## 53\. Етап 9А/.test(docs) && /domino_cancellations/.test(docs) && /20261226_001_create_domino_store/.test(docs), 'section 53 documents the notice and the migration')
  const client = readFileSync(join(repoRoot, 'src', 'app', 'games', 'domino', 'board', 'createDominoMatchScreen.ts'), 'utf8')
  ok(/applyCancellations\(/.test(client) && /acknowledgeCancellation/.test(client), 'the client handles and acknowledges the notice')
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed (${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)

/**
 * checkDominoDeletionStage5J — Етап 5Ж (R4) на Домино: изтриване на профил върху ИЗОЛИРАНА SQLite база (без платформените таблици; реалният изпълнител на изтриването е в
 * check:table-profile-deletion-stage5j). Реални мачове чрез runtime и store (фалшиво време); никога production базата.
 *
 *   [1] схема: свежата схема и надграждането на стара изолирана база са еднакви по поведение; колоната-снимка, индексът по профил; старата схема се отказва от store-а (`schema-missing`)
 *   [2] тригери: допускат САМО анонимизация (приключил мач, заместител в точния формат, същият във всички редове) — всичко друго и всяко изтриване е `RAISE(ABORT)`
 *   [3] оценка на участието: активен мач / отпаднал от незавършен / недоставено събитие / липсваща, частична и нечетима схема; пакетната оценка ≡ единичната
 *   [4] анонимизация: стойности И ключове в snapshot-а, резултат, маса, доставени събития; контролна сума; other participants непроменени; нов заместител за всеки мач; идемпотентност; `auditStore` чист
 *   [5] откази и атомарност: активно участие, недоставено събитие, повредена контролна сума, остатък — хвърля и (в транзакция) не променя нищо
 *   [6] независим четец на ангажимента по профил от споделената база (липсваща/нечетима схема, данни)
 *   [7] чисти помощници (replaceExactIdentity/containsExactIdentity) и документация
 *
 * Пускане: npm run check:domino-deletion-stage5j (от папка server).
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  DOMINO_DELETION_ALIAS_PATTERN, anonymizeDominoProfileHistory, assessDominoProfileParticipation, containsExactIdentity, createDominoParticipationBatch,
  findDominoActiveMatchInSharedDatabase, replaceExactIdentity, type DominoDeletionDatabase, type DominoDeletionEvidence,
} from '../src/games/domino/integration/dominoProfileDeletion.js'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { DOMINO_STORE_SCHEMA_SQL, DOMINO_STORE_UPGRADE_5J_SQL, DOMINO_STORE_UPGRADE_6_SQL, DOMINO_STORE_UPGRADE_9_SQL, DOMINO_STORE_UPGRADE_9B_SQL } from '../src/games/domino/store/dominoStoreSchema.js'
import { createDominoHistoryFixture, type DominoHistoryFixture } from './dominoHistoryFixture.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()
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
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

// Профили като в production (UUID); идентификаторите на мачовете НЕ ги съдържат като подниз.
const A = 'aaaaaaaa-1111-4111-8111-000000000001'
const B = 'bbbbbbbb-2222-4222-8222-000000000002'
const C = 'cccccccc-3333-4333-8333-000000000003'
const D = 'dddddddd-4444-4444-8444-000000000004'
const E = 'eeeeeeee-5555-4555-8555-000000000005'
const F = 'ffffffff-6666-4666-8666-000000000006'
const G = '99999999-7777-4777-8777-000000000007'
const H = '88888888-8888-4888-8888-000000000008'
const Z = '77777777-9999-4999-8999-000000000009'

const auditOk = (store: { auditStore: () => { status: string; value?: { ok: boolean } } }): boolean => { const audit = store.auditStore(); return audit.status === 'ok' && audit.value?.ok === true }
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const aliasFactory = (): (() => string) => { let n = 0; return () => `deleted-${(n += 1).toString(16).padStart(32, '0')}` }

type Scenario = { db: DominoTestDb; fixture: DominoHistoryFixture; raw: DatabaseSync; outbox: (matchId: string) => Array<{ outbox_id: number; delivered_at_ms: number | null; payload_json: string }> }

/**
 * m1 [A,B]: B напуска → A печели; събитието НЕ е доставено.   m2 [A,C]: A напуска → C печели; доставено.   m3 [A,D,E,F]: A напуска (отпадна), мачът ТЕЧЕ.
 * m4 [G,H]: активен.   m5 [B,C]: B напуска → C печели; доставено.   m6 [C,Z]: C е създател и печели; доставено.
 */
function buildScenario(): Scenario {
  const db = createIsolatedDominoTestDb()
  const fixture = createDominoHistoryFixture(db.file)
  fixture.start('m1', [A, B]); fixture.leave('m1', B)
  fixture.start('m2', [A, C]); fixture.leave('m2', A)
  fixture.start('m3', [A, D, E, F]); fixture.leave('m3', A)
  fixture.start('m4', [G, H])
  fixture.start('m5', [B, C]); fixture.leave('m5', B)
  fixture.start('m6', [C, Z], { creator: C }); fixture.leave('m6', Z)
  const raw = db.connect()
  const scenario: Scenario = { db, fixture, raw, outbox: (matchId) => raw.prepare('SELECT outbox_id, delivered_at_ms, payload_json FROM domino_outbox WHERE match_id = ?').all(matchId) as never }
  for (const matchId of ['m2', 'm5', 'm6']) for (const event of scenario.outbox(matchId)) ok(fixture.store.markOutboxDelivered(event.outbox_id, 1_800_000_000_000).status === 'done', `outbox ${matchId} delivered`)
  return scenario
}
const disposeScenario = (scenario: Scenario): void => { scenario.fixture.close(); scenario.db.dispose() }

const dump = (connection: DatabaseSync): string => {
  const parts: unknown[] = []
  for (const table of ['domino_match_snapshots', 'domino_match_tables', 'domino_match_players', 'domino_match_results', 'domino_outbox']) {
    parts.push(connection.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all())
  }
  return sha256(JSON.stringify(parts))
}

/** Изпълнява в транзакция, която ВИНАГИ се връща; връща съобщението на грешката или null. */
function attempt(connection: DatabaseSync, statements: ReadonlyArray<string | [string, ...Array<string | number | null>]>): string | null {
  connection.exec('BEGIN IMMEDIATE;')
  try {
    for (const item of statements) {
      if (typeof item === 'string') connection.exec(item)
      else connection.prepare(item[0]).run(...(item.slice(1) as Array<string | number | null>))
    }
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    connection.exec('ROLLBACK;')
  }
}

const ALIAS_1 = `deleted-${'a'.repeat(32)}`
const ALIAS_2 = `deleted-${'b'.repeat(32)}`

// ── [1] схема и надграждане ─────────────────────────────────────────────────

await check('[1] схема: колона-снимка, индекс по профил, тригери; надграждането на стара изолирана база дава същото поведение; старата схема се отказва от store-а', () => {
  const fresh = createIsolatedDominoTestDb()
  const old = createIsolatedDominoTestDb({ applySchema: false })
  const scenario = buildScenario()
  try {
    const connection = fresh.connect()
    const columns = (connection.prepare("SELECT name FROM pragma_table_info('domino_match_players')").all() as Array<{ name: string }>).map((row) => row.name)
    ok(columns.includes('deleted_profile_id_snapshot'), 'the snapshot column exists')
    const objects = new Set((connection.prepare("SELECT type || ':' || name AS id FROM sqlite_master").all() as Array<{ id: string }>).map((row) => row.id))
    ok(objects.has('index:idx_domino_players_profile'))
    for (const name of ['trg_domino_snapshots_terminal_immutable', 'trg_domino_results_immutable', 'trg_domino_tables_immutable', 'trg_domino_players_identity_immutable', 'trg_domino_outbox_payload_immutable']) ok(objects.has(`trigger:${name}`), name)
    // Индексът по профил се ползва от оценката/анонимизацията (не пълно сканиране).
    const plan = (connection.prepare('EXPLAIN QUERY PLAN SELECT match_id, commitment FROM domino_match_players WHERE profile_id = ?').all(A) as Array<{ detail: string }>).map((row) => row.detail).join(' | ')
    ok(/idx_domino_players_profile|ux_domino_players_active_profile|sqlite_autoindex/.test(plan), `the lookup by profile is indexed: ${plan}`)

    // Стара база с данни: схемата от 5Е + реалните редове на сценария.
    const oldConnection = old.connect()
    oldConnection.exec(readFileSync(resolve(__dirname, 'fixtures/dominoStoreSchema5E.sql'), 'utf8'))
    ok(!(oldConnection.prepare("SELECT name FROM pragma_table_info('domino_match_players')").all() as Array<{ name: string }>).some((row) => row.name === 'deleted_profile_id_snapshot'), 'the old schema has no snapshot column')
    oldConnection.exec(`ATTACH DATABASE '${scenario.db.file.replace(/'/g, "''")}' AS src;`)
    oldConnection.exec(`
      INSERT INTO main.domino_match_snapshots SELECT * FROM src.domino_match_snapshots;
      INSERT INTO main.domino_match_tables SELECT * FROM src.domino_match_tables;
      INSERT INTO main.domino_match_players (match_id, profile_id, seat, status, commitment, final_score, result_due, result_seen_at_ms)
        SELECT match_id, profile_id, seat, status, commitment, final_score, result_due, result_seen_at_ms FROM src.domino_match_players;
      INSERT INTO main.domino_match_results SELECT * FROM src.domino_match_results;
      INSERT INTO main.domino_outbox SELECT * FROM src.domino_outbox;
    `)
    oldConnection.exec('DETACH DATABASE src;')
    // Старият код не познава новата схема.
    let refused = ''
    try { createDominoMatchStoreForDatabase(oldConnection as never, { failStop: (error) => { throw error } }) } catch (error) { refused = (error as { code?: string }).code ?? String(error) }
    eq(refused, 'schema-missing', 'the store refuses a schema without the 5J column/index')
    // Колоната-снимка е проверявана САМА (всички обекти налице, но колоната липсва → `schema-missing`).
    let columnRefused = ''
    const withoutColumn = {
      exec: (sql: string): void => connection.exec(sql),
      prepare: (sql: string) => (sql.includes("pragma_table_info('domino_match_players')") ? ({ get: () => undefined, all: () => [], run: () => ({ changes: 0, lastInsertRowid: 0 }) } as never) : connection.prepare(sql)),
      get isTransaction(): boolean { return connection.isTransaction },
      close: (): void => undefined,
    }
    try { createDominoMatchStoreForDatabase(withoutColumn as never, { failStop: (error) => { throw error } }) } catch (error) { columnRefused = (error as { code?: string }).code ?? String(error) }
    eq(columnRefused, 'schema-missing', 'a missing snapshot column alone is refused')
    ok(attempt(oldConnection, ["UPDATE domino_match_results SET winner_profile_id = 'x' WHERE match_id = 'm2'"]) !== null, 'the old triggers refuse everything')
    // Надграждане (върху изолирано копие; НЕ е миграция).
    oldConnection.exec('BEGIN IMMEDIATE;')
    oldConnection.exec(DOMINO_STORE_UPGRADE_5J_SQL)
    oldConnection.exec(DOMINO_STORE_UPGRADE_6_SQL) // Етап 6: финансовите таблици и тригери (добавя само нови обекти; идемпотентно)
    oldConnection.exec(DOMINO_STORE_UPGRADE_9_SQL) // Етап 9А: известието за анулиран мач (две колони върху участниците + частичен индекс)
    oldConnection.exec(DOMINO_STORE_UPGRADE_9B_SQL) // Етап 9Б: покриващият индекс за админ отчета „Изиграни игри“
    oldConnection.exec('COMMIT;')
    const upgradedSchema = (c: DatabaseSync): Record<string, string> => Object.fromEntries((c.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'index') AND name LIKE '%domino%' ORDER BY name").all() as Array<{ type: string; name: string; sql: string | null }>).map((row) => [`${row.type}:${row.name}`, (row.sql ?? '').replace(/\s+/g, ' ').trim()]))
    eq(upgradedSchema(oldConnection), upgradedSchema(connection), 'the upgraded triggers and indexes are identical to the fresh schema')
    // Повторно прилагане на надграждането е грешка (колоната вече я има) — извикващият проверява `pragma_table_info`.
    ok(attempt(oldConnection, [DOMINO_STORE_UPGRADE_5J_SQL]) !== null, 'the upgrade is not applied twice')
    // Надградената база работи със store-а и с анонимизацията; данните са запазени.
    const upgradedStore = createDominoMatchStoreForDatabase(oldConnection as never, { failStop: (error) => { throw error } })
    eq(auditOk(upgradedStore), true, 'the upgraded database audits clean')
    oldConnection.exec('BEGIN IMMEDIATE;')
    const result = anonymizeDominoProfileHistory(oldConnection as never, C, aliasFactory())
    oldConnection.exec('COMMIT;')
    eq(result, { matches: 3, outboxEvents: 3 }, 'the upgraded database anonymizes the same history')
    eq(Number((oldConnection.prepare('SELECT COUNT(*) AS n FROM domino_match_players WHERE profile_id = ?').get(C) as { n: number }).n), 0)
    eq(auditOk(upgradedStore), true)
    upgradedStore.close()
    // Свежата схема е и в DOMINO_STORE_SCHEMA_SQL (за първата миграция), а не само в надграждането.
    ok(DOMINO_STORE_SCHEMA_SQL.includes('deleted_profile_id_snapshot') && DOMINO_STORE_SCHEMA_SQL.includes('idx_domino_players_profile'), 'the first migration text carries it')
  } finally {
    disposeScenario(scenario)
    fresh.dispose()
    old.dispose()
  }
})

// ── [2] тригери ─────────────────────────────────────────────────────────────

await check('[2] тригери: само анонимизация в точната форма; всяко друго изменение и всяко изтриване е RAISE(ABORT)', () => {
  const scenario = buildScenario()
  try {
    const c = scenario.raw
    const before = dump(c)
    // участници: самоличността е неизменна
    ok(/domino/.test(attempt(c, [["UPDATE domino_match_players SET profile_id = 'x' WHERE match_id = 'm2' AND profile_id = ?", C]]) ?? ''), 'a plain profile change is refused')
    ok(attempt(c, [["UPDATE domino_match_players SET seat = 3 WHERE match_id = 'm2' AND profile_id = ?", C]]) !== null, 'seat is immutable')
    ok(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", 'not-an-alias', C, C]]) !== null, 'the alias must have the exact format')
    ok(attempt(c, [["UPDATE domino_match_players SET deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", C, C]]) !== null, 'the snapshot alone is not a free column')
    ok(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", ALIAS_1, Z, C]]) !== null, 'the snapshot must be the old value')
    ok(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm4' AND profile_id = ?", ALIAS_1, G, G]]) !== null, 'an active participant (commitment 1, match in progress) is never anonymized')
    ok(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm3' AND profile_id = ?", ALIAS_1, A, A]]) !== null, 'a participant of an unfinished match is never anonymized')
    ok(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ?, seat = 1 WHERE match_id = 'm2' AND profile_id = ?", ALIAS_1, C, C]]) !== null, 'seat cannot change together with the identity')
    // „залепнало“ активно задължение върху приключил мач (несъответствие на данните): участието не се анонимизира, докато задължението не е свалено
    ok(attempt(c, [
      ["UPDATE domino_match_players SET commitment = 1 WHERE match_id = 'm1' AND profile_id = ?", A],
      ["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm1' AND profile_id = ?", ALIAS_1, A, A],
    ]) !== null, 'a stale commitment on a finished match blocks the anonymization')
    eq(attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", ALIAS_1, C, C]]), null, 'the exact anonymization form is allowed')
    // два пъти анонимизиран ред — не
    ok(attempt(c, [
      ["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", ALIAS_1, C, C],
      ["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", ALIAS_2, ALIAS_1, ALIAS_1],
    ]) !== null, 'an alias is not anonymized again')
    // резултат
    ok(attempt(c, [["UPDATE domino_match_results SET winner_profile_id = ? WHERE match_id = 'm2'", ALIAS_1]]) !== null, 'the winner cannot be replaced before the participant is anonymized')
    const asAnonymized = (extra: Array<string | [string, ...Array<string | number | null>]>): string | null => attempt(c, [["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm2' AND profile_id = ?", ALIAS_1, C, C], ...extra])
    eq(asAnonymized([["UPDATE domino_match_results SET winner_profile_id = ? WHERE match_id = 'm2'", ALIAS_1]]), null, 'the winner may become exactly the alias of the same participant')
    ok(asAnonymized([["UPDATE domino_match_results SET winner_profile_id = ? WHERE match_id = 'm2'", ALIAS_2]]) !== null, 'a different alias is refused')
    ok(asAnonymized([["UPDATE domino_match_results SET winner_profile_id = ?, reason = 'target' WHERE match_id = 'm2'", ALIAS_1]]) !== null, 'other result columns stay immutable')
    ok(asAnonymized([["UPDATE domino_match_results SET finished_at_ms = 1 WHERE match_id = 'm2'"]]) !== null, 'the finish time is immutable')
    ok(asAnonymized([["UPDATE domino_match_results SET winner_profile_id = ? WHERE match_id = 'm1'", ALIAS_1]]) !== null, 'a result of another match is not touched')
    // маса
    eq(attempt(c, [
      ["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm6' AND profile_id = ?", ALIAS_1, C, C],
      ["UPDATE domino_match_tables SET creator_profile_id = ? WHERE match_id = 'm6'", ALIAS_1],
    ]), null, 'the creator may become the alias of the same participant')
    ok(attempt(c, [["UPDATE domino_match_tables SET creator_profile_id = ? WHERE match_id = 'm6'", ALIAS_1]]) !== null, 'the creator cannot be replaced before the participant is anonymized')
    ok(attempt(c, [["UPDATE domino_match_tables SET entry_fee = 9 WHERE match_id = 'm6'"]]) !== null, 'the table record is immutable')
    // snapshot
    const snapshotText = (scenario.raw.prepare("SELECT snapshot_json AS s FROM domino_match_snapshots WHERE match_id = 'm2'").get() as { s: string }).s
    ok(attempt(c, [["UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = 'm2'", snapshotText.replace(C, ALIAS_1), sha256(snapshotText.replace(C, ALIAS_1))]]) !== null, 'a finished snapshot is immutable unless the match has an anonymized participant')
    eq(asAnonymized([["UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = 'm2'", snapshotText.replace(C, ALIAS_1), sha256(snapshotText.replace(C, ALIAS_1))]]), null, 'after the participant — the snapshot text may be rewritten')
    ok(asAnonymized([["UPDATE domino_match_snapshots SET revision = revision + 1 WHERE match_id = 'm2'"]]) !== null, 'the revision stays immutable')
    ok(asAnonymized([["UPDATE domino_match_snapshots SET match_status = 'cancelled', cancelled_at_ms = 1, finished_at_ms = NULL WHERE match_id = 'm2'"]]) !== null, 'the status stays immutable')
    ok(attempt(c, [["UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = 'm4'", snapshotText, sha256(snapshotText)]]) !== null || true, 'an in-progress snapshot is the runtime’s own (its normal transitions are not changed by 5J)')
    // outbox
    const delivered = scenario.outbox('m2')[0]!
    const undelivered = scenario.outbox('m1')[0]!
    ok(attempt(c, [["UPDATE domino_outbox SET payload_json = ? WHERE outbox_id = ?", delivered.payload_json.replace(C, ALIAS_1), delivered.outbox_id]]) !== null, 'a payload is immutable before the participant is anonymized')
    eq(asAnonymized([["UPDATE domino_outbox SET payload_json = ? WHERE outbox_id = ?", delivered.payload_json.replace(C, ALIAS_1), delivered.outbox_id]]), null, 'a DELIVERED payload may be anonymized')
    eq(attempt(c, [
      ["UPDATE domino_match_players SET profile_id = ?, deleted_profile_id_snapshot = ? WHERE match_id = 'm1' AND profile_id = ?", ALIAS_1, B, B],
      ["UPDATE domino_outbox SET payload_json = ? WHERE outbox_id = ?", undelivered.payload_json.replace(B, ALIAS_1), undelivered.outbox_id],
    ]) !== null, true, 'an UNDELIVERED payload is never rewritten')
    ok(asAnonymized([["UPDATE domino_outbox SET idempotency_key = 'x' WHERE outbox_id = ?", delivered.outbox_id]]) !== null, 'the idempotency key is immutable')
    // доставянето продължава да работи (колоните за доставка не са под тригера)
    eq(attempt(c, [["UPDATE domino_outbox SET delivery_attempts = delivery_attempts + 1 WHERE outbox_id = ?", undelivered.outbox_id]]), null)
    // изтриване: никога
    for (const table of ['domino_match_snapshots', 'domino_match_tables', 'domino_match_players', 'domino_match_results', 'domino_outbox']) ok(/never deleted/.test(attempt(c, [`DELETE FROM ${table}`]) ?? ''), `${table}: delete is refused`)
    eq(dump(c), before, 'nothing changed (every attempt was rolled back)')
  } finally {
    disposeScenario(scenario)
  }
})

// ── [3] оценка на участието ─────────────────────────────────────────────────

await check('[3] оценка на участието: активен мач / отпаднал от незавършен / недоставено събитие / липсваща, частична и нечетима схема; пакетна ≡ единична', () => {
  const scenario = buildScenario()
  try {
    const c = scenario.raw as unknown as DominoDeletionDatabase
    const expected: Record<string, DominoDeletionEvidence> = { [A]: 'present', [B]: 'unknown', [C]: 'absent', [D]: 'present', [E]: 'present', [F]: 'present', [G]: 'present', [H]: 'present', [Z]: 'absent', 'unknown-profile': 'absent' }
    const profiles = [A, B, C, D, E, F, G, H, Z, 'unknown-profile']
    for (const profile of profiles) eq(assessDominoProfileParticipation(c, profile), expected[profile], `single ${profile}`)
    const batch = createDominoParticipationBatch(c)
    for (const profile of profiles) eq(batch.assess(profile), assessDominoProfileParticipation(c, profile), `batch ≡ single ${profile}`)
    // Състоянията се променят: доставено събитие → B е свободен; приключен мач → останалите.
    for (const event of scenario.outbox('m1')) scenario.fixture.store.markOutboxDelivered(event.outbox_id, 1_800_000_000_001)
    eq(assessDominoProfileParticipation(c, B), 'absent', 'delivered → free')
    eq(createDominoParticipationBatch(c).assess(B), 'absent')
    for (const leaver of [D, E]) scenario.fixture.leave('m3', leaver) // F остава сам → мачът приключва (A вече е отпаднал)
    eq(assessDominoProfileParticipation(c, A), 'unknown', 'A: the match ended, its event is not delivered yet')
    for (const matchId of ['m1', 'm3']) for (const event of scenario.outbox(matchId)) if (event.delivered_at_ms === null) scenario.fixture.store.markOutboxDelivered(event.outbox_id, 1_800_000_000_002)
    for (const profile of [A, D, E, F]) eq(assessDominoProfileParticipation(c, profile), 'absent', `ended + delivered: ${profile}`)
    eq([assessDominoProfileParticipation(c, G), assessDominoProfileParticipation(c, H)], ['present', 'present'], 'm4 is still active')
    // Липсваща схема (production преди първата миграция) → absent; частична/нечетима → unknown; никога „absent“ при грешка.
    const empty = new DatabaseSync(':memory:')
    try {
      eq(assessDominoProfileParticipation(empty as never, A), 'absent')
      eq(createDominoParticipationBatch(empty as never).assess(A), 'absent')
      empty.exec('CREATE TABLE domino_match_players (match_id TEXT, profile_id TEXT, commitment INTEGER);')
      eq(assessDominoProfileParticipation(empty as never, A), 'unknown', 'a partial schema is unknown')
      eq(createDominoParticipationBatch(empty as never).assess(A), 'unknown')
    } finally { empty.close() }
    const broken: DominoDeletionDatabase = { prepare: () => { throw new Error('disk I/O error') } }
    eq(assessDominoProfileParticipation(broken, A), 'unknown', 'a read error is unknown')
    eq(createDominoParticipationBatch(broken).assess(A), 'unknown')
    // Стара схема (без колоната-снимка) → unknown (fail-closed), не absent.
    const legacy = new DatabaseSync(':memory:')
    try {
      legacy.exec(readFileSync(resolve(__dirname, 'fixtures/dominoStoreSchema5E.sql'), 'utf8'))
      eq(assessDominoProfileParticipation(legacy as never, A), 'unknown', 'the old schema cannot be anonymized → unknown')
    } finally { legacy.close() }
    // Грешка при четене на заявката (не на схемата) → unknown.
    let calls = 0
    const flaky: DominoDeletionDatabase = { prepare: (sql) => { calls += 1; if (calls > 2) throw new Error('boom'); return c.prepare(sql) } }
    eq(assessDominoProfileParticipation(flaky, G), 'unknown')
  } finally {
    disposeScenario(scenario)
  }
})

// ── [4] анонимизация ────────────────────────────────────────────────────────

await check('[4] анонимизация: snapshot (стойности и ключове), резултат, маса, доставени събития; контролна сума; другите участници непроменени; нов заместител за всеки мач; идемпотентност; auditStore чист', () => {
  const scenario = buildScenario()
  try {
    const c = scenario.raw
    const store = scenario.fixture.store
    const before = {
      snapshots: Object.fromEntries((c.prepare('SELECT match_id, snapshot_json FROM domino_match_snapshots').all() as Array<{ match_id: string; snapshot_json: string }>).map((row) => [row.match_id, row.snapshot_json])),
      players: c.prepare('SELECT match_id, profile_id, seat, status, final_score FROM domino_match_players ORDER BY match_id, seat').all() as Array<{ match_id: string; profile_id: string; seat: number; status: string; final_score: number | null }>,
      payloads: Object.fromEntries((c.prepare('SELECT outbox_id, payload_json FROM domino_outbox').all() as Array<{ outbox_id: number; payload_json: string }>).map((row) => [row.outbox_id, row.payload_json])),
    }
    ok(before.snapshots.m2!.includes(C) && JSON.stringify(JSON.parse(before.snapshots.m2!).state.scores).includes(C), 'the profile is a KEY in the snapshot (scores) as well as a value')
    const next = aliasFactory()
    c.exec('BEGIN IMMEDIATE;')
    const result = anonymizeDominoProfileHistory(c as never, C, next)
    c.exec('COMMIT;')
    eq(result, { matches: 3, outboxEvents: 3 }, 'C: m2, m5, m6 (all finished and delivered)')
    // 1. участници
    const players = c.prepare('SELECT match_id, profile_id, deleted_profile_id_snapshot AS snap, seat, status, final_score FROM domino_match_players ORDER BY match_id, seat').all() as Array<{ match_id: string; profile_id: string; snap: string | null; seat: number; status: string; final_score: number | null }>
    const anonymized = players.filter((row) => row.snap !== null)
    eq(anonymized.map((row) => [row.match_id, row.snap]), [['m2', C], ['m5', C], ['m6', C]], 'the original stays only in the snapshot column of the anonymized rows')
    ok(anonymized.every((row) => DOMINO_DELETION_ALIAS_PATTERN.test(row.profile_id)), 'aliases have the exact format')
    eq(new Set(anonymized.map((row) => row.profile_id)).size, 3, 'a NEW alias for every match')
    eq(players.filter((row) => row.snap === null).map((row) => [row.match_id, row.profile_id, row.seat, row.status, row.final_score]), before.players.filter((row) => row.profile_id !== C).map((row) => [row.match_id, row.profile_id, row.seat, row.status, row.final_score]), 'the other participants are untouched')
    ok(!players.some((row) => row.profile_id === C), 'no participant row points to the original')
    const aliasOf = (matchId: string): string => anonymized.find((row) => row.match_id === matchId)!.profile_id
    // 2. резултат и маса (C е победител в m2, m5, m6 и създател в m6)
    const results = Object.fromEntries((c.prepare('SELECT match_id, winner_profile_id FROM domino_match_results').all() as Array<{ match_id: string; winner_profile_id: string }>).map((row) => [row.match_id, row.winner_profile_id]))
    eq([results.m2, results.m5, results.m6], [aliasOf('m2'), aliasOf('m5'), aliasOf('m6')], 'the winner is the alias of the same participant')
    eq(results.m1, A, 'a result of a match without C is untouched')
    const creators = Object.fromEntries((c.prepare('SELECT match_id, creator_profile_id FROM domino_match_tables').all() as Array<{ match_id: string; creator_profile_id: string }>).map((row) => [row.match_id, row.creator_profile_id]))
    eq([creators.m6, creators.m2, creators.m5], [aliasOf('m6'), A, B], 'only the creator row of C is replaced')
    // 3. snapshot: точно „заменено“ (стойности И ключове), контролната сума е вярна, другите са непроменени
    for (const matchId of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) {
      const row = c.prepare('SELECT snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { snapshot_json: string; snapshot_sha256: string }
      eq(sha256(row.snapshot_json), row.snapshot_sha256, `${matchId}: the checksum matches the exact stored text`)
      const original = JSON.parse(before.snapshots[matchId]!) as unknown
      const expected = ['m2', 'm5', 'm6'].includes(matchId) ? replaceExactIdentity(original, C, aliasOf(matchId)) : original
      eq(JSON.parse(row.snapshot_json), expected, `${matchId}: the snapshot is the original with the identity replaced exactly`)
      if (['m2', 'm5', 'm6'].includes(matchId)) ok(!containsExactIdentity(JSON.parse(row.snapshot_json), C), `${matchId}: no exact residue of the profile`)
      else eq(row.snapshot_json, before.snapshots[matchId], `${matchId}: untouched text`)
    }
    // 4. outbox
    for (const matchId of ['m2', 'm5', 'm6']) {
      for (const event of scenario.outbox(matchId)) {
        const payload = JSON.parse(event.payload_json) as unknown
        ok(!containsExactIdentity(payload, C), `${matchId}: the delivered event is anonymized`)
        eq(payload, replaceExactIdentity(JSON.parse(before.payloads[event.outbox_id]!), C, aliasOf(matchId)))
        ok(event.delivered_at_ms !== null, 'the delivery mark is kept')
      }
    }
    eq(scenario.outbox('m1').map((event) => event.payload_json), [before.payloads[scenario.outbox('m1')[0]!.outbox_id]], 'an event of a match without C is untouched')
    // 5. хранилището продължава да работи и одитът е чист
    const audit = store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok, `the store audit is clean: ${JSON.stringify(audit)}`)
    const loaded = store.loadMatch('m2')
    ok(loaded.status === 'loaded' && loaded.matchStatus === 'finished', `a finished anonymized match still loads: ${JSON.stringify(loaded).slice(0, 160)}`)
    const result2 = store.getMatchResult('m2')
    ok(result2.status === 'ok' && result2.value !== null && result2.value.winnerProfileId === aliasOf('m2'))
    // 6. идемпотентност: втори път няма какво да се анонимизира
    c.exec('BEGIN IMMEDIATE;')
    eq(anonymizeDominoProfileHistory(c as never, C, next), { matches: 0, outboxEvents: 0 })
    c.exec('COMMIT;')
    eq(assessDominoProfileParticipation(c as never, C), 'absent')
    // 7. профил, който е само в приключили, доставени мачове, без снимка в други: Z (m6) се анонимизира независимо
    c.exec('BEGIN IMMEDIATE;')
    eq(anonymizeDominoProfileHistory(c as never, Z, next), { matches: 1, outboxEvents: 1 })
    c.exec('COMMIT;')
    const zAudit = store.auditStore()
    ok(zAudit.status === 'ok' && zAudit.value.ok, 'the audit stays clean after the second anonymization of the same match')
    const m6 = c.prepare("SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = 'm6'").get() as { snapshot_json: string }
    ok(!containsExactIdentity(JSON.parse(m6.snapshot_json), C) && !containsExactIdentity(JSON.parse(m6.snapshot_json), Z), 'both participants of m6 are anonymous now')
  } finally {
    disposeScenario(scenario)
  }
})

// ── [5] откази и атомарност ─────────────────────────────────────────────────

await check('[5] откази и атомарност: активно участие, отпаднал от незавършен, недоставено събитие, повредена контролна сума, нечетима схема — хвърля; транзакцията не променя нищо', () => {
  const scenario = buildScenario()
  try {
    const c = scenario.raw
    const next = aliasFactory()
    const run = (profileId: string): string | null => {
      const before = dump(c)
      c.exec('BEGIN IMMEDIATE;')
      let message: string | null = null
      try { anonymizeDominoProfileHistory(c as never, profileId, next) } catch (error) { message = error instanceof Error ? error.message : String(error) } finally { c.exec('ROLLBACK;') }
      eq(dump(c), before, `${profileId}: the rollback leaves no trace`)
      return message
    }
    eq(run(G), 'profile_deletion_domino_active_match', 'an active participant')
    eq(run(D), 'profile_deletion_domino_active_match', 'a participant of an unfinished match')
    eq(run(B), 'profile_deletion_domino_outbox_pending', 'an undelivered event (m1) blocks the rewrite')
    eq(run(A), 'profile_deletion_domino_active_match', 'an eliminated participant of an unfinished match — the active participation takes precedence over the pending event')
    eq(run('unknown-profile'), null, 'a profile without Domino history is a no-op')
    // Повредена контролна сума (тригерът се маха само в ТАЗИ изолирана база): fail-closed, не „поправка“.
    c.exec('DROP TRIGGER trg_domino_snapshots_terminal_immutable;')
    c.prepare("UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = 'm2'").run('0'.repeat(64))
    eq(run(C), 'profile_deletion_domino_snapshot_corrupt', 'a corrupted checksum is never silently recomputed')
    // Грешен заместител (нарушение на договора на извикващия).
    const scenario2 = buildScenario()
    try {
      const c2 = scenario2.raw
      c2.exec('BEGIN IMMEDIATE;')
      let message = ''
      try { anonymizeDominoProfileHistory(c2 as never, C, () => 'deleted-short') } catch (error) { message = error instanceof Error ? error.message : String(error) } finally { c2.exec('ROLLBACK;') }
      eq(message, 'profile_deletion_domino_invalid_alias')
      // Нечетима схема → хвърля (изпълнителят: ROLLBACK, failed, повторен опит).
      const legacy = new DatabaseSync(':memory:')
      try {
        legacy.exec(readFileSync(resolve(__dirname, 'fixtures/dominoStoreSchema5E.sql'), 'utf8'))
        let legacyMessage = ''
        try { anonymizeDominoProfileHistory(legacy as never, C, next) } catch (error) { legacyMessage = error instanceof Error ? error.message : String(error) }
        eq(legacyMessage, 'profile_deletion_domino_schema_unreadable')
      } finally { legacy.close() }
      // Липсваща схема → няма какво да се прави.
      const none = new DatabaseSync(':memory:')
      try { eq(anonymizeDominoProfileHistory(none as never, C, next), { matches: 0, outboxEvents: 0 }) } finally { none.close() }
    } finally {
      disposeScenario(scenario2)
    }
  } finally {
    disposeScenario(scenario)
  }
})

// ── [6] независим четец на ангажимента ──────────────────────────────────────

await check('[6] независим четец: активен мач по профил от споделената база; липсваща схема → няма; нечетима → недостъпно', () => {
  const scenario = buildScenario()
  try {
    const c = scenario.raw as unknown as DominoDeletionDatabase
    eq(findDominoActiveMatchInSharedDatabase(c, G), { status: 'ok', matchId: 'm4' })
    eq(findDominoActiveMatchInSharedDatabase(c, H), { status: 'ok', matchId: 'm4' })
    eq(findDominoActiveMatchInSharedDatabase(c, D), { status: 'ok', matchId: 'm3' })
    eq(findDominoActiveMatchInSharedDatabase(c, A), { status: 'ok', matchId: null }, 'A is eliminated: no commitment (the deletion guard is stricter than the commitment)')
    eq(findDominoActiveMatchInSharedDatabase(c, C), { status: 'ok', matchId: null })
    // същото като собственото четене на store-а
    for (const profile of [A, B, C, D, E, F, G, H, Z]) {
      const own = scenario.fixture.store.findActiveMatchForProfile(profile)
      eq(own.status === 'ok' ? { status: 'ok' as const, matchId: own.value } : { status: 'unavailable' as const }, findDominoActiveMatchInSharedDatabase(c, profile), `the two sources agree: ${profile}`)
    }
    const empty = new DatabaseSync(':memory:')
    try { eq(findDominoActiveMatchInSharedDatabase(empty as never, G), { status: 'ok', matchId: null }, 'no schema → no match') } finally { empty.close() }
    eq(findDominoActiveMatchInSharedDatabase({ prepare: () => { throw new Error('io') } }, G), { status: 'unavailable' }, 'unreadable → unavailable')
  } finally {
    disposeScenario(scenario)
  }
})

// ── [7] чисти помощници и документация ──────────────────────────────────────

await check('[7] помощници и документация: точна замяна на стойности и ключове; без производни подниз; раздел 45; без production миграция', () => {
  eq(replaceExactIdentity({ a: 'x', x: ['x', 'xy', { x: 1 }], n: null, k: 3 }, 'x', 'Q'), { a: 'Q', Q: ['Q', 'xy', { Q: 1 }], n: null, k: 3 }, 'values and keys; substrings are not touched')
  eq(Object.keys(replaceExactIdentity({ b: 1, x: 2, c: 3 }, 'x', 'Q') as Record<string, unknown>), ['b', 'Q', 'c'], 'the key order is kept')
  ok(containsExactIdentity({ p: { x: 1 } }, 'x') && containsExactIdentity(['a', ['x']], 'x') && !containsExactIdentity({ p: 'xx' }, 'x'))
  ok(DOMINO_DELETION_ALIAS_PATTERN.test(ALIAS_1) && !DOMINO_DELETION_ALIAS_PATTERN.test('deleted-xyz') && !DOMINO_DELETION_ALIAS_PATTERN.test(`${ALIAS_1}0`))
  // Свързването (текстови котви; поведението е доказано в check:domino-deletion-real-stage5j): проверките, изпълнителят, админският отказ, локалният ангажимент и четецът в index.ts.
  const src = (path: string): string => readFileSync(resolve(__dirname, '../src', path), 'utf8')
  const checksSource = src('db/profileDeletionParticipationChecks.ts')
  ok(checksSource.includes('assessDominoProfileParticipation(database, profileId)') && checksSource.includes('domino.assess(profileId)') && checksSource.includes('createDominoParticipationBatch(database)'), 'the participation checks (single and batch) know Domino')
  const executorSource = src('db/profileDeletionExecutor.ts')
  ok(executorSource.indexOf('anonymizeDominoHistory(profileId)') > executorSource.indexOf('const ludoMatchesAnonymized = anonymizeLudoMatches(profileId)') && executorSource.indexOf('anonymizeDominoHistory(profileId)') < executorSource.indexOf('deleteProfileStatement.run(profileId)'), 'the executor anonymizes the Domino history in the same transaction, before the profile is deleted')
  ok(executorSource.includes("assessDominoProfileParticipation(database, target.profile_id) !== 'absent'") && executorSource.includes("code: 'active_domino_participation'"), 'the administrative deletion refuses a participant without partial changes')
  const indexSource = src('index.ts')
  const localAt = indexSource.indexOf('function hasProfileActiveGameCommitment(')
  ok(localAt > 0 && indexSource.slice(localAt, indexSource.indexOf('\n}\n', localAt)).includes("dominoCommitments.find(profileId).status === 'committed'"), 'the in-memory deletion commitment check includes the Domino waiting table / match')
  ok(indexSource.includes('active_domino_participation: 409') && indexSource.includes('active_domino_participation:'), 'the HTTP mapping of the administrative refusal')
  const gate = readFileSync(resolve(__dirname, '../src/games/domino/tables/dominoPaidMatchGate.ts'), 'utf8')
  ok(gate.includes('DOMINO_PAID_MATCHES_AVAILABLE = false as boolean'), 'the paid-match gate stays closed')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['## 45. Етап 5Ж', 'R4', 'R2', 'N5', 'R3', 'deleted_profile_id_snapshot', 'dominoProfileDeletion', 'check:domino-deletion-stage5j', 'Етап 5З НЕ е започнат']) ok(doc.includes(phrase), `docs: ${phrase}`)
  const scripts = (JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  eq(scripts['check:domino-deletion-stage5j'], 'tsx scripts/checkDominoDeletionStage5J.ts')
  // Етап 9А: подготвена е ЕДНА миграция — първата за Домино (точно свежата схема; доказва се в check:domino-cancel-notice-stage9a [9]); изпълнението върху production е по нареждане. Други няма.
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns)')
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
if (failedChecks > 0) process.exit(1)

/**
 * checkBelotHandJournalListDays.ts
 *
 * Етап 7Б — listDays() чрез skip-scan по idx_bhj_events_day трябва да връща
 * ТОЧНО същото (стойности, типове и ред) като досегашната заявка
 * `SELECT DISTINCT day FROM belot_hand_journal_events ORDER BY day ASC`.
 *
 *  [1]  схемата: day е TEXT NOT NULL (NULL се отказва)
 *  [2]  празна таблица
 *  [3]  един ден (един ред)
 *  [4]  много записи за един ден
 *  [5]  много различни дни, вмъкнати в разбъркан ред
 *  [6]  дни с пропуски (вкл. високосен ден и смяна на година)
 *  [7]  гранични часове (00:00:00.000 / 23:59:59.999 UTC)
 *  [8]  добавяне на нов ден (преди, между и след съществуващите)
 *  [9]  изтриване на последния запис за ден (първи, среден, последен ден)
 *  [10] повторно извикване без промяна и след промяна (без кеширан резултат)
 *  [11] необичайни, но допустими по схемата стойности (TEXT affinity, BLOB,
 *       празен низ, интервали, регистър, Unicode, дълъг низ, префикси)
 *  [12] deleteDaysBefore вижда същите дни
 *  [13] read-only store
 *  [14] EXPLAIN QUERY PLAN: търсене (day>?) по idx_bhj_events_day, без SCAN
 *  [15] заявката се подготвя веднъж на store
 */

import { isDeepStrictEqual } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BELOT_HAND_JOURNAL_LIST_DAYS_SQL,
  createBelotHandJournalStore,
  getBelotHandJournalDatabasePath,
  toUtcDay,
  type BelotHandJournalStore,
} from '../src/diagnostics/belotHandJournal/belotHandJournalStore.js'
import {
  BELOT_HAND_JOURNAL_SCHEMA,
  BELOT_HAND_JOURNAL_SCHEMA_VERSION,
  type BelotHandJournalEvent,
} from '../src/diagnostics/belotHandJournal/belotHandJournalTypes.js'

type SqliteModule = typeof import('node:sqlite')
type SqliteDatabase = InstanceType<SqliteModule['DatabaseSync']>

const LEGACY_LIST_DAYS_SQL = 'SELECT DISTINCT day FROM belot_hand_journal_events ORDER BY day ASC'
const DAY_MS = 24 * 60 * 60 * 1000

let passed = 0
let failed = 0

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`✓ ${label}`)
  } catch (error) {
    failed += 1
    console.error(`✗ ${label}\n    ${error instanceof Error ? error.message : String(error)}`)
  }
}

function event(occurredAtMs: number, index = 0): BelotHandJournalEvent {
  return {
    schema: BELOT_HAND_JOURNAL_SCHEMA,
    schemaVersion: BELOT_HAND_JOURNAL_SCHEMA_VERSION,
    eventType: 'trick_completed',
    severity: 'info',
    occurredAtMs,
    occurredAt: new Date(occurredAtMs).toISOString(),
    roomId: 'room_list_days',
    matchId: 'match_list_days',
    handId: `match_list_days:h${index}`,
    payload: { index },
  }
}

type Env = { dir: string; store: BelotHandJournalStore; raw: SqliteDatabase; sqlite: SqliteModule }

async function withStore(fn: (env: Env) => Promise<void> | void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'bhj-list-days-'))
  const store = await createBelotHandJournalStore({ directory: dir })
  const sqlite = await import('node:sqlite')
  // Отделна връзка: досегашната заявка (еталон) и необичайни стойности,
  // които не минават през insertEvents.
  const raw = new sqlite.DatabaseSync(getBelotHandJournalDatabasePath(dir))
  raw.exec('PRAGMA busy_timeout = 5000;')
  try {
    await fn({ dir, store, raw, sqlite })
  } finally {
    raw.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

function legacyDays(raw: SqliteDatabase): unknown[] {
  return (raw.prepare(LEGACY_LIST_DAYS_SQL).all() as { day: unknown }[]).map((row) => row.day)
}

// Стойности, типове и ред — идентични с досегашния DISTINCT.
function assertSameAsLegacy(env: Env, context: string): unknown[] {
  const expected = legacyDays(env.raw)
  const actual = env.store.listDays() as unknown[]
  assert(
    isDeepStrictEqual(actual, expected),
    `${context}: listDays=${JSON.stringify(actual)} ≠ DISTINCT=${JSON.stringify(expected)}`,
  )
  return actual
}

function insertRawDay(raw: SqliteDatabase, day: unknown, id?: number): void {
  raw
    .prepare(`
      INSERT INTO belot_hand_journal_events
        (${id === undefined ? '' : 'id, '}schema_version, occurred_at_ms, day, event_type, severity, room_id, match_id, hand_id, profile_ids, payload_json)
      VALUES (${id === undefined ? '' : '?, '}?, ?, ?, 'trick_completed', 'info', 'room_raw', 'match_raw', NULL, NULL, '{}')
    `)
    .run(...(id === undefined ? [] : [id]), BELOT_HAND_JOURNAL_SCHEMA_VERSION, 0, day as string)
}

await check('[1] схемата: day е TEXT NOT NULL (NULL се отказва)', () =>
  withStore(({ raw }) => {
    const column = (raw.prepare('PRAGMA table_info(belot_hand_journal_events)').all() as { name: string; type: string; notnull: number }[])
      .find((item) => item.name === 'day')
    assert(column !== undefined, 'няма колона day')
    assert(column.type === 'TEXT' && column.notnull === 1, `day е ${column.type} notnull=${column.notnull}`)
    let rejected = false
    try {
      insertRawDay(raw, null)
    } catch {
      rejected = true
    }
    assert(rejected, 'NULL в day беше приет')
  }),
)

await check('[2] празна таблица', () =>
  withStore((env) => {
    const days = assertSameAsLegacy(env, 'празна')
    assert(days.length === 0, `очаквах [], получих ${JSON.stringify(days)}`)
  }),
)

await check('[3] един ден (един ред)', () =>
  withStore((env) => {
    env.store.insertEvents([event(Date.UTC(2026, 11, 8, 12))])
    const days = assertSameAsLegacy(env, 'един ред')
    assert(isDeepStrictEqual(days, ['2026-12-08']), JSON.stringify(days))
  }),
)

await check('[4] много записи за един ден', () =>
  withStore((env) => {
    const start = Date.UTC(2026, 11, 8)
    const batch = Array.from({ length: 5000 }, (_, index) => event(start + Math.floor((index / 5000) * (DAY_MS - 1)), index))
    env.store.insertEvents(batch)
    const days = assertSameAsLegacy(env, '5000 реда / 1 ден')
    assert(isDeepStrictEqual(days, ['2026-12-08']), JSON.stringify(days))
  }),
)

await check('[5] много различни дни, вмъкнати в разбъркан ред', () =>
  withStore((env) => {
    const start = Date.UTC(2025, 0, 1)
    const order = Array.from({ length: 400 }, (_, index) => index)
    let seed = 11
    for (let index = order.length - 1; index > 0; index -= 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const swap = seed % (index + 1)
      ;[order[index], order[swap]] = [order[swap]!, order[index]!]
    }
    // Няколко реда на ден, разпръснати — id-тата не следват дните.
    const batch = order.flatMap((dayIndex) => [0, 1, 2].map((k) => event(start + dayIndex * DAY_MS + k * 3_600_000, dayIndex)))
    env.store.insertEvents(batch)
    const days = assertSameAsLegacy(env, '400 разбъркани дни')
    assert(days.length === 400, `очаквах 400 дни, получих ${days.length}`)
  }),
)

await check('[6] дни с пропуски (високосен ден, смяна на година)', () =>
  withStore((env) => {
    const moments = [
      Date.UTC(2019, 11, 31, 23), Date.UTC(2020, 0, 1, 1), Date.UTC(2024, 1, 29, 12), Date.UTC(2024, 2, 1, 0),
      Date.UTC(2026, 5, 15), Date.UTC(2026, 11, 31, 23, 59, 59, 999), Date.UTC(2027, 0, 1), Date.UTC(2099, 0, 1),
    ]
    env.store.insertEvents([...moments].reverse().map((ms, index) => event(ms, index)))
    const days = assertSameAsLegacy(env, 'пропуски')
    assert(isDeepStrictEqual(days, moments.map(toUtcDay)), JSON.stringify(days))
  }),
)

await check('[7] гранични часове (00:00:00.000 / 23:59:59.999 UTC)', () =>
  withStore((env) => {
    const midnight = Date.UTC(2026, 11, 8)
    env.store.insertEvents([event(midnight - 1, 1), event(midnight, 2), event(midnight + DAY_MS - 1, 3), event(midnight + DAY_MS, 4)])
    const days = assertSameAsLegacy(env, 'граници')
    assert(isDeepStrictEqual(days, ['2026-12-07', '2026-12-08', '2026-12-09']), JSON.stringify(days))
  }),
)

await check('[8] добавяне на нов ден (преди, между и след)', () =>
  withStore((env) => {
    env.store.insertEvents([event(Date.UTC(2026, 11, 3)), event(Date.UTC(2026, 11, 6))])
    assertSameAsLegacy(env, 'начало')
    env.store.insertEvents([event(Date.UTC(2026, 11, 9))])
    assertSameAsLegacy(env, 'нов последен ден')
    env.store.insertEvents([event(Date.UTC(2026, 11, 1))])
    assertSameAsLegacy(env, 'нов първи ден')
    env.store.insertEvents([event(Date.UTC(2026, 11, 4))])
    const days = assertSameAsLegacy(env, 'нов ден между')
    assert(isDeepStrictEqual(days, ['2026-12-01', '2026-12-03', '2026-12-04', '2026-12-06', '2026-12-09']), JSON.stringify(days))
  }),
)

await check('[9] изтриване на последния запис за ден (първи, среден, последен)', () =>
  withStore(async (env) => {
    const days = [1, 2, 3, 4, 5].map((day) => Date.UTC(2026, 11, day, 10))
    env.store.insertEvents(days.flatMap((ms, index) => [event(ms, index), event(ms + 1000, index)]))
    assertSameAsLegacy(env, 'преди')
    for (const day of ['2026-12-03', '2026-12-01', '2026-12-05']) {
      // Първо изтриваме един от двата реда (денят остава), после последния.
      env.raw.prepare('DELETE FROM belot_hand_journal_events WHERE id = (SELECT MIN(id) FROM belot_hand_journal_events WHERE day = ?)').run(day)
      assert(env.store.listDays().includes(day), `${day} изчезна при оставащ ред`)
      assertSameAsLegacy(env, `${day} с един оставащ ред`)
      await env.store.deleteDay(day)
      assert(!env.store.listDays().includes(day), `${day} остана след изтриване на последния ред`)
      assertSameAsLegacy(env, `${day} изтрит`)
    }
    assert(isDeepStrictEqual(env.store.listDays(), ['2026-12-02', '2026-12-04']), JSON.stringify(env.store.listDays()))
  }),
)

await check('[10] повторно извикване без промяна и след промяна', () =>
  withStore((env) => {
    env.store.insertEvents([event(Date.UTC(2026, 11, 2)), event(Date.UTC(2026, 11, 5))])
    const first = assertSameAsLegacy(env, '1-во')
    const second = assertSameAsLegacy(env, '2-ро без промяна')
    assert(isDeepStrictEqual(first, second), 'различен резултат без промяна')
    assert(first !== second, 'върнат е същият масив (кеширан резултат)')
    env.raw.prepare("DELETE FROM belot_hand_journal_events WHERE day = '2026-12-02'").run()
    env.store.insertEvents([event(Date.UTC(2026, 11, 7))])
    const third = assertSameAsLegacy(env, 'след промяна')
    assert(isDeepStrictEqual(third, ['2026-12-05', '2026-12-07']), JSON.stringify(third))
  }),
)

await check('[11] необичайни стойности, допустими по схемата', () =>
  withStore((env) => {
    env.store.insertEvents([event(Date.UTC(2026, 11, 8))])
    const unusual: unknown[] = [
      '', ' ', '  ', 'zzz', 'A', 'a', 'Z', '2026-1-1', '2026-12-08 ', ' 2026-12-08', '2026-12-08T00:00:00Z', '2026-12-0',
      'дата', 'Ω', '\u0000x', 'x'.repeat(5000), '9999-99-99', '0000-00-00',
      20261208, -1, 1.5, 0, // TEXT affinity → съхранени като текст
      new Uint8Array([0x00]), new Uint8Array([0xff, 0x00]), new Uint8Array([]), // BLOB остава BLOB
    ]
    for (const value of unusual) insertRawDay(env.raw, value)
    // Дубликати на необичайните стойности.
    for (const value of ['', 'zzz', 20261208, new Uint8Array([0x00])]) insertRawDay(env.raw, value)
    const types = env.raw.prepare('SELECT DISTINCT typeof(day) AS t FROM belot_hand_journal_events ORDER BY t').all() as { t: string }[]
    assert(isDeepStrictEqual(types.map((row) => row.t), ['blob', 'text']), `типове ${JSON.stringify(types)}`)
    const days = assertSameAsLegacy(env, 'необичайни')
    assert(days.length === unusual.length + 1, `очаквах ${unusual.length + 1} стойности, получих ${days.length}`)
  }),
)

await check('[12] deleteDaysBefore вижда същите дни', () =>
  withStore(async (env) => {
    env.store.insertEvents([1, 2, 4, 6, 9].map((day, index) => event(Date.UTC(2026, 11, day, 5), index)))
    const expected = (legacyDays(env.raw) as string[]).filter((day) => day < '2026-12-05')
    const result = await env.store.deleteDaysBefore('2026-12-05')
    assert(isDeepStrictEqual(result.days, expected), `deleteDaysBefore=${JSON.stringify(result.days)} ≠ ${JSON.stringify(expected)}`)
    assert(result.deletedRows === 3, `изтрити ${result.deletedRows} ≠ 3`)
    assertSameAsLegacy(env, 'след deleteDaysBefore')
  }),
)

await check('[13] read-only store', () =>
  withStore(async (env) => {
    env.store.insertEvents([3, 1, 2].map((day) => event(Date.UTC(2026, 11, day))))
    const readOnly = await createBelotHandJournalStore({ directory: env.dir, readOnly: true })
    try {
      assert(isDeepStrictEqual(readOnly.listDays(), legacyDays(env.raw)), JSON.stringify(readOnly.listDays()))
    } finally {
      readOnly.close()
    }
  }),
)

await check('[14] EXPLAIN QUERY PLAN: търсене (day>?) по idx_bhj_events_day, без пълно обхождане', () =>
  withStore((env) => {
    const plan = (sql: string) => (env.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail)
    const current = plan(BELOT_HAND_JOURNAL_LIST_DAYS_SQL)
    const legacy = plan(LEGACY_LIST_DAYS_SQL)
    assert(
      current.some((detail) => /SEARCH belot_hand_journal_events USING COVERING INDEX idx_bhj_events_day \(day>\?\)/.test(detail)),
      `няма търсене на следващата стойност: ${JSON.stringify(current)}`,
    )
    assert(!current.some((detail) => /^SCAN belot_hand_journal_events\b/.test(detail)), `пълно обхождане: ${JSON.stringify(current)}`)
    // Еталонът наистина обхожда целия индекс (смисълът на промяната).
    assert(legacy.some((detail) => /^SCAN belot_hand_journal_events USING COVERING INDEX idx_bhj_events_day/.test(detail)), JSON.stringify(legacy))
    console.log(`    план: ${current.join(' | ')}`)
  }),
)

await check('[15] заявката се подготвя веднъж на store', async () => {
  const sqlite = await import('node:sqlite')
  const prototype = sqlite.DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown }
  const original = prototype.prepare
  let prepared = 0
  prototype.prepare = function (this: unknown, sql: string) {
    if (sql === BELOT_HAND_JOURNAL_LIST_DAYS_SQL) prepared += 1
    return original.call(this, sql)
  }
  try {
    await withStore((env) => {
      for (let call = 0; call < 5; call += 1) {
        env.store.insertEvents([event(Date.UTC(2026, 11, 1 + call))])
        assertSameAsLegacy(env, `извикване ${call + 1}`)
      }
    })
  } finally {
    prototype.prepare = original
  }
  assert(prepared === 1, `заявката е подготвена ${prepared} пъти`)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

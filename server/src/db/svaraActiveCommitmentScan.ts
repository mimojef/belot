/**
 * Етап 6Б7Б — проверката за ангажимент в „Свара“ (findActiveMatchId /
 * listActiveMatchCommitments) над активните snapshot-и.
 *
 * Досега: целият snapshot_json на всеки активен мач се пренасяше в JS и се
 * парсваше с JSON.parse, а от него се проверяваха само formatVersion, matchId,
 * state.phase, state.seats и state.status (processedCommands/ledger/history са
 * ~99,9% от обема и не участват). Цената беше O(общия обем) в JS + алокации.
 *
 * Сега (проекция): SQLite проверява синтаксиса на ЦЕЛИЯ текст (json_valid —
 * строг RFC 8259, както JSON.parse), преобразува го веднъж (jsonb) и връща само
 * петте полета като JSON текст; JS ги парсва и прилага ДОСЛОВНО същите проверки.
 * Еквивалентност с JSON.parse на целия текст:
 *   • json_valid = 1 ⇒ JSON.parse успява (и двете — строг RFC); json_valid = 0
 *     (невалиден, JSON5, BOM, контролни символи, влагане > 1000…) → за този ред
 *     се връща целият текст и минава по стария път (JSON.parse — същите изключения);
 *   • json_extract взема ПЪРВИЯ от дублирани ключове, JSON.parse — последния →
 *     дублиран ключ по пътя ($: formatVersion/matchId/state; $.state:
 *     phase/seats/status; SQLite сравнява декодираните ключове, вкл. различни
 *     escape записи) → старият път. Дубликати ВЪТРЕ в seats/status остават в
 *     върнатия текст и JSON.parse ги решава както преди (последният печели);
 *   • ключ с U+0000 на тези нива (SQLite сравнява етикета на пътя като C низ:
 *     "status\u0000" съвпада с $.status) → старият път;
 *   • стойностите (вкл. числа, escape-и, \u0000, surrogates) се връщат като JSON
 *     текст и се парсват от същия JSON.parse.
 * Целият текст се връща от СЪЩАТА заявка (само за редовете по стария път) —
 * едно четене, един snapshot на базата, както досега.
 *
 * Съвместимост: при създаването на store-а detectSvaraCommitmentProjectionSupport
 * проверява функциите и семантиката на вградения SQLite върху фиксирани примери;
 * при липса/разлика store-ът ползва стария алгоритъм. Това НЕ е fallback за
 * повреди или грешки при четене — те хвърлят (fail-closed), както досега.
 */
type Database = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type SvaraCommitmentScanMode = 'projection' | 'legacy'

type ProjectionRow = { match_id: string; match_status: string; projection: string | null; snapshot_json: string | null }
type LegacyRow = { match_id: string; match_status: string; snapshot_json: string }

const MEMBERSHIP_STATUSES = ['active', 'absent', 'exited', 'eliminated']

/** Дословно досегашната проверка на членството (хвърля при всяко несъответствие). */
function assertActiveMembership(row: { match_id: string; match_status: string }, formatVersion: unknown, matchId: unknown, phase: unknown, seats: any, status: any): void {
  if (formatVersion !== 1 || matchId !== row.match_id || !['lobby', 'in-progress'].includes(row.match_status) || phase !== row.match_status ||
    !Array.isArray(seats) || seats.length < 1 || seats.length > 4 || new Set(seats).size !== seats.length ||
    !status || typeof status !== 'object' || Array.isArray(status) || Object.keys(status).length !== seats.length ||
    seats.some((id: unknown) => typeof id !== 'string' || !id.trim() || id.length > 128 || !Object.hasOwn(status, id) ||
      !MEMBERSHIP_STATUSES.includes(status[id]!))) throw new Error()
}

/**
 * Ключовете на едно ниво, при които json_extract може да се размине с JSON.parse:
 * дублиран целеви ключ (SQLite — първият, JSON.parse — последният; сравняват се
 * декодираните ключове) и ключ, съдържащ U+0000 (SQLite сравнява етикета на
 * пътя като C низ: "status\u0000" съвпада с $.status, а за JSON.parse е друг
 * ключ). Едно обхождане на нивото; > 0 → редът минава по стария път.
 */
function ambiguousKeys(eachArgs: string, targets: string[]): string {
  const list = targets.map((key) => `'${key}'`).join(', ')
  return `(SELECT COUNT(CASE WHEN key IN (${list}) THEN 1 END) - COUNT(DISTINCT CASE WHEN key IN (${list}) THEN key END)
            + COUNT(CASE WHEN instr(key, char(0)) > 0 THEN 1 END) FROM json_each(${eachArgs}))`
}

/** Изразите на проекцията върху произволен източник (source: match_id, match_status, snapshot_json). */
function projectionSql(source: string): string {
  return `WITH t AS NOT MATERIALIZED (
      SELECT match_id, match_status, snapshot_json, CASE WHEN json_valid(snapshot_json) THEN jsonb(snapshot_json) END AS b FROM (${source})),
    p AS NOT MATERIALIZED (
      SELECT match_id, match_status, snapshot_json, b,
        ${ambiguousKeys('b', ['formatVersion', 'matchId', 'state'])}
          + ${ambiguousKeys("b, '$.state'", ['phase', 'seats', 'status'])} AS ambiguous_keys
      FROM t)
    SELECT match_id, match_status,
      CASE WHEN b IS NOT NULL AND ambiguous_keys = 0
        THEN json_extract(b, '$.formatVersion', '$.matchId', '$.state.phase', '$.state.seats', '$.state.status') END AS projection,
      CASE WHEN b IS NULL OR ambiguous_keys <> 0 THEN snapshot_json END AS snapshot_json
    FROM p ORDER BY match_id`
}
// Етап 6Б1: само активните статуси (частичният индекс idx_svara_match_snapshots_active).
const ACTIVE_SOURCE = "SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots WHERE match_status IN ('lobby', 'in-progress')"
// Дословно SQL-ът от 6Б1 (виж checkSvaraActiveSnapshotQueries.ts).
const LEGACY_SQL = `SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots
      WHERE match_status IN ('lobby', 'in-progress') ORDER BY match_id`

/** Петте полета от пълен JSON.parse (досегашните изрази). */
function fromFullText(text: string): [unknown, unknown, unknown, unknown, unknown] {
  const snapshot = JSON.parse(text), state = snapshot.state
  return [snapshot.formatVersion, snapshot.matchId, state?.phase, state?.seats, state?.status]
}

/**
 * Самопроверка на вградения SQLite: функциите съществуват и решенията на
 * проекцията съвпадат с JSON.parse върху фиксирани примери (строг синтаксис,
 * дублирани ключове — вкл. различни escape записи, \u0000, Unicode, числа,
 * влагане). Всяка грешка или разлика → false (стария алгоритъм).
 */
export function detectSvaraCommitmentProjectionSupport(database: Pick<Database, 'prepare'>): boolean {
  try {
    const probe = database.prepare(projectionSql("SELECT 'probe' AS match_id, 'lobby' AS match_status, ? AS snapshot_json"))
    const B = String.fromCharCode(92)
    const doc = (extraTop = '', extraState = '', status = '{"a":"active"}', seats = '["a"]') =>
      `{${extraTop}"formatVersion":1,"matchId":"probe","state":{${extraState}"phase":"lobby","seats":${seats},"status":${status}}}`
    // [текст, очаквано: 'project' | 'fallback']
    const samples: Array<[string, 'project' | 'fallback']> = [
      [doc(), 'project'],
      [doc('"ledger":[{"x":"y"}],'), 'project'],
      [doc('', '', `{"a":"exited","a":"active"}`), 'project'], // дубликат вътре в status — решава JSON.parse
      [doc('', '', `{"a${B}u0000b":"active"}`, `["a${B}u0000b"]`), 'project'],
      [doc('', '', `{"${B}ud83d${B}ude00":"active"}`, `["${B}ud83d${B}ude00"]`), 'project'],
      [`{"formatVersion":1e0,"matchId":"probe","state":{"phase":"lobby","seats":["a"],"status":{"a":"active"}}}`, 'project'],
      [`{"formatVersion":1,"${B}u006datchId":"probe","state":{"phase":"lobby","seats":["a"],"status":{"a":"active"}}}`, 'project'],
      [doc(`"matchId":"stale",`), 'fallback'],
      [doc(`"${B}u006datchId":"stale",`), 'fallback'], // същият ключ, друг escape запис
      [doc('', `"ph${B}u0061se":"in-progress",`), 'fallback'],
      [doc('', '"status":{},'), 'fallback'],
      // Ключ с U+0000 (SQLite сравнява етикета на пътя като C низ).
      [doc(`"matchId${B}u0000":"stale",`), 'fallback'],
      [doc('', `"status${B}u0000":{"a":"exited"},`), 'fallback'],
      [doc('', `"phase${B}u0000x":"in-progress",`), 'fallback'],
      [doc().replace('{', '{/*c*/'), 'fallback'],
      [doc().replace('"seats":["a"]', '"seats":["a",]'), 'fallback'],
      [doc().replace('"probe"', "'probe'"), 'fallback'],
      [doc().replace('"formatVersion":1', '"formatVersion":NaN'), 'fallback'],
      [doc().replace('"formatVersion":1', '"formatVersion":01'), 'fallback'],
      [String.fromCharCode(0xfeff) + doc(), 'fallback'],
      [doc().replace('"a":"active"', `"a":"act${String.fromCharCode(1)}ive"`), 'fallback'],
      [doc().replace('"a":"active"', `"a":"act${String.fromCharCode(9)}ive"`), 'fallback'],
      [doc().replace('{', '{' + String.fromCharCode(0xa0)), 'fallback'],
      [doc() + ' x', 'fallback'],
      [doc(`"deep":${'['.repeat(1001)}${']'.repeat(1001)},`), 'fallback'],
      ['[1,2]', 'project'],
    ]
    for (const [text, expected] of samples) {
      const row = probe.get(text) as ProjectionRow | undefined
      if (!row) return false
      let reference: string | null
      try { reference = JSON.stringify(fromFullText(text)) } catch { reference = null }
      if (expected === 'fallback') {
        if (row.projection !== null || row.snapshot_json !== text) return false
      } else {
        if (row.snapshot_json !== null || row.projection === null || reference === null) return false
        if (JSON.stringify(JSON.parse(row.projection)) !== reference) return false
      }
    }
    return true
  } catch {
    return false
  }
}

/**
 * Обхожда активните мачове по match_id, проверява членството на ВСЕКИ ред
 * (хвърля при първия невалиден, независимо от търсения играч) и подава
 * валидните места/статуси. Грешките при четене хвърлят (fail-closed при викащия).
 */
export function createSvaraActiveCommitmentScan(database: Database, mode: SvaraCommitmentScanMode) {
  const legacy = database.prepare(LEGACY_SQL)
  const projected = mode === 'projection' ? database.prepare(projectionSql(ACTIVE_SOURCE)) : null
  return function forEachActiveMembership(visit: (matchId: string, seats: string[], status: Record<string, string>) => void): void {
    if (projected === null) {
      for (const row of legacy.all() as LegacyRow[]) {
        const [formatVersion, matchId, phase, seats, status] = fromFullText(row.snapshot_json)
        assertActiveMembership(row, formatVersion, matchId, phase, seats, status)
        visit(row.match_id, seats as string[], status as Record<string, string>)
      }
      return
    }
    for (const row of projected.all() as ProjectionRow[]) {
      let fields: unknown[]
      if (row.projection !== null) fields = JSON.parse(row.projection) as unknown[]
      else if (row.snapshot_json !== null) fields = fromFullText(row.snapshot_json)
      else throw new Error()
      const [formatVersion, matchId, phase, seats, status] = fields
      assertActiveMembership(row, formatVersion, matchId, phase, seats, status)
      visit(row.match_id, seats as string[], status as Record<string, string>)
    }
  }
}

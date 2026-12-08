/**
 * Етап 6Б7Б — regression check за SQL проекцията на проверката за ангажимент
 * в „Свара“ (findActiveMatchId / listActiveMatchCommitments).
 *
 *  [1] Диференциален корпус: store (проекция) ≡ store ('legacy') ≡ дословно
 *      копие на алгоритъма отпреди 6Б7Б — за 6 профила (вкл. НЕучастващ в
 *      повредения мач) и за listActiveMatchCommitments. Повреди: синтаксис,
 *      JSON5, BOM, контролни символи, влагане, дублирани ключове (вкл. различни
 *      escape записи, ключове с U+0000), липсващи полета, типове, числа, фаза/статус, идентификатори,
 *      участници, Unicode, \u0000, повреда извън полетата; повреден ред ПРЕДИ и
 *      СЛЕД валидния мач на търсения профил.
 *  [2] Самопроверката на SQLite: true за вградения; false при липсваща функция,
 *      пропуснат дубликат, приет JSON5 или грешна стойност → 'legacy'.
 *  [3] EXPLAIN: проекцията ползва частичния индекс на активните мачове.
 *  [4] Грешка при четене → SvaraPersistenceError (fail-closed) и в двата режима.
 *  [5] Реални snapshot-и (размери до стотици KB): еднакви резултати.
 *
 * Пускане: npm run check:svara-commitment-projection
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { detectSvaraCommitmentProjectionSupport } from '../src/db/svaraActiveCommitmentScan.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError } from '../src/games/svara/runtime/svaraPersistence.js'

let passed = 0
let failed = 0
async function check(name: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${name}`) } catch (error) { failed++; console.error(`  FAIL ${name}:`, error) }
}
const dirs: string[] = []
async function freshDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'svara-commit-proj-')); dirs.push(dir)
  const path = join(dir, 'db.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: path })
  return path
}

/** Дословно алгоритъмът отпреди 6Б7Б (HEAD a7b49bcc) — независим еталон. */
function referenceScan(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db.prepare(`SELECT match_id, match_status, snapshot_json FROM svara_match_snapshots WHERE match_status IN ('lobby', 'in-progress') ORDER BY match_id`).all() as Array<{ match_id: string; match_status: string; snapshot_json: string }>
    const each = (visit: (row: { match_id: string }, seats: string[], status: Record<string, string>) => void) => {
      for (const row of rows) {
        const snapshot = JSON.parse(row.snapshot_json), state = snapshot.state
        const seats = state?.seats, status = state?.status
        if (snapshot.formatVersion !== 1 || snapshot.matchId !== row.match_id || !['lobby', 'in-progress'].includes(row.match_status) || state?.phase !== row.match_status ||
          !Array.isArray(seats) || seats.length < 1 || seats.length > 4 || new Set(seats).size !== seats.length ||
          !status || typeof status !== 'object' || Array.isArray(status) || Object.keys(status).length !== seats.length ||
          seats.some((id: any) => typeof id !== 'string' || !id.trim() || id.length > 128 || !Object.hasOwn(status, id) ||
            !['active', 'absent', 'exited', 'eliminated'].includes(status[id]!))) throw new Error()
        visit(row, seats, status)
      }
    }
    return {
      find(playerId: string) { let found: string | null = null; each((row, seats, status) => { if (seats.includes(playerId) && ['active', 'absent'].includes(status[playerId]!)) found ??= row.match_id }); return found },
      all() { const m = new Map<string, string>(); each((row, seats, status) => { for (const p of seats) if (['active', 'absent'].includes(status[p]!) && !m.has(p)) m.set(p, row.match_id) }); return m },
    }
  } finally { db.close() }
}
const outcome = (fn: () => unknown): string => {
  try { const v = fn(); return v instanceof Map ? JSON.stringify([...v]) : JSON.stringify(v) } catch (e) { return e instanceof SvaraPersistenceError ? 'THROW:invalid-snapshot' : 'THROW' }
}

// Шаблон: реален snapshot през runtime-а (реалната структура; ledger/history/processedCommands).
async function realTemplate(): Promise<any> {
  const path = await freshDb()
  const store = await createSvaraMatchSnapshotStore(path)
  const runtime = createSvaraMatchRuntime({ persistence: store, now: () => Date.now() })
  const id = randomUUID()
  runtime.registerMatch({ matchId: id, creator: { playerId: 'tpl-a' }, capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
  runtime.executeParticipantCommand(id, { playerId: 'tpl-b' }, 'j', { type: 'join-seat' })
  const snapshot = store.load(id)
  store.close()
  return snapshot
}
const B = String.fromCharCode(92)
const deep = (n: number) => '['.repeat(n) + ']'.repeat(n)

console.log('\nSvara commitment projection (Етап 6Б7Б)\n')
const template = await realTemplate()
const text = (matchId: string, phase: string, seats: string[], status?: Record<string, string>) => {
  const s = structuredClone(template)
  s.matchId = matchId; s.state.phase = phase; s.state.seats = seats
  s.state.status = status ?? Object.fromEntries(seats.map((id) => [id, 'active']))
  return JSON.stringify(s)
}
const swap = (s: string, from: string, to: string) => { assert(s.includes(from), `pattern ${from}`); return s.replace(from, to) }

type Case = { label: string; rows: Array<[string, string, string]> } // [match_id, match_status, snapshot_json]
const caseFor = (label: string, mk: (id: string) => string, status = 'in-progress'): Case => ({ label, rows: [
  ['m1-lobby', 'lobby', text('m1-lobby', 'lobby', ['pz'])],
  ['m2-case', status, mk('m2-case')],
  ['m3-other', 'in-progress', text('m3-other', 'in-progress', ['py', 'pw'])],
] })
const g = (id: string, seats = ['pa', 'pb']) => text(id, 'in-progress', seats)
const mutate = (id: string, fn: (s: any) => void) => { const s = JSON.parse(g(id)); fn(s); return JSON.stringify(s) }
const cases: Case[] = [
  // ── 6Б7А корпус ──
  caseFor('valid', (id) => g(id)),
  caseFor('valid-other-seats', (id) => g(id, ['pc', 'pd'])),
  caseFor('truncated', (id) => g(id).slice(0, -5)),
  caseFor('invalid-in-ledger', (id) => swap(g(id), '"ledger":[', '"ledger":[,')),
  caseFor('json5-comment', (id) => swap(g(id), '{', '{/*c*/')),
  caseFor('json5-single-quote', (id) => swap(g(id), '"ledger":[', "\"ledger\":['x',")),
  caseFor('json5-trailing-comma', (id) => swap(g(id), '"seats":["pa","pb"]', '"seats":["pa","pb",]')),
  caseFor('NaN', (id) => swap(g(id), '"ledger":[', '"ledger":[NaN,')),
  caseFor('hex-number', (id) => swap(g(id), '"ledger":[', '"ledger":[0x10,')),
  caseFor('leading-zero', (id) => swap(g(id), '"ledger":[', '"ledger":[01,')),
  caseFor('raw-control-char', (id) => swap(g(id), '"ledger":[', `"ledger":["a${String.fromCharCode(1)}b",`)),
  caseFor('raw-tab-in-string', (id) => swap(g(id), '"ledger":[', `"ledger":["a${String.fromCharCode(9)}b",`)),
  caseFor('raw-nul-in-string', (id) => swap(g(id), '"ledger":[', `"ledger":["a${String.fromCharCode(0)}b",`)),
  caseFor('nbsp-whitespace', (id) => swap(g(id), '{', '{' + String.fromCharCode(0xa0))),
  caseFor('bom', (id) => String.fromCharCode(0xfeff) + g(id)),
  caseFor('trailing-garbage', (id) => g(id) + 'x'),
  caseFor('two-values', (id) => g(id) + ' {}'),
  caseFor('deep-990-outside', (id) => swap(g(id), '"history":[', `"history":[${deep(990)},`)),
  caseFor('deep-1200-outside', (id) => swap(g(id), '"history":[', `"history":[${deep(1200)},`)),
  caseFor('deep-5000-outside', (id) => swap(g(id), '"history":[', `"history":[${deep(5000)},`)),
  caseFor('dup-matchId-first-stale', (id) => swap(g(id), '{', '{"matchId":"stale",')),
  caseFor('dup-matchId-last-stale', (id) => g(id).replace(/}$/, ',"matchId":"stale"}')),
  caseFor('dup-formatVersion', (id) => swap(g(id), '{', '{"formatVersion":2,')),
  caseFor('dup-state', (id) => swap(g(id), '{', `{"state":${JSON.stringify({ phase: 'in-progress', seats: ['pc'], status: { pc: 'active' } })},`)),
  caseFor('dup-phase', (id) => swap(g(id), '"state":{', '"state":{"phase":"lobby",')),
  caseFor('dup-seats', (id) => swap(g(id), '"state":{', '"state":{"seats":["pd"],')),
  caseFor('dup-status', (id) => swap(g(id), '"state":{', '"state":{"status":{"pa":"exited","pb":"exited"},')),
  caseFor('dup-inside-status', (id) => swap(g(id), '"status":{"pa":"active"', '"status":{"pa":"exited","pa":"active"')),
  caseFor('dup-inside-status-last-bad', (id) => swap(g(id), '"status":{"pa":"active"', '"status":{"pa":"active","pa":"bogus"')),
  caseFor('missing-state', (id) => mutate(id, (s) => { delete s.state })),
  caseFor('missing-seats', (id) => mutate(id, (s) => { delete s.state.seats })),
  caseFor('missing-status', (id) => mutate(id, (s) => { delete s.state.status })),
  caseFor('missing-formatVersion', (id) => mutate(id, (s) => { delete s.formatVersion })),
  caseFor('missing-matchId', (id) => mutate(id, (s) => { delete s.matchId })),
  caseFor('seats-string', (id) => mutate(id, (s) => { s.state.seats = 'pa' })),
  caseFor('status-array', (id) => mutate(id, (s) => { s.state.status = ['active'] })),
  caseFor('state-array', (id) => mutate(id, (s) => { s.state = [1, 2] })),
  caseFor('state-string', (id) => mutate(id, (s) => { s.state = 'in-progress' })),
  caseFor('top-null', () => 'null'),
  caseFor('top-array', () => '[1,2]'),
  caseFor('top-string', () => '"x"'),
  caseFor('top-number', () => '1'),
  caseFor('phase-mismatch', (id) => text(id, 'lobby', ['pa', 'pb'])),
  caseFor('phase-finished-in-active-row', (id) => text(id, 'finished', ['pa', 'pb'])),
  caseFor('lobby-row-in-progress-phase', (id) => g(id), 'lobby'),
  caseFor('matchId-mismatch', (id) => text(id + 'x', 'in-progress', ['pa', 'pb'])),
  caseFor('matchId-number', (id) => mutate(id, (s) => { s.matchId = 7 })),
  caseFor('dup-seat', (id) => mutate(id, (s) => { s.state.seats = ['pa', 'pa'] })),
  caseFor('empty-seat-id', (id) => mutate(id, (s) => { s.state.seats = ['pa', ' ']; s.state.status = { pa: 'active', ' ': 'active' } })),
  caseFor('long-seat-id', (id) => mutate(id, (s) => { const L = 'x'.repeat(129); s.state.seats = ['pa', L]; s.state.status = { pa: 'active', [L]: 'active' } })),
  caseFor('seat-128', (id) => mutate(id, (s) => { const L = 'pa' + 'x'.repeat(126); s.state.seats = [L, 'pb']; s.state.status = { [L]: 'active', pb: 'active' } })),
  caseFor('five-seats', (id) => mutate(id, (s) => { s.state.seats = ['pa', 'pb', 'pc', 'pd', 'pe']; s.state.status = Object.fromEntries(s.state.seats.map((x: string) => [x, 'active'])) })),
  caseFor('zero-seats', (id) => mutate(id, (s) => { s.state.seats = []; s.state.status = {} })),
  caseFor('status-bad-value', (id) => swap(g(id), '"pa":"active"', '"pa":"zombie"')),
  caseFor('status-number-value', (id) => swap(g(id), '"pa":"active"', '"pa":1')),
  caseFor('status-extra-key', (id) => swap(g(id), '"status":{', '"status":{"ghost":"active",')),
  caseFor('status-missing-key', (id) => mutate(id, (s) => { delete s.state.status.pb; s.state.status.pz = 'active' })),
  caseFor('status-exited', (id) => swap(g(id), '"pa":"active"', '"pa":"exited"')),
  caseFor('status-absent', (id) => swap(g(id), '"pa":"active"', '"pa":"absent"')),
  caseFor('status-eliminated', (id) => swap(g(id), '"pa":"active"', '"pa":"eliminated"')),
  caseFor('seat-number', (id) => mutate(id, (s) => { s.state.seats = ['pa', 7] })),
  caseFor('proto-seat', (id) => swap(mutate(id, (s) => { s.state.seats = ['pa', '__proto__'] }), '"status":{', '"status":{"__proto__":"active",')),
  caseFor('garbage-ledger-valid-json', (id) => mutate(id, (s) => { s.state.ledger = [{ nonsense: true }]; s.state.processedCommands = 'x' })),
  caseFor('huge-number-outside', (id) => swap(g(id), '"ledger":[', '"ledger":[1e400,')),
  caseFor('lone-surrogate-outside', (id) => swap(g(id), '"ledger":[', `"ledger":["${B}ud800",`)),
  // ── Етап 6Б7Б: целеви ──
  caseFor('esc-key-matchId', (id) => swap(g(id), '"matchId"', `"${B}u006datchId"`)),
  caseFor('esc-key-formatVersion', (id) => swap(g(id), '"formatVersion"', `"${B}u0066ormatVersion"`)),
  caseFor('esc-key-state', (id) => swap(g(id), '"state"', `"st${B}u0061te"`)),
  caseFor('esc-key-phase', (id) => swap(g(id), '"phase"', `"${B}u0070hase"`)),
  caseFor('esc-key-seats', (id) => swap(g(id), '"seats"', `"se${B}u0061ts"`)),
  caseFor('esc-key-status', (id) => swap(g(id), '"status"', `"st${B}u0061tus"`)),
  caseFor('esc-key-solidus-in-key', (id) => swap(g(id), '"ledger"', `"led${B}/ger"`)),
  caseFor('esc-dup-matchId-escaped-first', (id) => swap(g(id), '{', `{"${B}u006datchId":"stale",`)),
  caseFor('esc-dup-matchId-escaped-last', (id) => g(id).replace(/}$/, `,"${B}u006datchId":"stale"}`)),
  caseFor('esc-dup-matchId-upper-hex', (id) => g(id).replace(/}$/, `,"${B}u006DatchId":"stale"}`)),
  caseFor('esc-dup-state-both-escaped', (id) => swap(g(id), '{', `{"st${B}u0061te":{"phase":"in-progress","seats":["pc"],"status":{"pc":"active"}},`)),
  caseFor('esc-dup-phase', (id) => g(id).replace('"state":{', `"state":{"ph${B}u0061se":"lobby",`)),
  caseFor('esc-dup-seats-last-wins', (id) => swap(g(id), '"status":{', `"s${B}u0065ats":["pc","pd"],"status":{`)),
  caseFor('esc-dup-status-in-status', (id) => swap(g(id), '"status":{"pa":"active"', `"status":{"pa":"exited","p${B}u0061":"active"`)),
  caseFor('esc-dup-status-in-status-bad-last', (id) => swap(g(id), '"status":{"pa":"active"', `"status":{"pa":"active","p${B}u0061":"zombie"`)),
  caseFor('nul-in-seat-id', (id) => mutate(id, (s) => { s.state.seats = ['pa', 'p\u0000b']; s.state.status = { pa: 'active', 'p\u0000b': 'active' } })),
  caseFor('nul-key-near-matchId', (id) => swap(g(id), '{', `{"match${B}u0000Id":"stale",`)),
  caseFor('nul-key-near-status', (id) => swap(g(id), '"state":{', `"state":{"status${B}u0000":{"pa":"exited"},`)),
  caseFor('nul-key-suffix-matchId', (id) => swap(g(id), '{', `{"matchId${B}u0000":"stale",`)),
  caseFor('nul-key-suffix-phase-after', (id) => g(id).replace('"state":{', `"state":{"phase${B}u0000x":"lobby",`)),
  caseFor('nul-key-suffix-seats', (id) => swap(g(id), '"state":{', `"state":{"seats${B}u0000":["pc"],`)),
  caseFor('nul-key-suffix-state', (id) => swap(g(id), '{', `{"state${B}u0000":{"phase":"in-progress","seats":["pc"],"status":{"pc":"active"}},`)),
  caseFor('nul-key-outside-levels', (id) => swap(g(id), '"ledger":[', `"ledger":[{"a${B}u0000":1},`)),
  caseFor('nul-only-seat-id', (id) => mutate(id, (s) => { s.state.seats = ['pa', '\u0000']; s.state.status = { pa: 'active', '\u0000': 'active' } })),
  caseFor('unicode-seat-ids', (id) => mutate(id, (s) => { s.state.seats = ['pa', 'Иван 😀 ‮ab‬ é ' + String.fromCharCode(0x2028)]; s.state.status = Object.fromEntries(s.state.seats.map((x: string) => [x, 'active'])) })),
  caseFor('escaped-nonbmp-seat-id', (id) => swap(mutate(id, (s) => { s.state.seats = ['pa', 'Q']; s.state.status = { pa: 'active', Q: 'active' } }), '["pa","Q"]', `["pa","${B}ud83d${B}ude00"]`).replace('"Q":"active"', '"😀":"active"')),
  caseFor('lone-surrogate-seat-id', (id) => swap(mutate(id, (s) => { s.state.seats = ['pa', 'Q']; s.state.status = { pa: 'active', Q: 'active' } }), '["pa","Q"]', `["pa","${B}udc00"]`).replace('"Q":"active"', `"${B}udc00":"active"`)),
  caseFor('escaped-seat-vs-raw-status-key', (id) => swap(g(id), '["pa","pb"]', `["${B}u0070a","pb"]`)),
  caseFor('whitespace-seat-id-unicode', (id) => mutate(id, (s) => { s.state.seats = ['pa', String.fromCharCode(0x3000)]; s.state.status = { pa: 'active', [String.fromCharCode(0x3000)]: 'active' } })),
  ...['1.0', '1e0', '1E0', '10e-1', '0.1e1', '1.00000000000000001', '1.0000000000000002', '9007199254740993', '-1', '0', '-0', 'true', 'false', 'null', '"1"', '[1]', '{}', '1e400']
    .map((v) => caseFor(`formatVersion=${v}`, (id) => swap(g(id), '"formatVersion":1', `"formatVersion":${v}`))),
  caseFor('revision-huge-outside', (id) => swap(g(id), '"revision":', '"revision":123456789012345678901234567890,"revisionX":')),
]
// повреден ред преди и след валидния мач на търсения профил (ред по match_id)
const searched = text('m5-valid', 'in-progress', ['ps', 'pt'])
cases.push({ label: 'corrupt-before-valid-of-searched', rows: [['m0-corrupt', 'in-progress', g('m0-corrupt').slice(0, -3)], ['m5-valid', 'in-progress', searched]] })
cases.push({ label: 'corrupt-after-valid-of-searched', rows: [['m5-valid', 'in-progress', searched], ['m9-corrupt', 'in-progress', g('m9-corrupt').slice(0, -3)]] })
cases.push({ label: 'membership-bad-after-valid-of-searched', rows: [['m5-valid', 'in-progress', searched], ['m9-bad', 'in-progress', text('m9-bad', 'lobby', ['pq'])]] })
cases.push({ label: 'dup-fallback-before-valid-of-searched', rows: [['m0-dup', 'in-progress', swap(g('m0-dup'), '{', '{"matchId":"stale",')], ['m5-valid', 'in-progress', searched]] })
cases.push({ label: 'searched-in-two-matches-first-wins', rows: [['m5-valid', 'in-progress', searched], ['m6-also', 'in-progress', text('m6-also', 'in-progress', ['ps', 'pu'])]] })
cases.push({ label: 'searched-exited-then-active', rows: [['m5-valid', 'in-progress', text('m5-valid', 'in-progress', ['ps', 'pt'], { ps: 'exited', pt: 'active' })], ['m6-also', 'in-progress', text('m6-also', 'in-progress', ['ps', 'pu'])]] })
cases.push({ label: 'no-active-rows', rows: [] })

const profiles = ['pa', 'pb', 'pc', 'pz', 'py', 'ps', 'pt', 'nobody', '__proto__', 'p\u0000b', '😀']
let projectionRows = 0, fallbackCases = 0
await check(`[1] диференциален корпус: ${cases.length} случая × ${profiles.length} профила + listActiveMatchCommitments — проекция ≡ legacy ≡ еталон`, async () => {
  const mismatches: string[] = []
  for (const c of cases) {
    const path = await freshDb()
    const db = new DatabaseSync(path)
    db.exec('PRAGMA ignore_check_constraints = ON')
    const ins = db.prepare('INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json) VALUES (?, 1, 1, ?, ?)')
    for (const [id, status, json] of c.rows) ins.run(id, status, json)
    db.close()
    const projected = await createSvaraMatchSnapshotStore(path)
    const legacy = await createSvaraMatchSnapshotStore(path, { commitmentScan: 'legacy' })
    assert.equal(projected.getCommitmentScanModeForServer(), 'projection')
    assert.equal(legacy.getCommitmentScanModeForServer(), 'legacy')
    const ref = referenceScan(path)
    for (const pid of profiles) {
      const expected = outcome(() => ref.find(pid)).replace('THROW', 'THROW:invalid-snapshot').replace('THROW:invalid-snapshot:invalid-snapshot', 'THROW:invalid-snapshot')
      for (const [name, store] of [['projection', projected], ['legacy', legacy]] as const) {
        const got = outcome(() => store.findActiveMatchId(pid))
        if (got !== expected) mismatches.push(`${c.label} ${JSON.stringify(pid)} ${name}: ${got} ≠ ${expected}`)
      }
    }
    const expectedAll = outcome(() => ref.all()).replace(/^THROW$/, 'THROW:invalid-snapshot')
    for (const [name, store] of [['projection', projected], ['legacy', legacy]] as const) {
      const got = outcome(() => store.listActiveMatchCommitments!())
      if (got !== expectedAll) mismatches.push(`${c.label} commitments ${name}: ${got} ≠ ${expectedAll}`)
    }
    // кои редове минават по стария път (само за отчета)
    const probe = new DatabaseSync(path, { readOnly: true })
    const fb = probe.prepare(`SELECT COUNT(*) n FROM svara_match_snapshots WHERE match_status IN ('lobby','in-progress') AND NOT (json_valid(snapshot_json)
      AND (SELECT COUNT(*) - COUNT(DISTINCT key) FROM json_each(snapshot_json) WHERE key IN ('formatVersion','matchId','state')) = 0
      AND (SELECT COUNT(*) - COUNT(DISTINCT key) FROM json_each(snapshot_json, '$.state') WHERE key IN ('phase','seats','status')) = 0
      AND (SELECT COUNT(*) FROM json_each(snapshot_json) WHERE instr(key, char(0)) > 0) = 0 AND (SELECT COUNT(*) FROM json_each(snapshot_json, '$.state') WHERE instr(key, char(0)) > 0) = 0)`).get() as { n: number }
    probe.close()
    if (fb.n > 0) fallbackCases++
    projectionRows += c.rows.length - fb.n
    projected.close(); legacy.close()
  }
  assert.deepEqual(mismatches, [])
  console.log(`         ${cases.length} случая; ${fallbackCases} с ред по стария път; ${projectionRows} реда през проекцията`)
})

await check('[2] самопроверка: вграденият SQLite → true; липсваща функция / пропуснат дубликат / приет JSON5 / грешна стойност → false', async () => {
  const path = await freshDb()
  const db = new DatabaseSync(path)
  assert.equal(detectSvaraCommitmentProjectionSupport(db), true)
  // липсваща функция (напр. стар SQLite без jsonb)
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: (sql: string) => db.prepare(sql.replaceAll('jsonb(', 'jsonb_missing(')) } as any), false)
  // проекция, която „пропуска“ дубликат (никога не връща целия текст)
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: (sql: string) => db.prepare(sql.replace('CASE WHEN b IS NOT NULL AND ambiguous_keys = 0', 'CASE WHEN b IS NOT NULL').replace('CASE WHEN b IS NULL OR ambiguous_keys <> 0 THEN snapshot_json END', 'CASE WHEN b IS NULL THEN snapshot_json END')) } as any), false)
  // „приема JSON5“: json_valid заменен с винаги 1
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: (sql: string) => db.prepare(sql.replace('CASE WHEN json_valid(snapshot_json) THEN jsonb(snapshot_json) END', 'CASE WHEN 1 THEN jsonb(snapshot_json, 2) END')) } as any), false)
  // пропуснато откриване на ключ с U+0000
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: (sql: string) => db.prepare(sql.replaceAll('+ COUNT(CASE WHEN instr(key, char(0)) > 0 THEN 1 END)', '')) } as any), false)
  // грешна стойност от проекцията
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: (sql: string) => db.prepare(sql.replace("'$.state.phase'", "'$.state.phaseX'")) } as any), false)
  // prepare хвърля изцяло
  assert.equal(detectSvaraCommitmentProjectionSupport({ prepare: () => { throw new Error('no such function: json_valid') } } as any), false)
  db.close()
})

await check('[3] EXPLAIN: проекцията търси по частичния индекс на активните мачове (без SCAN)', async () => {
  const path = await freshDb()
  const db = new DatabaseSync(path)
  const source = (await import('node:fs')).readFileSync(new URL('../src/db/svaraActiveCommitmentScan.ts', import.meta.url), 'utf8')
  assert.match(source, /match_status IN \('lobby', 'in-progress'\)/)
  const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT match_id FROM svara_match_snapshots WHERE match_status IN ('lobby', 'in-progress')`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
  assert.match(plan, /idx_svara_match_snapshots_active/)
  assert.doesNotMatch(plan, /SCAN svara_match_snapshots/)
  db.close()
})

await check('[4] грешка при четене (затворена база) → SvaraPersistenceError и в двата режима', async () => {
  const path = await freshDb()
  for (const mode of ['auto', 'legacy'] as const) {
    const store = await createSvaraMatchSnapshotStore(path, { commitmentScan: mode })
    store.close()
    assert.throws(() => store.findActiveMatchId('pa'), SvaraPersistenceError)
    assert.throws(() => store.listActiveMatchCommitments!(), SvaraPersistenceError)
  }
})

await check('[5] реални мачове през runtime-а (лоби + започнали, с история): еднакви резултати', async () => {
  const path = await freshDb()
  const store = await createSvaraMatchSnapshotStore(path)
  const runtime = createSvaraMatchRuntime({ persistence: store, now: () => Date.now() })
  const players: string[] = []
  for (let i = 0; i < 12; i++) {
    const id = randomUUID(), a = `r-a-${i}`, b = `r-b-${i}`
    players.push(a, b)
    runtime.registerMatch({ matchId: id, creator: { playerId: a }, capacity: 2, entryFee: 5000, entryPercent: 1, startMode: i % 3 === 0 ? 'manual' : 'auto' })
    if (i % 3 !== 0) runtime.executeParticipantCommand(id, { playerId: b }, `j-${i}`, { type: 'join-seat' })
  }
  const legacy = await createSvaraMatchSnapshotStore(path, { commitmentScan: 'legacy' })
  const ref = referenceScan(path)
  for (const pid of [...players, 'nobody']) {
    assert.equal(store.findActiveMatchId(pid), ref.find(pid))
    assert.equal(legacy.findActiveMatchId(pid), ref.find(pid))
  }
  assert.deepEqual([...store.listActiveMatchCommitments!()], [...ref.all()])
  store.close(); legacy.close()
})

for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: WAL */ } }
console.log(`\nSvara commitment projection: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1

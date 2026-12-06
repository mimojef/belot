// [slow-loop] — SQLite измерване (sqliteTiming.ts): същото поведение на
// run/get/all/iterate/exec/prepare, lazy итерация, транзакции, грешки, this,
// без двойно броене на вложени заявки, label-и без SQL текст/параметри.
//   npx tsx scripts/checkSqliteTiming.ts
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { deriveSqliteStatementLabel, installSqliteTiming } from '../src/monitoring/sqliteTiming.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) { passed += 1; console.log(`  ok ${label}`) } else { failed += 1; console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`) }
}

type Proto = Record<string, (...args: unknown[]) => unknown>
const statementProto = StatementSync.prototype as unknown as Proto
const databaseProto = DatabaseSync.prototype as unknown as Proto
const probeIterator = new DatabaseSync(':memory:').prepare('SELECT 1').iterate()
const iteratorProto = Object.getPrototypeOf(probeIterator) as Proto
const originals = {
  run: statementProto.run, get: statementProto.get, all: statementProto.all, iterate: statementProto.iterate,
  exec: databaseProto.exec, prepare: databaseProto.prepare, next: iteratorProto.next,
}
const descriptorsBefore = Object.fromEntries(
  ([['run', statementProto], ['get', statementProto], ['all', statementProto], ['iterate', statementProto], ['exec', databaseProto], ['prepare', databaseProto], ['next', iteratorProto]] as const)
    .map(([key, proto]) => {
      const { value: _value, ...rest } = Object.getOwnPropertyDescriptor(proto, key)!
      return [key, rest]
    }),
)

function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: String(error) }
  const e = error as Error & { code?: unknown; errcode?: unknown; errstr?: unknown }
  return { ctor: e.constructor.name, name: e.name, message: e.message, code: e.code, errcode: e.errcode, errstr: e.errstr }
}
function attempt(fn: () => unknown): unknown {
  try { return { ok: fn() } } catch (error) { return { error: describeError(error) } }
}
function jsonSafe(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v === undefined ? '__undefined__' : v))
}

// Сценарий, който упражнява всички обвити методи; връща сериализуема следа.
function scenario(): unknown[] {
  const trace: unknown[] = []
  const db = new DatabaseSync(':memory:')
  let probeCalls = 0
  db.function('probe', (x: unknown) => { probeCalls += 1; return x as number })
  trace.push(['exec-create', attempt(() => db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT UNIQUE, v REAL); CREATE INDEX t_v ON t(v);'))])
  const insert = db.prepare('INSERT INTO t(name, v) VALUES (?, ?)')
  trace.push(['prepare-instance', insert instanceof StatementSync, Object.getPrototypeOf(insert) === StatementSync.prototype])
  for (let i = 1; i <= 5; i += 1) trace.push(['run', attempt(() => insert.run(`n${i}`, i * 1.5))])
  const named = db.prepare('INSERT INTO t(name, v) VALUES ($name, $v)')
  trace.push(['run-named', attempt(() => named.run({ $name: 'named', $v: 9 }))])
  trace.push(['run-unique-violation', attempt(() => insert.run('n1', 1))])
  trace.push(['run-wrong-arg', attempt(() => insert.run({ bad: 1 } as never))])
  const byName = db.prepare('SELECT id, name, v FROM t WHERE name = ?')
  trace.push(['get', attempt(() => byName.get('n2'))])
  trace.push(['get-missing', attempt(() => byName.get('zzz'))])
  const all = db.prepare('SELECT id, name FROM t ORDER BY id')
  trace.push(['all', attempt(() => all.all())])
  all.setReturnArrays(true)
  trace.push(['all-arrays', attempt(() => all.all())])
  all.setReturnArrays(false)
  const big = db.prepare('SELECT count(*) AS c FROM t')
  big.setReadBigInts(true)
  trace.push(['get-bigint', attempt(() => big.get())])

  // Lazy итерация: функцията в SELECT се вика само при next().
  const lazy = db.prepare('SELECT probe(id) AS p FROM t ORDER BY id')
  const iterator = lazy.iterate() as IterableIterator<unknown> & { return?: () => unknown }
  trace.push(['iterate-proto', Object.getPrototypeOf(iterator) === iteratorProto, typeof iterator[Symbol.iterator] === 'function'])
  trace.push(['lazy-before-next', probeCalls])
  trace.push(['next-1', attempt(() => iterator.next())])
  trace.push(['lazy-after-1', probeCalls])
  trace.push(['next-2', attempt(() => iterator.next())])
  trace.push(['return', attempt(() => iterator.return?.())])
  trace.push(['next-after-return', attempt(() => iterator.next())])
  trace.push(['lazy-after-return', probeCalls])
  const rows: unknown[] = []
  for (const row of lazy.iterate()) { rows.push(row); if (rows.length === 3) break }
  trace.push(['for-of-break', rows, probeCalls])
  const full: unknown[] = []
  for (const row of lazy.iterate()) full.push(row)
  trace.push(['for-of-full', full.length, probeCalls])
  const helper = lazy.iterate() as unknown as { toArray?: () => unknown[] }
  if (typeof helper.toArray === 'function') trace.push(['iterator-helper-toArray', attempt(() => helper.toArray!().length)])

  // Транзакции и savepoint-и.
  const count = db.prepare('SELECT count(*) AS c FROM t')
  trace.push(['tx-begin', attempt(() => db.exec('BEGIN IMMEDIATE')), db.isTransaction])
  trace.push(['tx-insert', attempt(() => insert.run('tx1', 1))])
  trace.push(['tx-rollback', attempt(() => db.exec('ROLLBACK')), db.isTransaction, count.get()])
  trace.push(['tx-commit', attempt(() => { db.exec('BEGIN'); insert.run('tx2', 2); db.exec('COMMIT') }), count.get()])
  trace.push(['savepoint', attempt(() => { db.exec('SAVEPOINT a'); insert.run('sp', 3); db.exec('ROLLBACK TO a'); db.exec('RELEASE a') }), count.get()])
  trace.push(['commit-without-tx', attempt(() => db.exec('COMMIT'))])

  // Грешки при prepare/exec, затворен statement.
  trace.push(['prepare-syntax', attempt(() => db.prepare('SELEC nope'))])
  trace.push(['exec-syntax', attempt(() => db.exec('CREATE TABL x(a)'))])
  trace.push(['prepare-no-table', attempt(() => db.prepare('SELECT * FROM missing_table'))])

  // this контекст: методът на един statement, извикан върху друг.
  const other = db.prepare('SELECT name FROM t WHERE id = ?')
  trace.push(['this-other', attempt(() => (byName.get as (...a: unknown[]) => unknown).call(other, 1))])
  trace.push(['this-illegal-get', attempt(() => (StatementSync.prototype.get as (...a: unknown[]) => unknown).call({}))])
  trace.push(['this-illegal-run', attempt(() => (StatementSync.prototype.run as (...a: unknown[]) => unknown).call(null))])
  trace.push(['this-illegal-exec', attempt(() => DatabaseSync.prototype.exec.call({} as never, 'SELECT 1'))])
  trace.push(['this-illegal-prepare', attempt(() => DatabaseSync.prototype.prepare.call({} as never, 'SELECT 1'))])
  trace.push(['this-illegal-next', attempt(() => iteratorProto.next!.call({}))])

  db.close()
  trace.push(['closed-db-prepare', attempt(() => db.prepare('SELECT 1'))])
  trace.push(['closed-db-exec', attempt(() => db.exec('SELECT 1'))])
  trace.push(['closed-db-run', attempt(() => insert.run('x', 1))])
  return trace
}

console.log('\n[1] deriveSqliteStatementLabel — само глагол + таблица')
{
  const cases: Array<[unknown, string]> = [
    ['SELECT a FROM topic_messages WHERE id = ?', 'select.topic_messages'],
    ['  -- comment\n /* x */ select * from "main"."profiles" p', 'select.profiles'],
    ['INSERT OR REPLACE INTO room_snapshots(a) VALUES (?)', 'insert.room_snapshots'],
    ['REPLACE INTO kv VALUES (1)', 'replace.kv'],
    ['UPDATE OR IGNORE wallets SET balance = 5', 'update.wallets'],
    ['DELETE FROM sessions WHERE token = \'SECRET_TOKEN\'', 'delete.sessions'],
    ['WITH x AS (SELECT 1) SELECT * FROM ledger', 'with.ledger'],
    ['SELECT (SELECT 1) AS a, b FROM (SELECT * FROM inner_t) q', 'select.inner_t'],
    ['BEGIN IMMEDIATE', 'begin.immediate'],
    ['COMMIT', 'commit'],
    ['ROLLBACK TO a', 'rollback'],
    ['SAVEPOINT secret_name', 'savepoint'],
    ['PRAGMA main.journal_mode = WAL', 'pragma.journal_mode'],
    ['CREATE UNIQUE INDEX IF NOT EXISTS idx ON t(a)', 'create.index'],
    ['SELECT 1', 'select'],
    ['   ', 'empty'],
    ['hello world', 'other'],
    [42, 'unknown'],
    [`SELECT * FROM ${'x'.repeat(200)}`, `select.${'x'.repeat(40)}`],
  ]
  for (const [sql, expected] of cases) {
    const got = deriveSqliteStatementLabel(sql)
    check(`${JSON.stringify(sql).slice(0, 60)} → ${expected}`, got === expected, got)
  }
}

console.log('\n[2] Поведение: следата без и със измерване е идентична')
const baselineTrace = jsonSafe(scenario())
const records: Array<[string, number]> = []
const installation = installSqliteTiming((label, durationMs) => { records.push([label, durationMs]) })
check('инсталирано', installation !== null)
check('второ инсталиране → null (без двойна обвивка)', installSqliteTiming(() => {}) === null)
const patchedTrace = jsonSafe(scenario())
check('следата е идентична (резултати, грешки, lazy, транзакции, this)', baselineTrace === patchedTrace,
  baselineTrace === patchedTrace ? '' : firstDiff(baselineTrace, patchedTrace))
function firstDiff(a: string, b: string): string {
  let i = 0
  while (i < a.length && a[i] === b[i]) i += 1
  return `@${i}: ${a.slice(Math.max(0, i - 80), i + 80)} ≠ ${b.slice(Math.max(0, i - 80), i + 80)}`
}
check('сценарият изпълнява грешките (не е празен)', baselineTrace.includes('SQLITE_CONSTRAINT') || baselineTrace.includes('UNIQUE'), baselineTrace.slice(0, 200))
check('lazy: преди next() функцията не е викана', baselineTrace.includes('["lazy-before-next",0]'))

console.log('\n[3] Обвивките пазят дескриптори, name и length')
{
  const now = { run: statementProto.run, get: statementProto.get, all: statementProto.all, iterate: statementProto.iterate, exec: databaseProto.exec, prepare: databaseProto.prepare, next: iteratorProto.next }
  for (const key of Object.keys(originals) as Array<keyof typeof originals>) {
    check(`${key}: обвит`, now[key] !== originals[key])
    check(`${key}: name/length`, now[key]!.name === originals[key]!.name && now[key]!.length === originals[key]!.length, `${now[key]!.name}/${now[key]!.length}`)
    const proto = key === 'exec' || key === 'prepare' ? databaseProto : key === 'next' ? iteratorProto : statementProto
    const { value: _value, ...rest } = Object.getOwnPropertyDescriptor(proto, key)!
    check(`${key}: дескриптор`, JSON.stringify(rest) === JSON.stringify(descriptorsBefore[key]), JSON.stringify(rest))
  }
}

console.log('\n[4] Измервания: label-и по метод, всички стъпки на итерацията')
{
  const labels = new Set(records.map(([label]) => label))
  for (const expected of ['exec.create.table', 'prepare.insert.t', 'run.insert.t', 'get.select.t', 'all.select.t', 'iterate.select.t', 'step.select.t', 'exec.begin.immediate', 'exec.rollback', 'exec.commit', 'exec.savepoint', 'exec.release']) {
    check(`има ${expected}`, labels.has(expected), [...labels].join(','))
  }
  check('продължителностите са крайни и >= 0', records.every(([, d]) => Number.isFinite(d) && d >= 0))
  check('всички label-и са безопасни (без интервали/кавички, <= 64)', records.every(([label]) => /^[A-Za-z0-9_.:-]{1,64}$/.test(label)), [...labels].filter((l) => !/^[A-Za-z0-9_.:-]{1,64}$/.test(l)).join(','))
  check('грешните заявки също се измерват (prepare на липсваща таблица)', labels.has('prepare.select.missing_table'))

  records.length = 0
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE s(a)')
  const ins = db.prepare('INSERT INTO s VALUES (?)')
  for (let i = 0; i < 4; i += 1) ins.run(i)
  records.length = 0
  const rows = [...db.prepare('SELECT a FROM s').iterate()]
  const steps = records.filter(([l]) => l === 'step.select.s').length
  check('итерация: 4 реда → 5 стъпки (вкл. done)', rows.length === 4 && steps === 5, `${rows.length}/${steps}`)

  console.log('\n[5] Без SQL текст и параметри в label-ите')
  records.length = 0
  db.exec('CREATE TABLE vault(name TEXT)')
  db.prepare('INSERT INTO vault VALUES (?)').run('SECRET_PARAM_123')
  db.prepare("SELECT * FROM vault WHERE name = 'SECRET_LITERAL'").all()
  db.exec("INSERT INTO vault VALUES ('SECRET_EXEC_LITERAL')")
  check('няма стойност/литерал в label-ите', records.length === 6 && records.every(([label]) => !/SECRET/i.test(label)), records.map(([l]) => l).join(','))

  console.log('\n[6] Вложени SQLite извиквания — без двойно броене')
  db.function('inner_query', () => { db.prepare('SELECT count(*) FROM s').get(); return 1 })
  const outer = db.prepare('SELECT inner_query() AS x')
  records.length = 0
  outer.get()
  check('записано е само външното get', records.length === 1 && records[0]![0] === 'get.select', records.map(([l]) => l).join(','))

  db.close()
}

console.log('\n[7] Statement, подготвен преди инсталирането → label от sourceSQL; хвърлящ sink')
installation?.uninstall()
{
  const early = new DatabaseSync(':memory:')
  early.exec('CREATE TABLE e(a)')
  const stmt = early.prepare('INSERT INTO e VALUES (?)')
  const records2: string[] = []
  const second = installSqliteTiming((label) => {
    records2.push(label)
    throw new Error('sink failure')
  })
  let result: unknown
  let threw = false
  try { result = stmt.run(7) } catch { threw = true }
  check('хвърлящ sink: заявката минава и връща резултата', !threw && (result as { changes?: number })?.changes === 1)
  check('label от sourceSQL', records2.includes('run.insert.e'), records2.join(','))
  second?.uninstall()
  early.close()
}

console.log('\n[8] uninstall връща оригиналите')
{
  check('run', statementProto.run === originals.run)
  check('get', statementProto.get === originals.get)
  check('all', statementProto.all === originals.all)
  check('iterate', statementProto.iterate === originals.iterate)
  check('exec', databaseProto.exec === originals.exec)
  check('prepare', databaseProto.prepare === originals.prepare)
  check('next', iteratorProto.next === originals.next)
  const records3: string[] = []
  const again = installSqliteTiming((label) => records3.push(label))
  check('след uninstall може да се инсталира отново', again !== null)
  again?.uninstall()
  const after = new DatabaseSync(':memory:')
  after.exec('SELECT 1')
  check('след uninstall няма записи', records3.length === 0)
  after.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

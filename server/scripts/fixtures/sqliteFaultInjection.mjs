// Етап 9Д.2 — контролирано fault injection на границата на node:sqlite
// (StatementSync.run/get/all/iterate и DatabaseSync.exec) САМО в тестов
// процес: импортира се от тестовете или се подава с --import на сървърно
// копие в тестова директория. Никой production модул не го импортира.
//
// Грешките са СИМУЛИРАНИ: обект Error със същата форма като грешките на
// node:sqlite (code 'ERR_SQLITE_ERROR', числов errcode, errstr) и маркер
// simulated: true. SQLite не изпълнява засегнатата заявка (правилото се
// проверява преди извикването) — освен при { after: true }, където заявката
// СЕ изпълнява и грешката идва след нея (напр. „COMMIT с неясен резултат“).
import { DatabaseSync, StatementSync } from 'node:sqlite'

const rules = []
let installed = false

export function makeSimulatedSqliteError(errcode, errstr) {
  const error = new Error(errstr)
  error.code = 'ERR_SQLITE_ERROR'
  error.errcode = errcode
  error.errstr = errstr
  error.simulated = true
  return error
}

// { autoRollback: true } (само за DatabaseSync.exec): преди грешката връзката
// изпълнява РЕАЛЕН ROLLBACK — симулира транзакция, която SQLite сам е
// прекратил (напр. при IOERR/FULL по време на COMMIT).
function check(sql, method, phase, database, args) {
  for (const rule of rules) {
    if (rule.remaining === 0) continue
    if ((rule.after === true) !== (phase === 'after')) continue
    if (rule.methods && !rule.methods.includes(method)) continue
    if (!rule.sql.test(sql)) continue
    // { args: RegExp } — и параметрите на заявката трябва да съвпаднат (напр.
    // само записът на приключил мач: '"status":"finished"').
    if (rule.args && !rule.args.test(JSON.stringify(args ?? []))) continue
    // { skip: N } — първите N съвпадения минават нормално (напр. „провали само
    // проверката СЛЕД транзакцията, не същата заявка вътре в нея“).
    if (rule.skip > 0) { rule.skip -= 1; continue }
    if (rule.remaining > 0) rule.remaining -= 1
    rule.hits += 1
    // { arm: {...} } — съвпадението не хвърля, а добавя ново правило (напр.
    // „следващият COMMIT“ — синхронно е COMMIT-ът на същата транзакция).
    if (rule.arm) { for (const armed of [].concat(rule.arm)) addSqliteFault({ ...armed, sql: new RegExp(armed.sql, armed.flags ?? '') }); continue }
    if (rule.autoRollback === true && database !== undefined && database.isTransaction) originalExecRef.call(database, 'ROLLBACK')
    throw makeSimulatedSqliteError(rule.errcode, rule.errstr)
  }
}
let originalExecRef = null

export function installSqliteFaultInjection() {
  if (installed) return
  installed = true
  for (const method of ['run', 'get', 'all', 'iterate']) {
    const original = StatementSync.prototype[method]
    StatementSync.prototype[method] = function (...args) {
      check(this.sourceSQL, method, 'before', undefined, args)
      const result = original.apply(this, args)
      check(this.sourceSQL, method, 'after', undefined, args)
      return result
    }
  }
  const originalExec = DatabaseSync.prototype.exec
  originalExecRef = originalExec
  DatabaseSync.prototype.exec = function (sql) {
    check(sql, 'exec', 'before', this)
    const result = originalExec.call(this, sql)
    check(sql, 'exec', 'after', this)
    return result
  }
}

/** rule: { id, sql: RegExp, errcode, errstr, remaining (-1 = без лимит), methods?, after? } */
export function addSqliteFault(rule) {
  rules.push({ remaining: -1, hits: 0, skip: 0, ...rule })
}
export function clearSqliteFaults() {
  const summary = rules.map((rule) => ({ id: rule.id, hits: rule.hits }))
  rules.length = 0
  return summary
}

// Сървърно копие, начални правила за СТУДЕН СТАРТ (преди IPC е възможен): само за теста.
// SQLITE_FAULT_INITIAL_RULES = JSON [{ sql, flags?, errcode, errstr, remaining?, methods? }]
if (process.env.SQLITE_FAULT_INITIAL_RULES) {
  installSqliteFaultInjection()
  for (const rule of JSON.parse(process.env.SQLITE_FAULT_INITIAL_RULES)) addSqliteFault({ id: rule.id ?? 'initial', ...rule, sql: new RegExp(rule.sql, rule.flags ?? '') })
}

// Сървърно копие: управление по IPC (само ако процесът е стартиран с IPC канал
// и SQLITE_FAULT_INJECTION_IPC=1 — задава се единствено от теста).
if (process.env.SQLITE_FAULT_INJECTION_IPC === '1' && typeof process.send === 'function') {
  installSqliteFaultInjection()
  process.on('message', (message) => {
    if (message === null || typeof message !== 'object' || message.kind !== 'sqlite-fault') return
    if (message.action === 'add') {
      addSqliteFault({ ...message.rule, sql: new RegExp(message.rule.sql, message.rule.flags ?? ''), ...(message.rule.args ? { args: new RegExp(message.rule.args) } : {}) })
      process.send({ kind: 'sqlite-fault-ack', id: message.id })
    } else if (message.action === 'status') {
      process.send({ kind: 'sqlite-fault-ack', id: message.id, summary: rules.map((rule) => ({ id: rule.id, hits: rule.hits })) })
    } else if (message.action === 'clear') {
      process.send({ kind: 'sqlite-fault-ack', id: message.id, summary: clearSqliteFaults() })
    }
  })
  // IPC каналът не бива да държи процеса жив сам по себе си.
  process.channel?.unref?.()
}

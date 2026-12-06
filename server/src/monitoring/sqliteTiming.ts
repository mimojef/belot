// [slow-loop] диагностика — измерване на синхронните node:sqlite операции на
// главната нишка (DatabaseSync/StatementSync са синхронни: заявката и fsync на
// COMMIT блокират event loop-а). Инсталира се ВЕДНЪЖ при старт като обвивка
// върху прототипите — не се пипа нито една заявка в кода.
//
// Измерва реалното изпълнение:
//   - StatementSync.prototype.run / get / all — цялото изпълнение;
//   - StatementSync.prototype.iterate — самото извикване (bind/reset), а всяка
//     следваща стъпка на lazy итерацията — StatementSyncIterator.prototype.next
//     (label 'step.*'); итераторът е СЪЩИЯТ обект, без буфериране на редове;
//   - DatabaseSync.prototype.exec — включително BEGIN/COMMIT (fsync);
//   - DatabaseSync.prototype.prepare — компилирането на заявката.
//
// Поведението е непроменено: обвивката вика оригинала с Reflect.apply и
// същия `this`/аргументи, връща точно неговия резултат и пропуска точно
// неговата грешка (записът е във finally и самият той никога не хвърля).
// Свойствата на прототипите запазват дескрипторите си (writable/enumerable/
// configurable), а обвивките — name/length на оригинала.
//
// Без двойно броене: вложено SQLite извикване (напр. заявка от потребителска
// SQL функция) не се записва отделно — броят се само най-външните.
//
// Label = '<метод>.<глагол>[.<таблица>]', напр. 'run.insert.topic_messages',
// 'exec.commit', 'get.select.profiles'. Извлича се от текста на заявката
// (кешира се по текст, ограничено), като се взимат САМО ключовата дума и
// идентификаторът на таблицата — никога стойности, параметри или друг текст.

import { DatabaseSync, StatementSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'

export type SqliteTimingSink = (label: string, durationMs: number) => void

export type SqliteTimingInstallation = {
  // Връща оригиналните методи (за тестове / авариен изход).
  uninstall(): void
}

export type SqliteTimingOptions = {
  now?: () => number
  // За тестове: други класове (по подразбиране node:sqlite).
  databaseClass?: { prototype: object }
  statementClass?: { prototype: object }
}

const MAX_TABLE_CHARS = 40
const MAX_SCAN_CHARS = 4000
// Кеш SQL текст → '<глагол>.<таблица>' (текстовете са литерали от кода): само
// ключ в паметта, никога в лога; ограничен по брой и дължина на текста.
const SQL_BASE_CACHE_LIMIT = 1024
const SQL_BASE_CACHE_MAX_SQL_CHARS = 4096
const BASE_LABEL_CACHE_LIMIT = 512

const KNOWN_VERBS: ReadonlySet<string> = new Set([
  'select', 'insert', 'replace', 'update', 'delete', 'with', 'values',
  'begin', 'commit', 'end', 'rollback', 'savepoint', 'release',
  'pragma', 'create', 'drop', 'alter', 'vacuum', 'analyze', 'attach', 'detach', 'reindex', 'explain',
])

function stripLeadingNoise(sql: string): string {
  let s = sql
  for (let guard = 0; guard < 32; guard += 1) {
    s = s.trimStart()
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl < 0 ? '' : s.slice(nl + 1)
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      s = end < 0 ? '' : s.slice(end + 2)
    } else if (s.startsWith('(')) {
      s = s.slice(1)
    } else {
      break
    }
  }
  return s
}

// Само идентификатор: без кавички/схема, [A-Za-z_][A-Za-z0-9_]*, съкратен.
function cleanIdentifier(raw: string | undefined): string | null {
  if (!raw) return null
  let ident = raw.replace(/["`[\]]/g, '')
  const dot = ident.lastIndexOf('.')
  if (dot >= 0) ident = ident.slice(dot + 1)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) return null
  return ident.slice(0, MAX_TABLE_CHARS)
}

/**
 * '<глагол>[.<таблица>]' от текста на заявката — само ключовата дума и
 * идентификатора на (първата) таблица; никакви стойности. Непознато → 'other'.
 */
export function deriveSqliteStatementLabel(sql: unknown): string {
  if (typeof sql !== 'string') return 'unknown'
  const s = stripLeadingNoise(sql.length > MAX_SCAN_CHARS ? sql.slice(0, MAX_SCAN_CHARS) : sql)
  const verbMatch = /^[A-Za-z]+/.exec(s)
  if (!verbMatch) return s.length === 0 ? 'empty' : 'other'
  const verb = verbMatch[0].toLowerCase()
  if (!KNOWN_VERBS.has(verb)) return 'other'
  let table: string | null = null
  switch (verb) {
    case 'insert':
    case 'replace':
      table = cleanIdentifier(/^(?:insert|replace)\s+(?:or\s+[a-z]+\s+)?into\s+([^\s(,;]+)/i.exec(s)?.[1])
      break
    case 'update':
      table = cleanIdentifier(/^update\s+(?:or\s+[a-z]+\s+)?([^\s(,;]+)/i.exec(s)?.[1])
      break
    case 'delete':
      table = cleanIdentifier(/^delete\s+from\s+([^\s(,;]+)/i.exec(s)?.[1])
      break
    case 'select':
    case 'with':
    case 'values':
      table = cleanIdentifier(/\bfrom\s+([^\s(),;]+)/i.exec(s)?.[1])
      break
    case 'pragma':
      table = cleanIdentifier(/^pragma\s+([A-Za-z_][\w.]*)/i.exec(s)?.[1])
      break
    case 'create':
    case 'drop': {
      const kind = /^(?:create|drop)\s+(?:unique\s+|temp\s+|temporary\s+|virtual\s+)?(table|index|trigger|view)\b/i.exec(s)?.[1]
      return kind ? `${verb}.${kind.toLowerCase()}` : verb
    }
    case 'begin': {
      const mode = /^begin\s+(deferred|immediate|exclusive)\b/i.exec(s)?.[1]
      return mode ? `begin.${mode.toLowerCase()}` : 'begin'
    }
    default:
      return verb
  }
  return table ? `${verb}.${table}` : verb
}

type MethodLabels = {
  run: string
  get: string
  all: string
  iterate: string
  step: string
  prepare: string
  exec: string
}

let activeInstallation: SqliteTimingInstallation | null = null

/**
 * Инсталира измерването. Връща null, ако вече е инсталирано или API-то липсва
 * (тогава нищо не е променено).
 */
export function installSqliteTiming(sink: SqliteTimingSink, options: SqliteTimingOptions = {}): SqliteTimingInstallation | null {
  if (activeInstallation !== null) return null
  const now = options.now ?? (() => performance.now())
  const databaseProto = (options.databaseClass ?? DatabaseSync).prototype as Record<string, unknown>
  const statementProto = (options.statementClass ?? StatementSync).prototype as Record<string, unknown>

  for (const [proto, key] of [[statementProto, 'run'], [statementProto, 'get'], [statementProto, 'all'], [statementProto, 'iterate'], [databaseProto, 'exec'], [databaseProto, 'prepare']] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key)
    if (!descriptor || typeof descriptor.value !== 'function' || (!descriptor.writable && !descriptor.configurable)) return null
  }

  // Прототипът на итератора — от временна база в паметта (без файл, без I/O).
  let iteratorProto: Record<string, unknown> | null = null
  if (!options.databaseClass) {
    try {
      const probe = new DatabaseSync(':memory:')
      try {
        const iterator = probe.prepare('SELECT 1').iterate()
        const proto = Object.getPrototypeOf(iterator) as Record<string, unknown> | null
        const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'next') : undefined
        if (proto && descriptor && typeof descriptor.value === 'function' && (descriptor.writable || descriptor.configurable)) iteratorProto = proto
        ;(iterator as { return?: () => unknown }).return?.()
      } finally {
        probe.close()
      }
    } catch {
      iteratorProto = null
    }
  }

  const iteratorLabels = new WeakMap<object, MethodLabels>()
  const labelsByBase = new Map<string, MethodLabels>()
  const baseBySql = new Map<string, string>()
  let depth = 0

  function labelsFor(base: string): MethodLabels {
    const cached = labelsByBase.get(base)
    if (cached) return cached
    const labels: MethodLabels = {
      run: `run.${base}`, get: `get.${base}`, all: `all.${base}`, iterate: `iterate.${base}`,
      step: `step.${base}`, prepare: `prepare.${base}`, exec: `exec.${base}`,
    }
    if (labelsByBase.size < BASE_LABEL_CACHE_LIMIT) labelsByBase.set(base, labels)
    return labels
  }

  function labelsForSql(sql: unknown): MethodLabels {
    if (typeof sql !== 'string') return labelsFor('unknown')
    let base = baseBySql.get(sql)
    if (base === undefined) {
      base = deriveSqliteStatementLabel(sql)
      if (baseBySql.size < SQL_BASE_CACHE_LIMIT && sql.length <= SQL_BASE_CACHE_MAX_SQL_CHARS) baseBySql.set(sql, base)
    }
    return labelsFor(base)
  }

  // Label на statement: от sourceSQL (getter на инстанцията, ~0.1 µs) + кеша
  // по текст. Без WeakMap на statement — set на краткотраен ключ струва ~1.4 µs
  // (код, който подготвя заявката при всяко извикване). Невалиден this → 'unknown'.
  function statementLabelsOf(statement: unknown): MethodLabels {
    let sql: unknown
    try {
      sql = (statement as { sourceSQL?: unknown }).sourceSQL
    } catch {
      return labelsFor('unknown')
    }
    return labelsForSql(sql)
  }

  // Записът е във finally на обвивките: и label-ът, и sink-ът са в try, така
  // че резултатът/грешката на заявката НИКОГА не се подменят от измерването.
  function emit(label: string, startedAt: number): void {
    try {
      sink(label, now() - startedAt)
    } catch {
      // мониторинг — никога не влияе на заявката
    }
  }

  const patched: Array<{ proto: Record<string, unknown>; key: string; descriptor: PropertyDescriptor }> = []

  function patch(proto: Record<string, unknown>, key: string, makeWrapper: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown): void {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key)!
    const original = descriptor.value as (...args: unknown[]) => unknown
    const wrapper = makeWrapper(original)
    Object.defineProperty(wrapper, 'name', { value: original.name, configurable: true })
    Object.defineProperty(wrapper, 'length', { value: original.length, configurable: true })
    Object.defineProperty(proto, key, { ...descriptor, value: wrapper })
    patched.push({ proto, key, descriptor })
  }

  function wrapStatementMethod(key: 'run' | 'get' | 'all'): void {
    patch(statementProto, key, (original) => function timedStatementMethod(this: unknown, ...args: unknown[]): unknown {
      if (depth > 0) return Reflect.apply(original, this, args)
      depth += 1
      const startedAt = now()
      try {
        return Reflect.apply(original, this, args)
      } finally {
        depth -= 1
        try { emit(statementLabelsOf(this)[key], startedAt) } catch { /* мониторинг */ }
      }
    })
  }

  wrapStatementMethod('run')
  wrapStatementMethod('get')
  wrapStatementMethod('all')

  patch(statementProto, 'iterate', (original) => function timedIterate(this: unknown, ...args: unknown[]): unknown {
    if (depth > 0) return Reflect.apply(original, this, args)
    depth += 1
    const startedAt = now()
    let iterator: unknown
    try {
      iterator = Reflect.apply(original, this, args)
      return iterator
    } finally {
      depth -= 1
      try {
        const labels = statementLabelsOf(this)
        if (iterator !== null && typeof iterator === 'object') iteratorLabels.set(iterator, labels)
        emit(labels.iterate, startedAt)
      } catch {
        // мониторинг
      }
    }
  })

  if (iteratorProto !== null) {
    patch(iteratorProto, 'next', (original) => function timedIteratorNext(this: unknown, ...args: unknown[]): unknown {
      if (depth > 0) return Reflect.apply(original, this, args)
      depth += 1
      const startedAt = now()
      try {
        return Reflect.apply(original, this, args)
      } finally {
        depth -= 1
        try {
          const labels = this !== null && typeof this === 'object' ? iteratorLabels.get(this) : undefined
          emit((labels ?? labelsFor('unknown')).step, startedAt)
        } catch {
          // мониторинг
        }
      }
    })
  }

  patch(databaseProto, 'exec', (original) => function timedExec(this: unknown, ...args: unknown[]): unknown {
    if (depth > 0) return Reflect.apply(original, this, args)
    depth += 1
    const startedAt = now()
    try {
      return Reflect.apply(original, this, args)
    } finally {
      depth -= 1
      try { emit(labelsForSql(args[0]).exec, startedAt) } catch { /* мониторинг */ }
    }
  })

  patch(databaseProto, 'prepare', (original) => function timedPrepare(this: unknown, ...args: unknown[]): unknown {
    if (depth > 0) return Reflect.apply(original, this, args)
    depth += 1
    const startedAt = now()
    try {
      return Reflect.apply(original, this, args)
    } finally {
      depth -= 1
      try { emit(labelsForSql(args[0]).prepare, startedAt) } catch { /* мониторинг */ }
    }
  })

  const installation: SqliteTimingInstallation = {
    uninstall() {
      for (let index = patched.length - 1; index >= 0; index -= 1) {
        const entry = patched[index]!
        Object.defineProperty(entry.proto, entry.key, entry.descriptor)
      }
      patched.length = 0
      if (activeInstallation === installation) activeInstallation = null
    },
  }
  activeInstallation = installation
  return installation
}

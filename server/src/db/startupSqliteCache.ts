// Ограничен SQLite page cache САМО за времетраенето на една стартова операция.
//
// Връзките на сървъра работят с подразбиращия се кеш (~2 MB). Стартовите
// заявки, които правят много случайни четения (напр. reconcile на queue
// залозите), ползват повече страници, отколкото се събират в него. Тук кешът
// се вдига временно (и ограничено) и се връща към предишната стойност при
// излизане — успешно или с грешка; освободената памет се връща чрез
// `PRAGMA shrink_memory`. Няма постоянна промяна на настройките на връзката.

/** Горна граница (KiB), която не се надвишава при никакви обстоятелства: 256 MiB. */
export const STARTUP_SQLITE_CACHE_HARD_CAP_KIB = 262_144
/** Стойност за reconcile на queue залозите (KiB): 64 MiB. */
export const QUEUE_STAKE_RECONCILE_CACHE_KIB = 65_536

type CacheCapableDatabase = {
  exec: (sql: string) => void
  prepare: (sql: string) => { get: () => unknown }
}

export type BoundedCacheInfo = {
  /** Заявеният лимит (KiB) или null, ако кешът не е променен (напр. PRAGMA е неуспешен). */
  appliedKiB: number | null
  /** Стойността на `PRAGMA cache_size` преди операцията (отрицателно = KiB). */
  previous: number | null
}

export function withBoundedSqliteCache<T>(
  database: CacheCapableDatabase,
  limitKiB: number,
  operation: (info: BoundedCacheInfo) => T,
): T {
  if (!Number.isInteger(limitKiB) || limitKiB <= 0 || limitKiB > STARTUP_SQLITE_CACHE_HARD_CAP_KIB) {
    throw new RangeError(`startup SQLite cache limit must be an integer in 1..${STARTUP_SQLITE_CACHE_HARD_CAP_KIB} KiB`)
  }

  let previous: number | null = null
  let applied = false
  try {
    const row = database.prepare('PRAGMA cache_size;').get() as { cache_size?: unknown } | undefined
    const value = row?.cache_size
    if (typeof value === 'number' && Number.isInteger(value)) {
      previous = value
      database.exec(`PRAGMA cache_size = -${limitKiB};`)
      applied = true
    }
  } catch {
    // кешът е само оптимизация: при проблем операцията върви с текущия
    applied = false
  }

  try {
    return operation({ appliedKiB: applied ? limitKiB : null, previous })
  } finally {
    if (applied && previous !== null) {
      try {
        database.exec(`PRAGMA cache_size = ${previous};`)
      } catch {
        // връщането е best-effort; връзката остава работоспособна
      }
      try {
        database.exec('PRAGMA shrink_memory;')
      } catch {
        // не всички сборки го поддържат — не е критично
      }
    }
  }
}

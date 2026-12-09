// Етап 9Д.5 — ограничено по обхват СИНХРОННО чакане за SQLite lock.
//
// node:sqlite е синхронен: `busy_timeout` на връзката блокира целия event loop,
// докато чужд писач държи write lock-а. withBusyTimeout задава timeout САМО за
// един синхронен блок (обикновено 0 = веднага BUSY) и ГАРАНТИРАНО го връща във
// `finally`, преди да се изпълни друг код на връзката. Така останалите
// операции на същата връзка запазват обичайния си timeout.
//
// Неуспешното възстановяване е фатално (fail-stop): връзка, останала с
// неочакван timeout, би променила мълчаливо поведението на всички записи по
// нея — не се прикрива и не се продължава.
import type { FailStop } from './sqliteTransactionGuard.js'

type Database = Pick<InstanceType<typeof import('node:sqlite').DatabaseSync>, 'exec'>

export class SqliteBusyTimeoutRestoreError extends Error {
  constructor(context: string, readonly restoreMs: number) {
    super(`${context}: failed to restore busy_timeout=${restoreMs}`)
    this.name = 'SqliteBusyTimeoutRestoreError'
  }
}

function assertTimeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 600_000) throw new Error('invalid busy_timeout value')
  return value
}

/**
 * Изпълнява `fn` (СИНХРОННО!) с `busy_timeout = timeoutMs` и връща
 * `restoreMs` във `finally`. `fn` не бива да връща promise (не се await-ва).
 */
export function withBusyTimeout<T>(
  database: Database,
  timeoutMs: number,
  restoreMs: number,
  context: string,
  failStop: FailStop,
  fn: () => T,
): T {
  const scoped = assertTimeoutMs(timeoutMs)
  const restore = assertTimeoutMs(restoreMs)
  database.exec(`PRAGMA busy_timeout = ${scoped};`)
  let result: T
  try {
    result = fn()
  } catch (error) {
    restoreOrFailStop(database, restore, context, failStop)
    throw error
  }
  restoreOrFailStop(database, restore, context, failStop)
  return result
}

function restoreOrFailStop(database: Database, restoreMs: number, context: string, failStop: FailStop): void {
  try {
    database.exec(`PRAGMA busy_timeout = ${restoreMs};`)
  } catch {
    // един повторен опит; после — фатално
    try {
      database.exec(`PRAGMA busy_timeout = ${restoreMs};`)
      return
    } catch {
      failStop(new SqliteBusyTimeoutRestoreError(context, restoreMs))
    }
  }
}

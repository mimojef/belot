// Етап 9Д.3Б — транзакционна защита за финансовите операции на „Човече“
// (принципите от 9Д.2):
//  - ROLLBACK само ако транзакцията още е отворена; оригиналната грешка НЕ се
//    заменя с „no transaction is active“;
//  - остане ли транзакцията отворена → FAIL-STOP: грешката се хвърля и освен
//    това се пуска извън текущия стек (process.nextTick), така че никой външен
//    catch не може да я представи като обикновен отказ — процесът спира, както
//    при всяко необработено изключение (няма глобален handler);
//  - COMMIT, който хвърля: ако транзакцията още е отворена — ROLLBACK и
//    „не е записано“; ако вече е затворена — резултатът е НЕЯСЕН (SQLite може
//    да е записал или върнал промените) и викащият трябва да провери базата.
type Database = Pick<InstanceType<typeof import('node:sqlite').DatabaseSync>, 'exec' | 'isTransaction'>

export class SqliteTransactionStillOpenError extends Error {
  constructor(context: string) {
    super(`${context}: transaction still open after failed ROLLBACK`)
    this.name = 'SqliteTransactionStillOpenError'
  }
}

export type FailStop = (error: Error) => never

/** По подразбиране: хвърля и пуска грешката извън стека (не може да бъде погълната). */
export const failStopProcess: FailStop = (error) => {
  process.nextTick(() => { throw error })
  throw error
}

/** ROLLBACK само при отворена транзакция; незатворена след това → fail-stop. */
export function rollbackAfterFailure(database: Database, context: string, failStop: FailStop): void {
  if (!database.isTransaction) return
  try {
    database.exec('ROLLBACK;')
  } catch {
    // проверява се по-долу
  }
  if (database.isTransaction) failStop(new SqliteTransactionStillOpenError(context))
}

export type CommitResult =
  | { status: 'committed' }
  | { status: 'not_committed'; error: unknown }
  | { status: 'unknown'; error: unknown }

export function commitTransaction(database: Database, context: string, failStop: FailStop): CommitResult {
  try {
    database.exec('COMMIT;')
    return { status: 'committed' }
  } catch (error) {
    if (database.isTransaction) {
      // COMMIT не е минал (напр. SQLITE_BUSY) — транзакцията е жива → връщане.
      rollbackAfterFailure(database, context, failStop)
      return { status: 'not_committed', error }
    }
    return { status: 'unknown', error }
  }
}

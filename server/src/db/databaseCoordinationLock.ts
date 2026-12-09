// Етап 9Д.7 — координационно заключване между сървъра и външните писачи.
//
// Отделна малка SQLite база (само lock файл, без схема и без данни), до самата
// основна база. Сървърът и всеки административен писач придобиват
// `BEGIN IMMEDIATE` върху нея ПРЕДИ какъвто и да е достъп до основната база и
// го държат до края на процеса. Операционната система освобождава
// заключването при излизане/срив — няма PID файлове и stale lock файлове.
//
// Свойства (проверени на Windows; на Linux се разчита на fcntl, виж
// docs/sqlite-reliability/stage-9d7-coordination-lock.md):
//  * основната база, нейните PRAGMA и backup/deploy механизмите не се пипат;
//  * lock базата остава в режим на rollback journal (без PRAGMA, без WAL/shm);
//  * заключването НЕ се освобождава и придобива повторно при инициализация —
//    празният файл се ползва както е (докато е държан, до него стои кратък
//    `-journal`, който се чисти от следващия процес);
//  * lock файлът никога не се трие, преименува или подменя при работа;
//  * без автоматичен chown/chmod — процесите работят с един и същ потребител.

import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SERVER_COORDINATION_WAIT_MS = 20_000
export const COORDINATION_RETRY_INTERVAL_MS = 100
export const COORDINATION_ADMIN_EXIT_CODE = 3
const COORDINATION_LOCK_SUFFIX = '.coordination.lock'

export type DatabaseCoordinationLockErrorCode = 'coordination_lock_busy' | 'coordination_lock_error'

export class DatabaseCoordinationLockError extends Error {
  readonly code: DatabaseCoordinationLockErrorCode
  readonly lockFilePath: string

  constructor(code: DatabaseCoordinationLockErrorCode, message: string, lockFilePath: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause })
    this.name = 'DatabaseCoordinationLockError'
    this.code = code
    this.lockFilePath = lockFilePath
  }
}

export type DatabaseCoordinationLockHandle = {
  readonly lockFilePath: string
  /** Само за тестове и процеси, които продължават да живеят след писането (reconcile). */
  release(): void
}

export type AcquireDatabaseCoordinationLockOptions = {
  /** Колко да се чака при BUSY. 0 = отказ веднага (административни скриптове). */
  waitMs?: number
  retryIntervalMs?: number
  /** Сървърът създава липсващата директория на базата; скриптовете — не. */
  createDirectory?: boolean
  onWaiting?: (lockFilePath: string) => void
}

const heldConnections = new Map<string, DatabaseSync>()

function canonicalDatabaseKey(databaseFilePath: string, createDirectory: boolean): { directory: string; name: string } {
  const absolute = resolve(databaseFilePath)
  if (existsSync(absolute)) {
    // Каноничен път и към самия файл (символна връзка към базата).
    const real = realpathSync.native(absolute)
    return { directory: dirname(real), name: basename(real) }
  }
  const directory = dirname(absolute)
  if (createDirectory) mkdirSync(directory, { recursive: true })
  return { directory: realpathSync.native(directory), name: basename(absolute) }
}

/** Уникален ключ за конкретния DB файл: <каноничната директория>/<файл>.coordination.lock */
export function getDatabaseCoordinationLockPath(databaseFilePath: string, createDirectory = false): string {
  const { directory, name } = canonicalDatabaseKey(databaseFilePath, createDirectory)
  // Windows и macOS са нечувствителни към главни/малки букви за същия файл.
  const key = process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name
  return join(directory, `${key}${COORDINATION_LOCK_SUFFIX}`)
}

function isBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode
  if (typeof errcode !== 'number') return false
  const primary = errcode & 0xff
  return primary === 5 || primary === 6
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export async function acquireDatabaseCoordinationLock(
  databaseFilePath: string,
  options: AcquireDatabaseCoordinationLockOptions = {},
): Promise<DatabaseCoordinationLockHandle> {
  const waitMs = options.waitMs ?? 0
  const retryIntervalMs = options.retryIntervalMs ?? COORDINATION_RETRY_INTERVAL_MS
  let lockFilePath = resolve(databaseFilePath)
  let connection: DatabaseSync
  try {
    lockFilePath = getDatabaseCoordinationLockPath(databaseFilePath, options.createDirectory === true)
    if (heldConnections.has(lockFilePath)) {
      throw new DatabaseCoordinationLockError('coordination_lock_busy', 'заключването вече се държи от този процес', lockFilePath)
    }
    connection = new DatabaseSync(lockFilePath)
  } catch (error) {
    if (error instanceof DatabaseCoordinationLockError) throw error
    throw new DatabaseCoordinationLockError('coordination_lock_error', `не може да се отвори координационният lock файл (${describe(error)})`, lockFilePath, error)
  }

  const deadline = Date.now() + waitMs
  let announcedWaiting = false
  for (;;) {
    try {
      connection.exec('BEGIN IMMEDIATE;')
      heldConnections.set(lockFilePath, connection)
      return {
        lockFilePath,
        release() {
          if (heldConnections.get(lockFilePath) !== connection) return
          heldConnections.delete(lockFilePath)
          try { connection.exec('ROLLBACK;') } catch { /* close освобождава заключването */ }
          try { connection.close() } catch { /* процесът или ОС го освобождават */ }
        },
      }
    } catch (error) {
      if (!isBusyError(error)) {
        try { connection.close() } catch { /* без значение */ }
        throw new DatabaseCoordinationLockError('coordination_lock_error', `грешка при придобиване на заключването (${describe(error)})`, lockFilePath, error)
      }
      if (Date.now() >= deadline) {
        try { connection.close() } catch { /* без значение */ }
        throw new DatabaseCoordinationLockError(
          'coordination_lock_busy',
          waitMs > 0
            ? `базата е заета от друг процес (сървър или административен скрипт) — изчакани ${waitMs} ms`
            : 'базата е заета от друг процес (сървър или административен скрипт)',
          lockFilePath,
          error,
        )
      }
      if (!announcedWaiting) {
        announcedWaiting = true
        options.onWaiting?.(lockFilePath)
      }
      await sleep(retryIntervalMs)
    }
  }
}

function readServerWaitMs(): number {
  // Само за тестове (по-кратко чакане). Продуктовата стойност е 20 s; при
  // невалидна стойност остава 20 s.
  const raw = process.env.DATABASE_COORDINATION_WAIT_MS
  if (raw === undefined) return SERVER_COORDINATION_WAIT_MS
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= SERVER_COORDINATION_WAIT_MS ? parsed : SERVER_COORDINATION_WAIT_MS
}

/**
 * Сървър: преди миграциите и първия достъп до основната база. При BUSY чака
 * асинхронно до 20 s; при друга грешка или изтичане на времето хвърля —
 * извикващият отказва старта (без fail-open).
 */
export async function acquireServerDatabaseCoordinationLock(databaseFilePath: string): Promise<DatabaseCoordinationLockHandle> {
  const waitMs = readServerWaitMs()
  return acquireDatabaseCoordinationLock(databaseFilePath, {
    waitMs,
    createDirectory: true,
    onWaiting: (lockFilePath) => {
      console.warn(`[db-coordination] заключването е заето (${lockFilePath}) — изчаквам до ${waitMs} ms`)
    },
  })
}

/**
 * Административен писач: отказ веднага при BUSY или каквато и да е грешка.
 * Заключването се държи до края на процеса.
 */
export async function acquireAdminWriterLockOrExit(
  databaseFilePath: string,
  scriptName: string,
): Promise<DatabaseCoordinationLockHandle> {
  try {
    return await acquireDatabaseCoordinationLock(databaseFilePath, { waitMs: 0 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[${scriptName}] ОТКАЗ: ${message}`)
    if (error instanceof DatabaseCoordinationLockError && error.code === 'coordination_lock_busy') {
      console.error(`[${scriptName}] Сървърът (или друг писач) работи с тази база. Спри сървъра (pm2 stop) и пусни командата отново.`)
    }
    process.exit(COORDINATION_ADMIN_EXIT_CODE)
  }
}

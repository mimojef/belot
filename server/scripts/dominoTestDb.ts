// Домино — помощник за ИЗОЛИРАНА тестова SQLite база (Етап 4Б). Извън `src`: production кодът няма път за прилагане на схемата.
// Всяка база е във временна директория `pika-domino-store-*` под системния temp; изтрива се САМО собствената директория (проверка на префикса и
// на родителя). Не ползва файла на разработката, `.env`, production пътища или миграциите на сървъра.
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'

const PREFIX = 'pika-domino-store-'

export type DominoTestDb = {
  readonly dir: string
  readonly file: string
  /** Нова независима връзка към ТОЗИ файл (подправяне на редове, чужд lock, независимо четене). Затваря се при `dispose`. */
  connect(): DatabaseSync
  dispose(): void
}

export function createIsolatedDominoTestDb(options: { applySchema?: boolean; baseDir?: string } = {}): DominoTestDb {
  if (process.env.NODE_ENV === 'production') throw new Error('the isolated domino test database is forbidden in production')
  const parent = resolve(options.baseDir ?? tmpdir())
  const dir = mkdtempSync(join(parent, PREFIX))
  const file = join(dir, 'domino.sqlite')
  const connections: DatabaseSync[] = []
  const connect = (): DatabaseSync => {
    const database = new DatabaseSync(file, { enableForeignKeyConstraints: true })
    connections.push(database)
    return database
  }
  if (options.applySchema !== false) {
    const setup = connect()
    setup.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    setup.exec(DOMINO_STORE_SCHEMA_SQL)
    setup.close()
    connections.pop()
  }
  let disposed = false
  return {
    dir,
    file,
    connect,
    dispose() {
      if (disposed) return
      disposed = true
      for (const database of connections) {
        try { if (database.isOpen) database.close() } catch { /* вече затворена */ }
      }
      // Изтрива се само собствената директория на тази база.
      if (basename(dir).startsWith(PREFIX) && resolve(dirname(dir)) === parent && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    },
  }
}

#!/usr/bin/env node
// Изпълнява price-evidence.sql САМО за четене (без sqlite3 CLI; нужен е само Node 22+,
// който сървърът така или иначе ползва). Базата се отваря с readOnly: true.
//
//   node run-readonly-sql.mjs <път-до-.sqlite> [sql-файл] [--json] [--only=1_current]
//
// Не пише в базата, не създава файлове, не трие. При жива WAL база отваря и -shm/-wal
// за четене; за нулево влияние върху production ползвай разархивирано копие на
// последния backup (виж README.md).
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const asJson = process.argv.includes('--json')
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
const [databasePath, sqlPathArg] = args
if (databasePath === undefined) {
  console.error('Употреба: node run-readonly-sql.mjs <път-до-.sqlite> [sql-файл] [--json] [--only=<начало-на-име-на-секция>]')
  process.exit(2)
}
const sqlPath = sqlPathArg ?? join(dirname(fileURLToPath(import.meta.url)), 'price-evidence.sql')

const database = new DatabaseSync(databasePath, { readOnly: true })
database.exec('PRAGMA query_only = ON;')

// Секциите започват с "-- @@ име"; преди първата няма изпълним код освен PRAGMA query_only.
const sections = readFileSync(sqlPath, 'utf8')
  .split(/^-- @@ /m)
  .slice(1)
  .map((block) => {
    const newline = block.indexOf('\n')
    return { title: block.slice(0, newline).trim(), sql: block.slice(newline + 1).trim() }
  })

const results = {}
for (const section of sections) {
  if (only !== undefined && !section.title.startsWith(only)) continue
  const rows = database.prepare(section.sql).all()
  results[section.title] = rows
  if (!asJson) {
    console.log(`\n=== ${section.title} (${rows.length} реда) ===`)
    if (rows.length > 0) console.table(rows)
  }
}
if (asJson) console.log(JSON.stringify(results, null, 2))
database.close()

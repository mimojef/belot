/**
 * dominoStage10MigrationRehearsal — РЕПЕТИЦИЯ на миграциите на Домино (20261226_001…004) върху КОПИЕ на production базата (Етап 10, docs/domino-stage10-runbook.md, фаза 3).
 *
 * Какво прави: прилага чакащите миграции през СЪЩИЯ runner, който ги прилага при старт на сървъра (`ensureServerDatabaseReady`), но върху ИЗОЛИРАНО копие; измерва времето (то се добавя към
 * рестарта при deploy — миграциите се прилагат при старт, виж scripts/deploy-backend-production.sh); сравнява броя редове на всички таблици преди/след; проверява integrity_check и foreign_key_check; показва кои миграции
 * са приложени и че повторното пускане не прави нищо.
 *
 * Предпазни правила (скриптът отказва, ако не са изпълнени):
 *   • `--copy` е ПЪТ ДО ФАЙЛ, който е копие (а не production базата): не може да е равен на `--production-db` (ако е подаден), не може да е във папката `database/data` на никой checkout и трябва да съществува;
 *   • файлът НЕ се създава от нищо — само съществуващо копие (`VACUUM INTO` или възстановено от резервно копие); липсващ файл → отказ (иначе runner-ът би създал празна база и репетицията би била безсмислена);
 *   • production базата никога не се отваря от този скрипт.
 *
 * Употреба (от ЧИСТ checkout с `npm ci`, НЕ от production release-а):
 *   cd server && npx tsx scripts/dominoStage10MigrationRehearsal.ts --copy=/var/tmp/domino-stage10/copy.sqlite --production-db=/var/www/belot-v2/server/database/data/belot-v2.sqlite
 * Изход: 0 — успех; 1 — провал на проверка; 2 — неправилна употреба.
 */
import { statSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'

import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'

function usage(message: string): never {
  console.error(`dominoStage10MigrationRehearsal: ${message}`)
  console.error('Употреба: npx tsx scripts/dominoStage10MigrationRehearsal.ts --copy=<копие.sqlite> [--production-db=<път на production базата, само за сравнение на пътя>]')
  process.exit(2)
}

const args = new Map<string, string>()
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)=(.*)$/.exec(arg)
  if (match === null) usage(`непознат аргумент: ${arg}`)
  args.set(match[1]!, match[2]!)
}
const copyArg = args.get('copy')
if (copyArg === undefined || copyArg === '') usage('липсва --copy=<път>')
const copyPath = resolve(copyArg)
const productionArg = args.get('production-db')
if (productionArg !== undefined && productionArg !== '' && resolve(productionArg) === copyPath) usage('--copy е равно на --production-db: репетицията е САМО върху копие')
const normalized = copyPath.split(sep).join('/')
if (/\/database\/data\/belot-v2\.sqlite(-wal|-shm)?$/.test(normalized) || /^\/var\/www\/belot-v2\//.test(normalized)) usage('--copy изглежда като production файл (database/data/belot-v2.sqlite или /var/www/belot-v2/…): репетицията е САМО върху копие извън production')
let size = 0
try { size = statSync(copyPath).size } catch { usage(`копието не съществува: ${copyPath}`) }
if (size < 4096) usage(`копието е празно или твърде малко (${size} B): ${basename(copyPath)}`)

type Counts = Map<string, number>
function countRows(path: string): { counts: Counts; migrations: string[]; pragma: { integrity: string[]; foreignKeys: number } } {
  const db = new DatabaseSync(path, { readOnly: false })
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name)
    const counts: Counts = new Map()
    for (const table of tables) counts.set(table, Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n))
    const hasMigrations = tables.includes('server_migrations')
    const migrations = hasMigrations ? (db.prepare('SELECT filename FROM server_migrations ORDER BY filename').all() as Array<{ filename: string }>).map((row) => row.filename) : []
    const integrity = (db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map((row) => row.integrity_check)
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all().length
    return { counts, migrations, pragma: { integrity, foreignKeys } }
  } finally { db.close() }
}

const failures: string[] = []
const fail = (message: string): void => { failures.push(message); console.error(`  FAIL  ${message}`) }
const pass = (message: string): void => { console.log(`  PASS  ${message}`) }

console.log(`\nРепетиция на миграциите на Домино върху копие: ${copyPath} (${(size / 1_048_576).toFixed(1)} MiB)\n`)
const before = countRows(copyPath)
const wanted = [
  '20261226_001_create_domino_store.sql',
  '20261226_002_add_domino_profile_stats_counters.sql',
  '20261226_003_campaigns_domino.sql',
  '20261226_004_campaigns_domino_reconciliation_cursor.sql',
]
const pending = wanted.filter((name) => !before.migrations.includes(name))
console.log(`Приложени миграции в копието: ${before.migrations.length}; от четирите на Домино чакат: ${pending.length} (${pending.join(', ') || '—'})`)
if (pending.length === 0) console.log('ВНИМАНИЕ: нищо не чака — копието вече ги има (репетицията ще провери само идемпотентността).')
if (!before.pragma.integrity.every((line) => line === 'ok')) fail(`копието е повредено ПРЕДИ репетицията: ${before.pragma.integrity.join('; ')}`)

const startedAt = performance.now()
await ensureServerDatabaseReady({ databaseFilePathOverride: copyPath })
const elapsedMs = performance.now() - startedAt
console.log(`\nВреме за прилагане на чакащите миграции (+ стартовите задачи на runner-а): ${(elapsedMs / 1000).toFixed(2)} s — добавя се към рестарта при deploy\n`)

const after = countRows(copyPath)
const nowPending = wanted.filter((name) => !after.migrations.includes(name))
if (nowPending.length === 0) pass('и четирите миграции на Домино са записани от runner-а'); else fail(`не са приложени: ${nowPending.join(', ')}`)
if (after.pragma.integrity.every((line) => line === 'ok')) pass('integrity_check: ok'); else fail(`integrity_check: ${after.pragma.integrity.join('; ')}`)
if (after.pragma.foreignKeys === 0) pass('foreign_key_check: чист'); else fail(`foreign_key_check: ${after.pragma.foreignKeys} нарушения`)

// Нито един стар ред не е изгубен: за всяка досегашна таблица броят редове не намалява; таблиците на кампаниите, прогреса и начисленията са точно същите.
const lost: string[] = []
const preserved = ['campaigns', 'campaign_earn_rules', 'campaign_unit_ledger', 'campaign_profile_totals', 'campaign_rule_versions', 'campaign_archive_summary', 'campaign_credit_reconciliation_state', 'profile_progress', 'profiles', 'profile_wallets', 'match_rooms', 'admin_settings']
for (const [table, rows] of before.counts) {
  const next = after.counts.get(table)
  if (next === undefined) lost.push(`${table}: таблицата липсва след миграциите`)
  else if (next < rows) lost.push(`${table}: ${rows} → ${next}`)
}
for (const table of preserved) {
  if (!before.counts.has(table)) continue
  if (before.counts.get(table) !== after.counts.get(table)) lost.push(`${table}: очаквах непроменен брой (${before.counts.get(table)} → ${after.counts.get(table)})`)
}
if (lost.length === 0) pass(`броят редове на всички ${before.counts.size} досегашни таблици не намалява; ключовите (${preserved.filter((t) => before.counts.has(t)).length}) са точно същите`); else fail(`загубени/променени редове: ${lost.join('; ')}`)
const added = [...after.counts.keys()].filter((table) => !before.counts.has(table))
console.log(`Нови таблици: ${added.length === 0 ? '—' : added.join(', ')}`)
console.log('\nРедове (преди → след) за ключовите таблици:')
for (const table of preserved) if (before.counts.has(table)) console.log(`  ${table.padEnd(40)} ${String(before.counts.get(table)).padStart(9)} → ${String(after.counts.get(table)).padStart(9)}`)

// Повторно пускане: нищо.
const secondStarted = performance.now()
await ensureServerDatabaseReady({ databaseFilePathOverride: copyPath })
const second = countRows(copyPath)
if (second.migrations.length === after.migrations.length) pass(`повторното пускане не прилага нищо (${((performance.now() - secondStarted) / 1000).toFixed(2)} s)`); else fail('повторното пускане промени списъка на миграциите')

console.log(failures.length === 0 ? '\nРЕПЕТИЦИЯТА МИНА: копието е мигрирано без загуба на данни.\n' : `\nРЕПЕТИЦИЯТА ПРОВАЛЕНА (${failures.length}): production НЕ трябва да се deploy-ва, докато причината не е изяснена.\n`)
process.exit(failures.length === 0 ? 0 : 1)

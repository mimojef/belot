/**
 * reconcileLudoMatchWins.ts — САМО read-only диагностика.
 *
 * Показва Ludo победите, пропуснати от 007130f (recordCompletedGameForProfile записваше Ludo
 * мачовете с hardcoded didWin=false). Решение на собственика (Етап 1, статистика по игри):
 * БЕЗ корекции със задна дата — скриптът никога не променя исторически броячи; --apply
 * отказва (изход 1). Новите мачове се отчитат правилно от самото начало (победител под
 * заместващ бот: игра без победа), затова от cutover нататък did_win=0 не е пропуск.
 *
 * Кандидати (виж LUDO_MATCH_WIN_RECONCILIATION_CANDIDATES_SQL в playerProgressStore.ts):
 * ledger ред ПРЕДИ cutover със source='ludo_match', did_win=0, чийто ludo_room_matches ред е
 * finished с winner_profile_id = ledger.profile_id.
 *
 * Употреба (от server/):
 *   tsx scripts/reconcileLudoMatchWins.ts --db=<path>   # read-only преглед (readOnly връзка)
 *
 * Изисква приложена миграция 20260928_002 (did_win колона); без миграция 20261214_001
 * прегледът показва 0 (няма cutover граница).
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  LUDO_MATCH_WIN_RECONCILIATION_PREVIEW_SQL,
  toLudoMatchWinReconciliationPreview,
  type LudoMatchWinReconciliationPreview,
} from '../src/db/playerProgressStore.js'
import { acquireAdminWriterLockOrExit } from '../src/db/databaseCoordinationLock.js'

const args = process.argv.slice(2)
const dbArg = args.find((arg) => arg.startsWith('--db='))?.slice('--db='.length)
const shouldApply = args.includes('--apply')

if (!dbArg) {
  console.error('Липсва --db=<path> към SQLite базата.')
  process.exit(1)
}

const databaseFilePath = resolve(dbArg)

if (!existsSync(databaseFilePath)) {
  console.error(`Базата не съществува: ${databaseFilePath}`)
  process.exit(1)
}

function printPreview(title: string, preview: LudoMatchWinReconciliationPreview): void {
  console.log(`\n${title}`)
  if (preview.profiles.length > 0) {
    console.table(
      preview.profiles.map((row) => ({
        profileId: row.profileId,
        displayName: row.displayName ?? '',
        missingWins: row.missingWins,
      })),
    )
  }
  console.log(`Профили за корекция: ${preview.totalProfiles}`)
  console.log(`Липсващи Ludo победи: ${preview.totalMissingWins}`)
}

function readPreviewReadOnly(): LudoMatchWinReconciliationPreview {
  const database = new DatabaseSync(databaseFilePath, { open: true, readOnly: true })
  try {
    const columns = database
      .prepare(`SELECT name FROM pragma_table_info('profile_completed_game_ledger')`)
      .all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'did_win')) {
      throw new Error('profile_completed_game_ledger.did_win липсва — миграция 20260928_002 не е приложена.')
    }
    const rows = database.prepare(LUDO_MATCH_WIN_RECONCILIATION_PREVIEW_SQL).all() as Array<{
      profile_id: string
      display_name: string | null
      missing_wins: number
    }>
    return toLudoMatchWinReconciliationPreview(rows)
  } finally {
    database.close()
  }
}

// Етап 9Д.7: --apply минава през същото координационно заключване като останалите писачи
// (отказът при работещ сървър е непроменен), но след него НЕ записва нищо — корекции със
// задна дата няма (решение на собственика). Прегледът остава readOnly.
if (shouldApply) {
  await acquireAdminWriterLockOrExit(databaseFilePath, 'reconcileLudoMatchWins')
  console.error('ОТКАЗ: --apply е изключен — корекции със задна дата на Ludo победите не се правят. Базата НЕ е променена.')
  process.exit(1)
}

const preview = readPreviewReadOnly()
printPreview(`Ludo win reconciliation preview (${databaseFilePath})`, preview)
console.log('\nСамо преглед — базата НЕ е променена (корекции със задна дата няма).')

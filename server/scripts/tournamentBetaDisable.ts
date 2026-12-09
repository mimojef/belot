import 'dotenv/config'
import { getServerDatabaseFilePath } from '../src/db/ensureServerDatabaseReady.js'
import { createTournamentBetaAccessStore } from '../src/db/tournamentBetaAccessStore.js'
import { acquireAdminWriterLockOrExit } from '../src/db/databaseCoordinationLock.js'

// Етап 9Д.7: заключване преди достъп до основната база (отказ при работещ сървър).
await acquireAdminWriterLockOrExit(getServerDatabaseFilePath(), 'tournamentBetaDisable')
const store = await createTournamentBetaAccessStore(getServerDatabaseFilePath())

try {
  store.disable()
  console.log('Готово: tournament beta gate е disabled. Турнирите работят нормално.')
} finally {
  store.close()
}

// Етап 9Д.7 — тестов процес, който държи координационното заключване на базата.
//   node --import tsx scripts/fixtures/coordinationLockHolder.ts <dbFile> [--release-after=<ms>]
import { acquireDatabaseCoordinationLock } from '../../src/db/databaseCoordinationLock.js'

const [dbFile, ...rest] = process.argv.slice(2)
if (dbFile === undefined) throw new Error('липсва път към базата')
const releaseAfterMs = Number(rest.find((arg) => arg.startsWith('--release-after='))?.split('=')[1] ?? 0)

const handle = await acquireDatabaseCoordinationLock(dbFile, { waitMs: 0, createDirectory: true })
console.log(`HELD ${handle.lockFilePath}`)
if (releaseAfterMs > 0) {
  setTimeout(() => {
    handle.release()
    console.log('RELEASED')
    process.exit(0)
  }, releaseAfterMs)
} else {
  setInterval(() => {}, 1000)
}

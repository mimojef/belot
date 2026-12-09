// Фоново натоварване за Етап 9А (отделен процес). Режими:
//   diskwrite <out> <mb>      — последователен запис (като tar|zstd на uploads), fsync в края
//   vacuum <db> <out>         — VACUUM INTO (като backup snapshot-а; дълга read транзакция)
//   compress <in> <out>       — zstd ниво 3 на голям файл (като компресията на DB snapshot-а)
//   longread <db> <seconds>   — read транзакция, задържана N секунди (checkpoint starvation)
import { createReadStream, createWriteStream, openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const [mode, a, b] = process.argv.slice(2)
const t0 = performance.now()
const done = (extra = {}) => { process.send?.({ mode, ms: Math.round(performance.now() - t0), ...extra }); process.exit(0) }

if (mode === 'diskwrite') {
  const fd = openSync(a, 'w')
  const chunk = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < chunk.length; i += 64) chunk.write(`{"k":${i},"v":"${(i * 2654435761 >>> 0).toString(36)}"}`, i)
  const total = Number(b)
  for (let i = 0; i < total; i += 1) writeSync(fd, chunk)
  fsyncSync(fd); closeSync(fd)
  done({ mb: total })
} else if (mode === 'vacuum') {
  const db = new DatabaseSync(a)
  db.exec('PRAGMA busy_timeout = 10000;')
  db.exec(`VACUUM INTO '${b.replace(/'/g, "''")}'`)
  db.close()
  done()
} else if (mode === 'compress') {
  await pipeline(createReadStream(a, { highWaterMark: 4 * 1024 * 1024 }), zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }), createWriteStream(b))
  done()
} else if (mode === 'longread') {
  const db = new DatabaseSync(a, { readOnly: true })
  db.exec('BEGIN')
  db.prepare('SELECT COUNT(*) FROM active_room_snapshots').get()
  await new Promise((r) => setTimeout(r, Number(b) * 1000))
  db.exec('COMMIT'); db.close()
  done()
}

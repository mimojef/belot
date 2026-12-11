// Буфериран асинхронен запис. push() никога не чака диска.
//
// Всяка порция е самостоятелен gzip member, добавен накрая на файла: при
// внезапно спиране се губи само последната порция. Без fsync.

import path from 'node:path'
import zlib from 'node:zlib'
import { LIMITS } from './config.mjs'

const gzip = (buffer) => new Promise((resolve, reject) => {
  zlib.gzip(buffer, { level: 6 }, (error, out) => (error ? reject(error) : resolve(out)))
})

const stamp = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

export function createWriter({ dir, fs, clock, samplesCapBytes, limits = LIMITS }) {
  let queue = []
  let queuedBytes = 0
  let inFlightBytes = 0
  let pending = null
  let segmentSeq = 0
  let segments = [] // { name, bytes, openedAt }
  let incidentBytes = 0
  const stats = { dropped: 0, writeErrors: 0, bytesWritten: 0, rotated: 0, lastError: null }

  function currentSegment() {
    const last = segments[segments.length - 1]
    if (last && last.bytes < limits.segmentMaxBytes && clock.now() - last.openedAt < limits.segmentMaxAgeMs) return last
    segmentSeq += 1
    const segment = {
      name: `samples-${String(segmentSeq).padStart(4, '0')}-${stamp(clock.wall())}.jsonl.gz`,
      bytes: 0,
      openedAt: clock.now(),
    }
    segments.push(segment)
    return segment
  }

  async function enforceCap() {
    let total = segments.reduce((sum, s) => sum + s.bytes, 0)
    while (total > samplesCapBytes && segments.length > 1) {
      const oldest = segments.shift()
      total -= oldest.bytes
      stats.rotated += 1
      await fs.unlink(path.join(dir, oldest.name))
    }
  }

  async function writeBatch(batch) {
    for (const kind of ['incident', 'sample']) {
      const lines = batch.filter((entry) => entry.kind === kind).map((entry) => entry.line)
      if (!lines.length) continue
      try {
        const data = await gzip(Buffer.from(lines.join('')))
        if (kind === 'incident') {
          if (incidentBytes + data.length > limits.incidentsTotalMaxBytes) {
            stats.dropped += lines.length
            continue
          }
          await fs.appendFile(path.join(dir, 'incidents.jsonl.gz'), data)
          incidentBytes += data.length
        } else {
          const segment = currentSegment()
          await fs.appendFile(path.join(dir, segment.name), data)
          segment.bytes += data.length
          await enforceCap()
        }
        stats.bytesWritten += data.length
      } catch (error) {
        stats.writeErrors += 1
        stats.dropped += lines.length
        stats.lastError = error.code ?? error.message
      }
    }
  }

  function flush() {
    if (pending) return pending
    if (!queue.length) return Promise.resolve()
    const batch = queue
    queue = []
    inFlightBytes = queuedBytes
    queuedBytes = 0
    pending = writeBatch(batch).finally(() => {
      inFlightBytes = 0
      pending = null
    })
    return pending
  }

  return {
    push(record, kind = 'sample') {
      const line = `${JSON.stringify(record)}\n`
      const bytes = Buffer.byteLength(line)
      const cap = limits.queueMaxBytes + (kind === 'incident' ? limits.incidentReserveBytes : 0)
      if (queuedBytes + inFlightBytes + bytes > cap) {
        stats.dropped += 1
        return false
      }
      queue.push({ kind, line })
      queuedBytes += bytes
      return true
    },
    flush,
    async drain() {
      await flush()
      await flush()
    },
    // Презаписва малък JSON атомарно (status, header, summary).
    async writeJson(name, value) {
      const target = path.join(dir, name)
      try {
        await fs.writeFile(`${target}.tmp`, `${JSON.stringify(value, null, 2)}\n`)
        await fs.rename(`${target}.tmp`, target)
      } catch (error) {
        stats.writeErrors += 1
        stats.lastError = error.code ?? error.message
      }
    },
    stats: () => ({ ...stats, bufferedBytes: queuedBytes + inFlightBytes }),
  }
}

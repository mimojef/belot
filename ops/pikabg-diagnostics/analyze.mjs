// Анализ на копирана папка с данни. Пуска се НА РАБОТНИЯ КОМПЮТЪР, не на VPS.
//
//   node analyze.mjs <run-dir>
//   node analyze.mjs <run-dir> --around 2026-12-11T08:42:10Z --seconds 30

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function readRecords(file) {
  if (!fs.existsSync(file)) return []
  // Z_SYNC_FLUSH: прекъсната последна порция не проваля целия файл.
  const text = zlib.gunzipSync(fs.readFileSync(file), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8')
  const records = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try { records.push(JSON.parse(line)) } catch { /* отрязан ред */ }
  }
  return records
}

export function loadRun(dir) {
  const segments = fs.readdirSync(dir).filter((n) => n.startsWith('samples-')).sort()
  return {
    header: readJson(path.join(dir, 'header.json')),
    summary: readJson(path.join(dir, 'summary.json')),
    records: segments.flatMap((name) => readRecords(path.join(dir, name))),
    incidents: readRecords(path.join(dir, 'incidents.jsonl.gz')),
  }
}

const ms = (record) => Date.parse(record.ts)
const mb = (bytes) => (bytes === null || bytes === undefined ? '-' : (bytes / 1048576).toFixed(1))
const sum = (rows, pick) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0)
const max = (rows, pick) => rows.reduce((best, row) => Math.max(best, pick(row) ?? 0), 0)

// Показатели за един прозорец от едносекундни проби.
export function windowStats(samples) {
  const disks = {}
  for (const sample of samples) {
    for (const [name, v] of Object.entries(sample.sys?.disk ?? {})) {
      disks[name] ??= { writes: 0, msWrite: 0, flushes: 0, msFlush: 0, sectorsWritten: 0 }
      disks[name].writes += v[3]
      disks[name].sectorsWritten += v[4]
      disks[name].msWrite += v[5]
      disks[name].flushes += v[8]
      disks[name].msFlush += v[9]
    }
  }
  for (const disk of Object.values(disks)) {
    disk.writeAwaitMs = disk.writes ? disk.msWrite / disk.writes : 0
    disk.flushAwaitMs = disk.flushes ? disk.msFlush / disk.flushes : 0
  }
  return {
    ioFullMsPerSecMax: max(samples, (s) => s.sys?.psi.io?.[1]) / 1000,
    ioSomeMsPerSecMax: max(samples, (s) => s.sys?.psi.io?.[0]) / 1000,
    cpuSomeMsPerSecMax: max(samples, (s) => s.sys?.psi.cpu?.[0]) / 1000,
    blockedMax: max(samples, (s) => s.sys?.blocked),
    dirtyMbMax: max(samples, (s) => s.sys?.mem[2]) / 1024,
    writebackMbMax: max(samples, (s) => s.sys?.mem[3]) / 1024,
    walBytesMax: max(samples, (s) => s.files?.wal),
    disks,
  }
}

export function backupWindows(records) {
  const windows = []
  let open = null
  for (const record of records) {
    if (record.t !== 'ev') continue
    if (record.ev === 'backup-start') open = { start: ms(record), end: null }
    if (record.ev === 'backup-end' && open) {
      windows.push({ ...open, end: ms(record) })
      open = null
    }
  }
  if (open) windows.push(open)
  return windows
}

function describeDisks(disks) {
  return Object.entries(disks)
    .map(([name, d]) => `${name}: w_await=${d.writeAwaitMs.toFixed(1)}ms flush=${d.flushAwaitMs.toFixed(1)}ms ${mb(d.sectorsWritten * 512)}MB`)
    .join(' | ')
}

function describeTask(task) {
  if (!task) return '-'
  const stack = task.stack?.slice(0, 8).join(' <- ') ?? 'без stack'
  return `${task.comm}(${task.tid}) ${task.state} ${task.wchan}\n          ${stack}`
}

export function report(run, { around = null, seconds = 30 } = {}) {
  const lines = []
  const out = (line = '') => lines.push(line)
  const samples = run.records.filter((r) => r.t === 's')
  const episodes = run.records.filter((r) => r.t === 'ep')
  const backups = backupWindows(run.records)
  const between = (from, to) => samples.filter((s) => ms(s) >= from && ms(s) <= to)

  if (around) {
    const center = Date.parse(around)
    if (Number.isNaN(center)) throw new Error('--around иска ISO време, напр. 2026-12-11T08:42:10Z')
    out('време (UTC)   mt[idle/run/disk/sleep]  ioFull ms/s  blocked  dirty MB  wb MB  WAL MB  backup  wchan / дискове')
    for (const s of between(center - seconds * 1000, center + seconds * 1000)) {
      const w = windowStats([s])
      const mt = s.mt
      out([
        s.ts.slice(11, 23),
        `${mt.idle}/${mt.run}/${mt.disk}/${mt.sleep}`.padEnd(12),
        w.ioFullMsPerSecMax.toFixed(0).padStart(5),
        String(w.blockedMax).padStart(4),
        w.dirtyMbMax.toFixed(1).padStart(8),
        w.writebackMbMax.toFixed(1).padStart(6),
        mb(s.files?.wal).padStart(6),
        (s.backup?.comms.join('+') ?? '-').padEnd(12),
        Object.keys(mt.wchans).join(','),
        describeDisks(w.disks),
      ].join('  '))
    }
    return lines.join('\n')
  }

  const header = run.header ?? {}
  out(`Режим ${header.mode}, версия ${header.release}, начало ${header.startedAt}`)
  out(`Ядро ${header.host?.kernel}, CPU ${header.host?.cpus}, scheduler ${JSON.stringify(header.host?.schedulers)}`)
  if (run.summary) {
    out(`Край: ${run.summary.reason}; присъда: ${run.summary.verdict} ${run.summary.failures.join('; ')}`)
    out(`Колектор: CPU средно ${run.summary.self.cpuAvgPct}% (пик ${run.summary.self.cpuPeakWindowPct}%), RSS пик ${mb(run.summary.self.rssPeakBytes)} MB, запис ${run.summary.self.writeAvgBytesPerSec} B/s, изход ${mb(run.summary.self.outputBytes)} MB`)
    out(`Пропуснати бързи проби ${run.summary.counters.missedFast}, грешки ${JSON.stringify(run.summary.errors)}`)
    for (const limitation of run.summary.limitations ?? []) out(`ОГРАНИЧЕНИЕ: ${limitation}`)
  } else {
    out('Няма summary.json (изпълнението тече или е прекъснато).')
  }

  const gaps = []
  for (let i = 1; i < samples.length; i += 1) {
    const gap = ms(samples[i]) - ms(samples[i - 1])
    if (gap > 2000) gaps.push(`${samples[i - 1].ts} (${(gap / 1000).toFixed(1)}s)`)
  }
  out()
  out(`Проби: ${samples.length} (${samples[0]?.ts} .. ${samples.at(-1)?.ts}); дупки над 2 s: ${gaps.length ? gaps.slice(0, 10).join(', ') : 'няма'}`)

  out()
  out(`Backup прозорци: ${backups.length}`)
  for (const window of backups) {
    const rows = between(window.start, window.end ?? Infinity)
    const w = windowStats(rows)
    const inside = episodes.filter((e) => ms(e) >= window.start && ms(e) <= (window.end ?? Infinity))
    out(`  ${new Date(window.start).toISOString()} ${window.end ? `${Math.round((window.end - window.start) / 1000)}s` : '(не е приключил)'}: епизоди ${inside.length}, макс ${max(inside, (e) => e.durMs)}ms, ioFull ${w.ioFullMsPerSecMax.toFixed(0)}ms/s, WAL ${mb(w.walBytesMax)}MB`)
    out(`    ${describeDisks(w.disks)}`)
  }

  const inBackup = (time) => backups.some((b) => time >= b.start && time <= (b.end ?? Infinity))
  out()
  out(`Съмнения за блокиране на главната нишка: ${episodes.length} (по време на backup: ${episodes.filter((e) => inBackup(ms(e))).length})`)
  out('  Потвърждават се с редовете [slow-loop] на играта; „само CPU“ не доказва забавяне.')
  out(`  общо време: диск ${sum(episodes, (e) => e.diskMs)}ms, сън ${sum(episodes, (e) => e.sleepMs)}ms, CPU ${sum(episodes, (e) => e.runMs)}ms`)
  for (const episode of [...episodes].sort((a, b) => b.durMs - a.durMs).slice(0, 20)) {
    const w = windowStats(between(ms(episode) - episode.durMs - 2000, ms(episode) + 2000))
    out(`  ${episode.startWall} ${episode.durMs}ms ${episode.cpuOnly ? 'само CPU' : episode.dominant} (D=${episode.diskMs} S=${episode.sleepMs} R=${episode.runMs}) wchan=${Object.keys(episode.wchans).join(',') || '-'} backup=${episode.backup?.join('+') ?? 'не'}`)
    out(`      ioFull ${w.ioFullMsPerSecMax.toFixed(0)}ms/s blocked ${w.blockedMax} dirty ${w.dirtyMbMax.toFixed(0)}MB wb ${w.writebackMbMax.toFixed(0)}MB WAL ${mb(w.walBytesMax)}MB`)
    out(`      ${describeDisks(w.disks)}`)
  }

  out()
  out(`Подробни снимки: ${run.incidents.length}`)
  for (const incident of run.incidents.slice(0, 40)) {
    const s = incident.snapshot
    out(`  ${incident.ts} [${incident.cls}] backup=${incident.backup?.comms.join('+') ?? 'не'}${s.truncated ? ' (съкратена)' : ''}`)
    out(`      главна: ${describeTask(s.main)}`)
    for (const task of s.journalThreads) out(`      журнал: ${describeTask(task)}`)
    for (const task of [...s.nodeThreads, ...s.backupTasks, ...s.blockedTasks].filter((t) => t.state === 'D').slice(0, 8)) {
      out(`      чака:   ${describeTask(task)}`)
    }
    const writers = incident.writers?.byWrite?.map(([pid, comm, , bytes]) => `${comm}(${pid}) ${mb(bytes)}MB`).join(', ')
    if (writers) out(`      писали (~10 s): ${writers}`)
  }
  return lines.join('\n')
}

if (process.argv[1] && path.basename(process.argv[1]) === 'analyze.mjs') {
  const [dir, ...rest] = process.argv.slice(2)
  if (!dir) {
    console.error('Употреба: node analyze.mjs <run-dir> [--around ISO] [--seconds N]')
    process.exit(1)
  }
  const option = (name) => {
    const i = rest.indexOf(name)
    return i >= 0 ? rest[i + 1] : undefined
  }
  console.log(report(loadRun(dir), { around: option('--around') ?? null, seconds: Number(option('--seconds') ?? 30) }))
}

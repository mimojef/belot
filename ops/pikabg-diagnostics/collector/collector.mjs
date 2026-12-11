// Оркестрация. tick() се вика на всеки 100 ms от main.mjs (или от тестовете с
// фалшив часовник). tick() е синхронен и никога не чака диска.

import { DEFAULTS, TIMING, LIMITS, PASS, MODES, BUDGET, TOOL_VERSION } from './config.mjs'
import { discoverTarget, isSameProcess } from './target.mjs'
import {
  createSystemSampler, createTargetSampler, createNetSampler, createProcScanner,
  sampleBackup, readThreadState, collectHostInfo, readOptional,
} from './sources.mjs'
import { createStallDetector, createIncidentQuota } from './stall.mjs'
import { createSnapshotter, fitToSize } from './snapshot.mjs'
import { createBudget } from './budget.mjs'
import { parseKeyValues, parseCgroupPath, DISK_COLUMNS } from './parse.mjs'

const REDISCOVER_INTERVAL_MS = 2_000
const RECHECK_FALLBACK_INTERVAL_MS = 10_000

export function createCollector({
  vfs, monitoredFs, writer, clock, selfStats, mode, durationMs,
  release = 'unreleased', selfPid = 0, settings = DEFAULTS, timing = TIMING, limits = LIMITS, log = () => {},
}) {
  const system = createSystemSampler(vfs)
  const targetSampler = createTargetSampler(vfs)
  const net = createNetSampler(vfs)
  const scanner = createProcScanner(vfs, timing.procScanChunk)
  const detector = createStallDetector({ intervalMs: timing.fastIntervalMs })
  const quota = createIncidentQuota()
  const snapshotter = createSnapshotter({ vfs, clock, limits })
  const budget = createBudget()

  let startedAt = null
  let startedWall = null
  let nextSampleAt = 0
  let nextSlowAt = 0
  let nextFlushAt = 0
  let nextFilesAt = 0
  let nextBackupDirAt = 0
  let nextDiscoverAt = 0
  let target = null
  let sawPm2Target = false
  let backup = { active: false }
  let second = newSecond()
  const files = {}
  let backupFiles = []
  let freeBytes = null
  const inFlight = { files: false, backupDir: false, free: false, status: false }
  const errors = {}
  let internalErrors = 0
  let stopReason = null
  const counters = {
    fastTicks: 0, missedFast: 0, samples: 0, missedSamples: 0, targetSamples: 0, targetRestarts: 0,
    mtSamples: 0, mtIdle: 0, mtUnknown: 0, episodes: 0, maxEpisodeMs: 0, backupsStarted: 0, backupsComplete: 0, statSkipped: 0,
  }
  let backupSeenFromStart = false

  function newSecond() {
    return { n: 0, idle: 0, run: 0, disk: 0, sleep: 0, unknown: 0, wchans: {}, lateMaxMs: 0 }
  }

  function countError(name, error) {
    if (error && typeof error.code === 'string' && !error.code.startsWith('ERR_')) {
      const key = `${name}:${error.code}`
      errors[key] = (errors[key] ?? 0) + 1
    } else {
      internalErrors += 1
      const key = `${name}:${String(error?.message ?? error).slice(0, 80)}`
      errors[key] = (errors[key] ?? 0) + 1
    }
  }

  function safe(name, fn, fallback = null) {
    try {
      return fn()
    } catch (error) {
      countError(name, error)
      return fallback
    }
  }

  const iso = () => clock.wall().toISOString()
  const record = (type, data) => writer.push({ t: type, ts: iso(), mono: Math.round(clock.now()), ...data })

  function rediscover(now) {
    nextDiscoverAt = now + REDISCOVER_INTERVAL_MS
    const found = safe('discover', () => discoverTarget(vfs, { targetCwd: settings.targetCwd, selfPid }))
    if (!found) return
    // След като веднъж сме видели процеса под PM2, друг node в същата папка
    // (напр. tsc по време на deploy) не се приема за игровия сървър.
    if (found.match === 'fallback-single' && sawPm2Target) return
    if (target && found.pid === target.pid && found.starttime === target.starttime) return
    if (found.match !== 'fallback-single') sawPm2Target = true
    target = found
    detector.reset()
    record('ev', { ev: 'target', pid: found.pid, match: found.match, comm: found.comm })
    const stackError = safe('stack-probe', () => snapshotter.probe(found))
    if (stackError) {
      record('ev', { ev: 'stack-unavailable', pid: found.pid, code: stackError })
      log(`pikabg-diag: ОГРАНИЧЕНИЕ - kernel stack не е достъпен (${stackError}); останалите показатели се събират`)
    }
  }

  function loseTarget() {
    record('ev', { ev: 'target-lost', pid: target.pid, openEpisode: detector.current() })
    counters.targetRestarts += 1
    target = null
    detector.reset()
  }

  function capture(cls, now) {
    if (!quota.allow(cls, now)) return
    const snapshot = safe('snapshot', () => snapshotter.take({ target, backup }))
    if (!snapshot) return
    const incident = {
      t: 'inc', ts: iso(), mono: Math.round(now), cls, episode: detector.current(),
      snapshot, writers: scanner.latest(), files: { ...files },
      backup: backup.active ? { comms: backup.comms, ioMax: backup.ioMax } : null,
      psiIo: readOptionalSafe('/proc/pressure/io'),
      meminfo: safe('meminfo', () => {
        const m = parseKeyValues(vfs.read('/proc/meminfo'))
        return { dirtyKb: m.Dirty, writebackKb: m.Writeback, availableKb: m.MemAvailable }
      }),
    }
    // Без извънреден запис: не добавяме I/O точно когато дискът е затруднен.
    writer.push(fitToSize(incident, limits.incidentMaxRawBytes), 'incident')
  }

  function readOptionalSafe(path) {
    return safe(path, () => readOptional(vfs, path))
  }

  function fastSample(now) {
    if (!target) return
    let main
    try {
      main = readThreadState(vfs, target.pid, target.pid)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') loseTarget()
      else countError('main-thread', error)
      return
    }
    counters.mtSamples += 1
    if (main.kind === 'unknown') counters.mtUnknown += 1
    if (main.kind === 'idle') counters.mtIdle += 1
    second.n += 1
    second[main.kind] += 1
    if (main.kind !== 'idle' && main.wchan) second.wchans[main.wchan] = (second.wchans[main.wchan] ?? 0) + 1

    const result = detector.update({ kind: main.kind, wchan: main.wchan, now, wall: iso() })
    if (result.capture) capture(result.capture, now)
    if (result.ended) {
      counters.episodes += 1
      counters.maxEpisodeMs = Math.max(counters.maxEpisodeMs, result.ended.durMs)
      record('ep', { ...result.ended, pid: target.pid, backup: backup.active ? backup.comms : null })
    }
  }

  function updateBackup() {
    const next = safe('backup', () => sampleBackup(vfs, settings.backupCgroup), { active: false })
    if (next.active && !backup.active) {
      counters.backupsStarted += 1
      // Backup, който вече е вървял при старта, не се брои за "пълен".
      backupSeenFromStart = counters.samples > 1
      record('ev', { ev: 'backup-start', ioMax: next.ioMax })
    } else if (!next.active && backup.active) {
      if (backupSeenFromStart) counters.backupsComplete += 1
      record('ev', { ev: 'backup-end' })
    }
    backup = next
  }

  // Асинхронно: ако предишният stat още чака диска, пропускаме и отчитаме.
  function refreshFiles() {
    if (inFlight.files) {
      counters.statSkipped += 1
      return
    }
    inFlight.files = true
    Promise.all(Object.entries(settings.watchedFiles).map(async ([key, path]) => {
      try {
        files[key] = (await monitoredFs.stat(path)).size
      } catch (error) {
        files[key] = null
        if (error.code !== 'ENOENT') countError(`stat-${key}`, error)
      }
    })).finally(() => { inFlight.files = false })
  }

  function refreshBackupDir() {
    if (inFlight.backupDir) return
    inFlight.backupDir = true
    ;(async () => {
      const names = (await monitoredFs.readdir(settings.backupDir))
        .filter((name) => /\.(attempt\.\d+|sqlite|raw|zst)$/.test(name)).sort().slice(-12)
      const sizes = []
      for (const name of names) {
        try {
          sizes.push([name, (await monitoredFs.stat(`${settings.backupDir}/${name}`)).size])
        } catch { /* преименуван междувременно */ }
      }
      backupFiles = sizes
    })()
      .catch((error) => countError('backup-dir', error))
      .finally(() => { inFlight.backupDir = false })
  }

  function refreshFree(stateDir) {
    if (inFlight.free || !stateDir) return
    inFlight.free = true
    monitoredFs.statfs(stateDir)
      .then((s) => { freeBytes = Number(s.bavail) * Number(s.bsize) })
      .catch((error) => countError('statfs', error))
      .finally(() => { inFlight.free = false })
  }

  function secondSample(now) {
    counters.samples += 1
    if (target && !safe('target-check', () => isSameProcess(vfs, target), false)) loseTarget()
    if (!target && now >= nextDiscoverAt) rediscover(now)
    else if (target?.match === 'fallback-single' && now >= nextDiscoverAt) {
      rediscover(now)
      nextDiscoverAt = now + RECHECK_FALLBACK_INTERVAL_MS
    }
    updateBackup()
    if (now >= nextFilesAt) {
      nextFilesAt = now + timing.filesIntervalMs
      refreshFiles()
    }
    if (backup.active && now >= nextBackupDirAt) {
      nextBackupDirAt = now + timing.backupDirIntervalMs
      refreshBackupDir()
    }

    let node = null
    if (target) {
      node = safe('target', () => targetSampler(target))
      if (node) counters.targetSamples += 1
    }
    record('s', {
      sys: safe('system', system),
      node,
      mt: second,
      backup: backup.active ? { ...backup, files: backupFiles } : null,
      files: { ...files },
    })
    second = newSecond()
  }

  function selfSample(now) {
    const io = safe('self-io', () => parseKeyValues(vfs.read('/proc/self/io')))
    const cgroup = safe('self-cgroup', () => {
      const dir = `/sys/fs/cgroup${parseCgroupPath(vfs.read('/proc/self/cgroup'))}`
      const memory = readOptional(vfs, `${dir}/memory.stat`)
      const cpu = readOptional(vfs, `${dir}/cpu.stat`)
      return {
        anon: memory ? parseKeyValues(memory).anon ?? null : null,
        throttled: cpu ? parseKeyValues(cpu).nr_throttled ?? 0 : null,
      }
    })
    const sample = {
      now,
      cpuUs: selfStats.cpuUs(),
      rssBytes: selfStats.rssBytes(),
      anonBytes: cgroup?.anon ?? null,
      writeBytes: io?.write_bytes ?? null,
      freeBytes,
    }
    const reason = budget.check(sample, limits.minFreeDiskBytes)
    record('self', { ...sample, throttled: cgroup?.throttled ?? null, writer: writer.stats(), counters: { ...counters }, errors: { ...errors } })
    return reason
  }

  function slowSample(now, stateDir) {
    const sample = safe('net', net)
    if (sample) record('net', sample)
    scanner.begin()
    refreshFree(stateDir)
    return selfSample(now)
  }

  return {
    start() {
      startedAt = clock.now()
      startedWall = iso()
      nextSampleAt = startedAt
      nextSlowAt = startedAt
      nextFlushAt = startedAt + timing.flushIntervalMs
      const header = {
        tool: TOOL_VERSION, release, mode, startedAt: startedWall, durationMs,
        host: safe('host', () => collectHostInfo(vfs)),
        timing, diskColumns: DISK_COLUMNS,
      }
      writer.writeJson('header.json', header)
      rediscover(startedAt)
    },

    // -> причина за спиране или null
    tick({ missed = 0, lateMs = 0, stateDir = null } = {}) {
      const now = clock.now()
      counters.fastTicks += 1
      counters.missedFast += missed
      second.lateMaxMs = Math.max(second.lateMaxMs, Math.round(lateMs))

      safe('fast', () => fastSample(now))
      const top = safe('scan', () => scanner.step())
      if (top) record('top', top)

      if (now >= nextSampleAt) {
        const behind = Math.floor((now - nextSampleAt) / timing.sampleIntervalMs)
        counters.missedSamples += behind
        nextSampleAt += (behind + 1) * timing.sampleIntervalMs
        safe('sample', () => secondSample(now))
      }
      if (now >= nextSlowAt) {
        nextSlowAt = now + timing.slowIntervalMs
        const reason = safe('slow', () => slowSample(now, stateDir))
        if (reason) stopReason = `budget: ${reason}`
        if (!inFlight.status) {
          inFlight.status = true
          writer.writeJson('status.json', { at: iso(), mode, pid: target?.pid ?? null, counters, errors, writer: writer.stats() })
            .finally(() => { inFlight.status = false })
        }
      }
      if (now >= nextFlushAt) {
        nextFlushAt = now + timing.flushIntervalMs
        writer.flush()
      }

      if (internalErrors > BUDGET.internalErrorsMax) stopReason = 'too many internal errors'
      if (!stopReason && now - startedAt >= durationMs) stopReason = 'completed'
      return stopReason
    },

    // Приключва записите и връща обобщението с присъдата.
    async finish(reason) {
      selfSample(clock.now())
      const totals = budget.totals()
      const elapsedMs = clock.now() - startedAt
      const writerStats = writer.stats()
      const missedFastPct = (counters.missedFast / Math.max(1, counters.fastTicks + counters.missedFast)) * 100
      const failures = []
      if (reason !== 'completed') failures.push(`спрян преди края: ${reason}`)
      if (totals.cpuAvgPct > PASS.cpuAvgPct) failures.push(`CPU средно ${totals.cpuAvgPct.toFixed(2)}% > ${PASS.cpuAvgPct}%`)
      if (totals.peak.rssBytes > PASS.rssMaxBytes) failures.push(`RSS ${totals.peak.rssBytes} > ${PASS.rssMaxBytes}`)
      if ((totals.writeAvgBytesPerSec ?? 0) > PASS.writeBytesPerSec) failures.push(`запис ${Math.round(totals.writeAvgBytesPerSec)} B/s > ${PASS.writeBytesPerSec}`)
      if (missedFastPct > PASS.missedFastPct) failures.push(`пропуснати бързи проби ${missedFastPct.toFixed(2)}%`)
      if ((counters.targetSamples / Math.max(1, counters.samples)) * 100 < PASS.targetSeenPct) failures.push('игровият процес не е бил разпознат през повечето време')
      if ((counters.mtUnknown / Math.max(1, counters.mtSamples)) * 100 > PASS.unknownWchanPct) failures.push('wchan на главната нишка не се чете')
      if (counters.mtSamples > 0 && counters.mtIdle === 0) failures.push('главната нишка никога не е видяна в epoll - прагът за покой не е верен')
      if (writerStats.writeErrors > 0 || writerStats.dropped > 0) failures.push('грешки или изпуснати записи')
      if (internalErrors > 0) failures.push(`вътрешни грешки: ${internalErrors}`)

      let verdict = failures.length ? 'fail' : 'pass'
      if (verdict === 'pass' && mode === 'pilot' && counters.backupsComplete < 1) {
        verdict = 'incomplete'
        failures.push('не е наблюдаван нито един пълен backup')
      }
      const summary = {
        tool: TOOL_VERSION, release, mode, startedAt: startedWall, endedAt: iso(), elapsedMs: Math.round(elapsedMs),
        reason, verdict, failures,
        self: {
          cpuAvgPct: Number(totals.cpuAvgPct.toFixed(3)),
          cpuPeakWindowPct: Number(totals.peak.cpuPct.toFixed(3)),
          rssPeakBytes: totals.peak.rssBytes,
          writeAvgBytesPerSec: totals.writeAvgBytesPerSec === null ? null : Math.round(totals.writeAvgBytesPerSec),
          outputBytes: writerStats.bytesWritten,
        },
        counters, errors, incidents: quota.stats(),
        limitations: snapshotter.stackError() ? [`kernel stack не е достъпен (${snapshotter.stackError()})`] : [],
        nextMode: Object.keys(MODES).find((name) => MODES[name].requires === mode) ?? null,
      }
      record('ev', { ev: 'stop', reason, verdict })
      await writer.drain()
      await writer.writeJson('summary.json', summary)
      return summary
    },
  }
}

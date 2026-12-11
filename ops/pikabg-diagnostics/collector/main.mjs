// CLI. Нормално се пуска от bin/pikabg-diag в ограничена systemd услуга.
//
//   node main.mjs preflight
//   node main.mjs run --mode test|pilot|monitor [--hours N] [--extended-approved]

import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { TIMING, LIMITS, MODES, resolveDurationHours } from './config.mjs'
import { virtualFs, diskFs } from './io.mjs'
import { createWriter } from './writer.mjs'
import { createCollector } from './collector.mjs'
import { runPreflight } from './preflight.mjs'

const SHUTDOWN_TIMEOUT_MS = 10_000

export const realClock = Object.freeze({ now: () => performance.now(), wall: () => new Date() })

export const processStats = Object.freeze({
  cpuUs: () => {
    const usage = process.cpuUsage()
    return usage.user + usage.system
  },
  rssBytes: () => process.memoryUsage.rss(),
})

export function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command }
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--extended-approved') options.extendedApproved = true
    else if (rest[i] === '--mode') options.mode = rest[++i]
    else if (rest[i] === '--hours') options.hours = Number(rest[++i])
    else if (rest[i] === '--state-dir') options.stateDir = rest[++i]
    else if (rest[i] === '--release') options.release = rest[++i]
    else throw new Error(`Непознат аргумент: ${rest[i]}`)
  }
  return options
}

export function directorySize(dir) {
  let total = 0
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += directorySize(full)
    else total += fs.statSync(full).size
  }
  return total
}

// Дрейфът не се наваксва с поредица от тикове - пропуснатите се отчитат.
export function runSchedule(tick, { intervalMs, clock = realClock, setTimer = setTimeout }) {
  let expected = clock.now() + intervalMs
  return new Promise((resolve, reject) => {
    const step = () => {
      try {
        const lateMs = Math.max(0, clock.now() - expected)
        const missed = Math.floor(lateMs / intervalMs)
        const reason = tick({ missed, lateMs })
        if (reason) return resolve(reason)
        expected += (missed + 1) * intervalMs
        setTimer(step, Math.max(0, expected - clock.now()))
      } catch (error) {
        reject(error)
      }
    }
    setTimer(step, intervalMs)
  })
}

// env се подменя само от тестовете.
export async function run(options, env = {}) {
  const { platform = process.platform, vfs = virtualFs, monitoredFs = diskFs, log = console.log } = env
  const { mode } = options
  if (!MODES[mode]) throw new Error('Нужен е --mode test|pilot|monitor.')
  if (platform !== 'linux') throw new Error('Колекторът работи само под Linux.')
  const hours = resolveDurationHours(mode, options.hours, options.extendedApproved)
  const stateDir = options.stateDir ?? process.env.STATE_DIRECTORY
  if (!stateDir) throw new Error('Липсва --state-dir.')

  const used = directorySize(path.join(stateDir, 'runs'))
  const available = LIMITS.globalMaxBytes - used - LIMITS.incidentsTotalMaxBytes
  if (available < MODES.test.samplesCapBytes) {
    throw new Error(`Старите данни заемат ${used} B. Копирайте ги и пуснете "pikabg-diag clear-data".`)
  }
  const runDir = path.join(stateDir, 'runs', `${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${mode}`)
  await diskFs.mkdir(runDir)
  const release = options.release ?? 'unreleased'
  // Валиден е само резултатът от ПОСЛЕДНОТО изпълнение в този режим.
  const marker = path.join(stateDir, `passed-${mode}-${release}`)
  fs.rmSync(marker, { force: true })

  const writer = createWriter({
    dir: runDir, fs: diskFs, clock: realClock,
    samplesCapBytes: Math.min(MODES[mode].samplesCapBytes, available),
  })
  const collector = createCollector({
    vfs, monitoredFs, writer, clock: realClock, selfStats: processStats,
    log, mode, durationMs: env.durationMs ?? hours * 3_600_000, release, selfPid: process.pid,
  })

  let signal = null
  for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => { signal = name })

  log(`pikabg-diag: старт mode=${mode} часове=${hours.toFixed(3)} release=${release} dir=${runDir}`)
  collector.start()
  const reason = await runSchedule(
    ({ missed, lateMs }) => (signal ? `signal ${signal}` : collector.tick({ missed, lateMs, stateDir })),
    { intervalMs: TIMING.fastIntervalMs },
  )

  const guard = setTimeout(() => {
    console.error('pikabg-diag: записът при спиране не приключи навреме.')
    process.exit(1)
  }, SHUTDOWN_TIMEOUT_MS)
  const summary = await collector.finish(reason)
  clearTimeout(guard)
  if (summary.verdict === 'pass') {
    await diskFs.writeFile(marker, `${summary.endedAt}\n`)
  }
  log(`pikabg-diag: край причина="${reason}" присъда=${summary.verdict} ${JSON.stringify(summary.self)}`)
  for (const failure of summary.failures) log(`pikabg-diag: - ${failure}`)
  return summary
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.command === 'preflight') {
    const stateDir = options.stateDir ?? process.env.STATE_DIRECTORY ?? '/var/lib/pikabg-diag'
    process.exitCode = (await runPreflight({ vfs: virtualFs, monitoredFs: diskFs, stateDir })) ? 0 : 1
  } else if (options.command === 'run') {
    await run(options)
  } else {
    throw new Error('Команди: preflight | run')
  }
}

const invokedDirectly = process.argv[1] && path.basename(process.argv[1]) === 'main.mjs'
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`pikabg-diag: ${error.message}`)
    process.exit(1)
  })
}

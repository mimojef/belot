// Самонаблюдение и аварийно спиране при превишен ресурсен бюджет.

import { BUDGET } from './config.mjs'

export function createBudget({ limits = BUDGET } = {}) {
  let first = null
  let cpuWindow = null
  let cpuStrikes = 0
  let rssStrikes = 0
  const writes = [] // [now, writeBytes]
  const peak = { cpuPct: 0, rssBytes: 0, anonBytes: 0, writeBytesPerSec: 0 }
  let last = null

  return {
    // sample: { now, cpuUs, rssBytes, anonBytes|null, writeBytes|null, freeBytes|null }
    // -> причина за спиране или null
    check(sample, minFreeDiskBytes) {
      first ??= sample
      cpuWindow ??= sample
      last = sample
      let reason = null

      const cpuElapsed = sample.now - cpuWindow.now
      if (cpuElapsed >= limits.cpuWindowMs) {
        const pct = ((sample.cpuUs - cpuWindow.cpuUs) / 1000 / cpuElapsed) * 100
        peak.cpuPct = Math.max(peak.cpuPct, pct)
        cpuStrikes = pct > limits.cpuPctMax ? cpuStrikes + 1 : 0
        if (cpuStrikes >= limits.cpuStrikes) reason = `cpu ${pct.toFixed(2)}% > ${limits.cpuPctMax}%`
        cpuWindow = sample
      }

      peak.rssBytes = Math.max(peak.rssBytes, sample.rssBytes)
      rssStrikes = sample.rssBytes > limits.rssMaxBytes ? rssStrikes + 1 : 0
      if (rssStrikes >= limits.rssStrikes) reason = `rss ${sample.rssBytes} > ${limits.rssMaxBytes}`

      if (sample.anonBytes !== null) {
        peak.anonBytes = Math.max(peak.anonBytes, sample.anonBytes)
        if (sample.anonBytes > limits.anonMaxBytes) reason = `cgroup anon ${sample.anonBytes} > ${limits.anonMaxBytes}`
      }

      if (sample.writeBytes !== null) {
        writes.push([sample.now, sample.writeBytes])
        while (writes.length > 1 && sample.now - writes[1][0] >= limits.writeWindowMs) writes.shift()
        const [since, bytes] = writes[0]
        if (sample.now - since >= limits.writeWindowMs) {
          const rate = (sample.writeBytes - bytes) / ((sample.now - since) / 1000)
          peak.writeBytesPerSec = Math.max(peak.writeBytesPerSec, rate)
          if (rate > limits.writeBytesPerSecMax) reason = `disk write ${Math.round(rate)} B/s > ${limits.writeBytesPerSecMax}`
        }
      }

      if (sample.freeBytes !== null && sample.freeBytes < minFreeDiskBytes) {
        reason = `free disk ${sample.freeBytes} < ${minFreeDiskBytes}`
      }
      return reason
    },
    totals() {
      if (!first || !last || last.now <= first.now) return { cpuAvgPct: 0, writeAvgBytesPerSec: null, peak }
      const seconds = (last.now - first.now) / 1000
      return {
        cpuAvgPct: (last.cpuUs - first.cpuUs) / 1e6 / seconds * 100,
        writeAvgBytesPerSec: last.writeBytes === null || first.writeBytes === null ? null : (last.writeBytes - first.writeBytes) / seconds,
        peak,
      }
    },
  }
}

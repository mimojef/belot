// Статистика за benchWsConnectionScaling.ts — зарежда се САМО в изолираното
// тестово копие на сървъра (импортира се от runner-а преди server/dist/index.js),
// само в основната нишка. Не е част от production кода.
//
// На всеки 200 ms добавя ред в WS_BENCH_STATS_FILE: event loop delay
// (max/p99/mean за прозореца), CPU на процеса (всички нишки), RSS/heap,
// брой и момент на последния '[ws-close]' и '[ws] client connected' ред.
import { appendFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { isMainThread } from 'node:worker_threads'

const out = process.env.WS_BENCH_STATS_FILE
if (isMainThread && out) {
  const histogram = monitorEventLoopDelay({ resolution: 10 })
  histogram.enable()
  let closes = 0
  let lastCloseAt = 0
  let connects = 0
  let authConnects = 0
  let lastConnectAt = 0
  const originalLog = console.log
  console.log = function (...args) {
    const first = args[0]
    if (first === '[ws-close]') {
      closes += 1
      lastCloseAt = Date.now()
    } else if (typeof first === 'string' && first.startsWith('[ws] client connected')) {
      connects += 1
      if (!first.includes('profile=none')) authConnects += 1
      lastConnectAt = Date.now()
    }
    return originalLog.apply(this, args)
  }
  setInterval(() => {
    const cpu = process.cpuUsage()
    const mem = process.memoryUsage()
    appendFileSync(out, `${JSON.stringify({
      t: Date.now(),
      elMax: histogram.max / 1e6,
      elP99: histogram.percentile(99) / 1e6,
      elMean: histogram.mean / 1e6,
      cpuUs: cpu.user + cpu.system,
      rss: mem.rss,
      heap: mem.heapUsed,
      closes,
      lastCloseAt,
      connects,
      authConnects,
      lastConnectAt,
    })}\n`)
    histogram.reset()
  }, 200).unref()
}

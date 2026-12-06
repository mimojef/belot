import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

// Event loop health — отделно от CPU агрегатите (виж audit: processCpu −
// gameWorkerCpu remainder НЕ е "main thread CPU", защото пак включва libuv
// threadpool/GC/native threads). eventLoopUtilization/delay мерят директно
// здравето на самия event loop, не derived subtraction.

export type EventLoopHealthSnapshot = {
  utilization: number | null
  delayP50Ms: number | null
  delayP99Ms: number | null
  // Максималното единично забавяне (histogram.max) САМО в този прозорец
  // (от предишния sample() насам, ≈1 s). null = histogram недостъпен/без проби.
  delayMaxMs?: number | null
}

// [slow-loop] (лаг диагностика): прозорец на sample(), в който единичното
// забавяне е >= прага. Пази се в ограничена опашка до изтеглянето ѝ от 1 s
// forensic tick-а — така пикът не се губи между sampler-а и обобщаването.
export type EventLoopSlowSample = {
  // Date.now() на sample(), в който е отчетен пикът (края на прозореца).
  atMs: number
  // Продължителност на прозореца (monotonic ms от предишния sample()); null за първия.
  windowMs: number | null
  maxMs: number
  p99Ms: number | null
}

export type EventLoopSlowSampleDrain = {
  samples: EventLoopSlowSample[]
  // Пикове, които не са се побрали в опашката (броят се, не се губят безследно).
  dropped: number
  droppedMaxMs: number | null
}

export type EventLoopMonitorOptions = {
  // null/undefined = изключено (нищо не се пази). Иначе праг в ms.
  slowSampleThresholdMs?: number | null
  // Горна граница на опашката (по подразбиране 32).
  maxPendingSlowSamples?: number
  wallNowMs?: () => number
  monotonicNowMs?: () => number
}

export const DEFAULT_MAX_PENDING_SLOW_SAMPLES = 32

// resolution=20ms — компромис между native sampling overhead и forensic
// резолюция; виж final audit §C. Node default е 10ms, но 10s bucket-ите
// вече агрегират delay статистиката, така че по-фина резолюция не носи
// допълнителна forensic стойност тук.
const EVENT_LOOP_DELAY_RESOLUTION_MS = 20

type EventLoopUtilizationFn = typeof performance.eventLoopUtilization

export type EventLoopMonitor = {
  // Снимка от текущото натрупано състояние на histogram-а/ELU от последния
  // reset. Не хвърля дори ако API-то липсва на runtime-а — връща null полета.
  sample(): EventLoopHealthSnapshot
  // Максималното единично забавяне (ms) от histogram.max, натрупано между
  // sample() нулиранията, от последното извикване насам; нулира се при
  // четене. null = histogram недостъпен или без проби. Едно число в паметта.
  drainMaxDelayMs(): number | null
  // Изтегля (и нулира) натрупаните прозорци с пик >= slowSampleThresholdMs.
  // При изключен праг винаги връща празен резултат.
  drainSlowSamples(): EventLoopSlowSampleDrain
  stop(): void
}

export function createEventLoopMonitor(options: EventLoopMonitorOptions = {}): EventLoopMonitor {
  let histogram: ReturnType<typeof monitorEventLoopDelay> | null = null
  let eluBaseline: ReturnType<EventLoopUtilizationFn> | null = null
  let maxDelaySinceDrainNs = 0
  const rawThreshold = options.slowSampleThresholdMs
  const slowThresholdMs = typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold > 0 ? rawThreshold : null
  const maxPendingSlow = Math.max(1, Math.floor(options.maxPendingSlowSamples ?? DEFAULT_MAX_PENDING_SLOW_SAMPLES))
  const wallNowMs = options.wallNowMs ?? (() => Date.now())
  const monotonicNowMs = options.monotonicNowMs ?? (() => performance.now())
  let pendingSlow: EventLoopSlowSample[] = []
  let droppedSlow = 0
  let droppedSlowMaxMs: number | null = null
  let lastSampleMonotonicMs: number | null = null
  const getElu: EventLoopUtilizationFn | null =
    typeof performance.eventLoopUtilization === 'function'
      ? performance.eventLoopUtilization.bind(performance)
      : null

  try {
    if (typeof monitorEventLoopDelay === 'function') {
      histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS })
      histogram.enable()
    }
  } catch {
    histogram = null
  }

  try {
    if (getElu !== null) {
      eluBaseline = getElu()
    }
  } catch {
    eluBaseline = null
  }

  function sample(): EventLoopHealthSnapshot {
    let utilization: number | null = null
    let delayP50Ms: number | null = null
    let delayP99Ms: number | null = null
    let delayMaxMs: number | null = null

    try {
      if (getElu !== null && eluBaseline !== null) {
        // Interval ELU: делта между тази и предишната снимка (същият прозорец
        // като delay histogram-а, който също се нулира тук), НЕ средно от
        // старта на процеса.
        const current = getElu()
        utilization = getElu(current, eluBaseline).utilization
        eluBaseline = current
      }
    } catch {
      utilization = null
    }

    try {
      if (histogram !== null) {
        // percentile() връща наносекунди — конвертирай в ms.
        delayP50Ms = histogram.percentile(50) / 1e6
        delayP99Ms = histogram.percentile(99) / 1e6
        // histogram.max е вече поддържан от native histogram-а — четенето е
        // getter, без допълнително семплиране. Празен histogram → 0.
        const maxNs = histogram.max
        if (Number.isFinite(maxNs) && maxNs > 0 && maxNs > maxDelaySinceDrainNs) maxDelaySinceDrainNs = maxNs
        // ИЗВЕСТНО ОГРАНИЧЕНИЕ (Node monitorEventLoopDelay, проверено на Node 24):
        // reset() нулира и предишното време на histogram таймера, затова първият
        // интервал след reset() НЕ се записва. Блок, започнал до ~resolution
        // (20 ms) след reset() — веднъж в секунда, ~2% от времето — не се вижда
        // нито в p99/max тук, нито в [perf-minute], CPU инцидентите и [slow-loop].
        // Грешката е само в посока занижаване; disable()/enable() не помага.
        // Съзнателно без допълнителна проба на този етап.
        histogram.reset()
        if (Number.isFinite(maxNs) && maxNs > 0) delayMaxMs = maxNs / 1e6
      }
    } catch {
      delayP50Ms = null
      delayP99Ms = null
      delayMaxMs = null
    }

    if (slowThresholdMs !== null) {
      try {
        const nowMono = monotonicNowMs()
        const windowMs = lastSampleMonotonicMs === null ? null : Math.max(0, nowMono - lastSampleMonotonicMs)
        lastSampleMonotonicMs = nowMono
        if (delayMaxMs !== null && delayMaxMs >= slowThresholdMs) {
          if (pendingSlow.length < maxPendingSlow) {
            pendingSlow.push({ atMs: wallNowMs(), windowMs, maxMs: delayMaxMs, p99Ms: delayP99Ms })
          } else {
            droppedSlow += 1
            if (droppedSlowMaxMs === null || delayMaxMs > droppedSlowMaxMs) droppedSlowMaxMs = delayMaxMs
          }
        }
      } catch {
        // диагностика — никога не влияе на sample()
      }
    }

    return { utilization, delayP50Ms, delayP99Ms, delayMaxMs }
  }

  function drainSlowSamples(): EventLoopSlowSampleDrain {
    const result: EventLoopSlowSampleDrain = { samples: pendingSlow, dropped: droppedSlow, droppedMaxMs: droppedSlowMaxMs }
    if (pendingSlow.length > 0) pendingSlow = []
    droppedSlow = 0
    droppedSlowMaxMs = null
    return result
  }

  function drainMaxDelayMs(): number | null {
    const result = maxDelaySinceDrainNs > 0 ? maxDelaySinceDrainNs / 1e6 : null
    maxDelaySinceDrainNs = 0
    return result
  }

  function stop(): void {
    try {
      histogram?.disable()
    } catch {
      // best-effort
    }
  }

  return { sample, drainMaxDelayMs, drainSlowSamples, stop }
}

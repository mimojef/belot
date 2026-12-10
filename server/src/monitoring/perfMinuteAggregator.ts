// [perf-minute] — един компактен ред в лога на всеки 60 s (лаг диагностика
// на Белот, Етап 5). Захранва се САМО от вече съществуващия 10 s forensic
// bucket tick (index.ts cpuForensicBucket) — без нов таймер, без SQLite,
// без работа по горещия път на игровите действия. Състоянието е фиксиран
// брой числа (никакви масиви), нулира се след всеки отчет.
//
// Съдържание: само агрегирани времена/бройки — без ID-та, IP адреси,
// играчи или съдържание на мачове.

export type PerfMinuteJobStat = {
  count: number
  totalDurationMs: number
  maxDurationMs: number
}

export type PerfMinuteBucketInput = {
  // performance.now() на bucket tick-а (монотонно; не Date.now).
  monotonicNowMs: number
  // Вече снетият 10 s прозорец на roomSnapshotWrite (backgroundJobMetrics).
  roomSnapshotWrite: PerfMinuteJobStat
  // Максималният 1 s p99 в 10 s bucket-а (null = histogram недостъпен).
  eventLoopDelayP99Ms: number | null
  // Максималното единично забавяне (histogram.max) от последния drain
  // (null = недостъпно / няма проби).
  eventLoopDelayMaxMs: number | null
  // Етап 11.1 — непратени room_snapshot-и от предишното четене (по причина).
  roomSnapshotSkips: {
    left: number
    offline: number
    socket: number
    mismatch: number
    sendFailed: number
  }
}

export type PerfMinuteAggregator = {
  // Връща готовия ред, когато прозорецът е завършен (и вече е нулиран),
  // иначе null.
  observeBucket(input: PerfMinuteBucketInput): string | null
}

export const PERF_MINUTE_BUCKETS_PER_REPORT = 6

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function formatNullable(value: number | null): string {
  return value === null ? 'na' : String(round1(value))
}

export function createPerfMinuteAggregator(
  bucketsPerReport: number = PERF_MINUTE_BUCKETS_PER_REPORT,
): PerfMinuteAggregator {
  let buckets = 0
  let windowStartMs: number | null = null
  let writeCount = 0
  let writeTotalMs = 0
  let writeMaxMs = 0
  let p99MaxMs: number | null = null
  let delayMaxMs: number | null = null
  let skipLeft = 0
  let skipOffline = 0
  let skipSocket = 0
  let skipMismatch = 0
  let skipSendFailed = 0

  function reset(nextStartMs: number): void {
    buckets = 0
    windowStartMs = nextStartMs
    writeCount = 0
    writeTotalMs = 0
    writeMaxMs = 0
    p99MaxMs = null
    delayMaxMs = null
    skipLeft = 0
    skipOffline = 0
    skipSocket = 0
    skipMismatch = 0
    skipSendFailed = 0
  }

  return {
    observeBucket(input) {
      // Първият tick след старт само задава началото: bucket-ът му покрива
      // и времето преди създаването на агрегатора, затова не се брои.
      if (windowStartMs === null) {
        reset(input.monotonicNowMs)
        return null
      }

      const job = input.roomSnapshotWrite
      if (Number.isFinite(job.count) && job.count > 0) {
        writeCount += job.count
        if (Number.isFinite(job.totalDurationMs)) writeTotalMs += job.totalDurationMs
        if (Number.isFinite(job.maxDurationMs) && job.maxDurationMs > writeMaxMs) writeMaxMs = job.maxDurationMs
      }
      const p99 = input.eventLoopDelayP99Ms
      if (p99 !== null && Number.isFinite(p99) && (p99MaxMs === null || p99 > p99MaxMs)) p99MaxMs = p99
      const delay = input.eventLoopDelayMaxMs
      if (delay !== null && Number.isFinite(delay) && (delayMaxMs === null || delay > delayMaxMs)) delayMaxMs = delay

      const skips = input.roomSnapshotSkips
      skipLeft += skips.left
      skipOffline += skips.offline
      skipSocket += skips.socket
      skipMismatch += skips.mismatch
      skipSendFailed += skips.sendFailed

      buckets += 1
      if (buckets < bucketsPerReport) return null

      const windowSec = Math.max(0, Math.round((input.monotonicNowMs - windowStartMs) / 1000))
      const line =
        `[perf-minute] sec=${windowSec}` +
        ` snapW=${writeCount}/${round1(writeTotalMs)}/${round1(writeMaxMs)}` +
        ` elP99=${formatNullable(p99MaxMs)} elMax=${formatNullable(delayMaxMs)}` +
        // snapOff = нормални пропуски (напуснал/несвързан);
        // snapBad = проблеми (сокет/противоречие/неуспешно изпращане).
        ` snapOff=${skipLeft}/${skipOffline} snapBad=${skipSocket}/${skipMismatch}/${skipSendFailed}`
      reset(input.monotonicNowMs)
      return line
    },
  }
}

export function isPerfMinuteLogEnabled(envValue: string | undefined): boolean {
  // Включено по подразбиране; PERF_MINUTE_LOG=0 е авариен изключвател.
  return envValue !== '0'
}

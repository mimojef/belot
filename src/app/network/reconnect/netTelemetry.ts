// Телеметрия на тихите възстановявания — клиент (net-recovery S1Φ; ARCHITECTURE A§11.3).
//
// Агрегирано резюме, не поток от събития: ЕДИН запис на страница, изпратен само при
// `visibilitychange → hidden` / `pagehide` (sendBeacon или fetch keepalive; без опашка и
// повторения). Без таймери и без постоянен трафик.
//
//   • Само cohort клиентите изпращат (ефективен флаг `telemetry`: bucket < процента или QA override).
//     Cohort клиентите изпращат ВИНАГИ, и с нулеви броячи — числителят и знаменателят идват от
//     един и същ cohort.
//   • Лимит: ≤1 резюме на 10 минути и ≤6 на ден (localStorage брояч; при недостъпно хранилище —
//     в паметта, т.е. най-много по лимита на страница). Неизпратено резюме не се губи — натрупва се.
//   • Без профил, текст, URL, IP, токени и user agent. Само изброявания и ограничени числа.
//
// Видимото време се приписва на контекста, активен при последното „докосване“ (събитие или
// изпращане) — без таймер контекстът не може да бъде следен непрекъснато (приблизение).

export const NET_DIAG_COUNTERS = [
  'lb_outage', 'lb_softOk', 'lb_reloadAuto', 'lb_reloadUser', 'lb_retryClick', 'lb_retryOk',
  'lu_outage', 'lu_softOk', 'lu_reloadAuto', 'lu_reloadUser', 'lu_retryClick', 'lu_retryOk',
  'watchdog', 'wakeSuspect', 'liveAbandon', 'unresolved',
] as const
export type NetDiagCounter = (typeof NET_DIAG_COUNTERS)[number]

export type TelemetryContext = 'lb' | 'lu' | 'ot'

/** Кофи на времето до възстановяване: <2 s, <5 s, <15 s, <60 s, <300 s, ≥300 s. */
export const NET_DIAG_HISTOGRAM_BOUNDS_MS = [2_000, 5_000, 15_000, 60_000, 300_000] as const
export const NET_DIAG_SUMMARY_MIN_INTERVAL_MS = 10 * 60_000
export const NET_DIAG_SUMMARY_MAX_PER_DAY = 6
export const NET_DIAG_STORAGE_KEY = 'pika.net.diag.v1'
export const NET_DIAG_MAX_LISTED_FLAGS = 8
const MAX_COUNTER = 999
const DAY_MS = 86_400_000

export type NetDiagSummaryBody = {
  v: 1
  at: number
  build: string
  layout: 'm' | 'd'
  standalone: 0 | 1
  vis: { lb: number; lu: number; ot: number }
  f: string[]
  c: Partial<Record<NetDiagCounter, number>>
  h: number[]
}

export type NetTelemetryStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

export type NetTelemetryDeps = {
  now: () => number
  /** Ефективният флаг `telemetry` за този клиент (cohort). */
  isEnabled: () => boolean
  /** Имената на включените флагове (≤8 се изпращат). */
  getFlagNames: () => string[]
  getContext: () => TelemetryContext
  isHidden: () => boolean
  build: string
  getLayout: () => 'm' | 'd'
  isStandalone: () => boolean
  /** Изпраща тялото (sendBeacon/fetch keepalive). Не бива да хвърля; ако хвърли — резюмето не се брои за изпратено. */
  send: (body: string) => void
  getStorage?: () => NetTelemetryStorage | null
}

export type NetTelemetry = {
  count: (counter: NetDiagCounter, by?: number) => void
  /** Време до възстановяване (мс) → хистограма. */
  recordRecoveryMs: (ms: number) => void
  /** Приписва изтеклото видимо време на текущия контекст. */
  touch: () => void
  onVisibilityChange: () => void
  /** true, ако резюмето е изпратено. */
  flush: (reason: 'hidden' | 'pagehide') => boolean
  getSummary: () => NetDiagSummaryBody
}

type LimitState = { last: number; day: number; n: number }

function defaultStorage(): NetTelemetryStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function histogramBucket(ms: number): number {
  const value = Number.isFinite(ms) && ms > 0 ? ms : 0
  for (let index = 0; index < NET_DIAG_HISTOGRAM_BOUNDS_MS.length; index += 1) {
    if (value < NET_DIAG_HISTOGRAM_BOUNDS_MS[index]!) return index
  }
  return NET_DIAG_HISTOGRAM_BOUNDS_MS.length
}

export function createNetTelemetry(deps: NetTelemetryDeps): NetTelemetry {
  const getStorage = deps.getStorage ?? defaultStorage
  let counters: Partial<Record<NetDiagCounter, number>> = {}
  let histogram: number[] = new Array(NET_DIAG_HISTOGRAM_BOUNDS_MS.length + 1).fill(0)
  let visMs: Record<TelemetryContext, number> = { lb: 0, lu: 0, ot: 0 }
  let visibleSince: number | null = deps.isHidden() ? null : deps.now()
  // Резервно състояние на лимита, ако localStorage е недостъпен (важи за тази страница).
  let memoryLimit: LimitState = { last: Number.NEGATIVE_INFINITY, day: -1, n: 0 }

  function touch(): void {
    if (visibleSince === null) return
    const current = deps.now()
    let context: TelemetryContext = 'ot'
    try {
      context = deps.getContext()
    } catch { /* непознат контекст → 'ot' */ }
    visMs[context] += Math.max(0, current - visibleSince)
    visibleSince = current
  }

  function readLimit(): LimitState {
    const storage = getStorage()
    if (storage !== null) {
      try {
        const raw = storage.getItem(NET_DIAG_STORAGE_KEY)
        if (raw !== null) {
          const parsed: unknown = JSON.parse(raw)
          if (typeof parsed === 'object' && parsed !== null) {
            const { last, day, n } = parsed as Record<string, unknown>
            if (typeof last === 'number' && typeof day === 'number' && typeof n === 'number' && Number.isFinite(last) && Number.isFinite(day) && Number.isFinite(n)) {
              return { last, day, n }
            }
          }
        }
      } catch { /* повреден запис → считаме паметта */ }
    }
    return memoryLimit
  }

  function writeLimit(state: LimitState): void {
    memoryLimit = state
    const storage = getStorage()
    if (storage === null) return
    try { storage.setItem(NET_DIAG_STORAGE_KEY, JSON.stringify(state)) } catch { /* без значение */ }
  }

  function buildSummary(): NetDiagSummaryBody {
    const c: Partial<Record<NetDiagCounter, number>> = {}
    for (const name of NET_DIAG_COUNTERS) {
      const value = counters[name]
      if (value !== undefined && value > 0) c[name] = value
    }
    let flagNames: string[] = []
    try {
      flagNames = deps.getFlagNames().slice(0, NET_DIAG_MAX_LISTED_FLAGS)
    } catch { /* без флагове */ }
    return {
      v: 1,
      at: Math.floor(deps.now() / 1000),
      build: deps.build,
      layout: deps.getLayout(),
      standalone: deps.isStandalone() ? 1 : 0,
      vis: { lb: Math.floor(visMs.lb / 1000), lu: Math.floor(visMs.lu / 1000), ot: Math.floor(visMs.ot / 1000) },
      f: flagNames,
      c,
      h: [...histogram],
    }
  }

  function reset(): void {
    counters = {}
    histogram = new Array(NET_DIAG_HISTOGRAM_BOUNDS_MS.length + 1).fill(0)
    visMs = { lb: 0, lu: 0, ot: 0 }
  }

  return {
    count(counter, by = 1) {
      if (!Number.isFinite(by) || by <= 0) return
      counters[counter] = Math.min(MAX_COUNTER, (counters[counter] ?? 0) + Math.floor(by))
    },
    recordRecoveryMs(ms) {
      const index = histogramBucket(ms)
      histogram[index] = Math.min(MAX_COUNTER, (histogram[index] ?? 0) + 1)
    },
    touch,
    onVisibilityChange() {
      if (deps.isHidden()) {
        touch()
        visibleSince = null
      } else if (visibleSince === null) {
        visibleSince = deps.now()
      }
    },
    flush() {
      touch()
      let enabled = false
      try {
        enabled = deps.isEnabled()
      } catch { /* fail-closed */ }
      if (!enabled) return false

      const current = deps.now()
      const limit = readLimit()
      if (current - limit.last < NET_DIAG_SUMMARY_MIN_INTERVAL_MS) return false
      const day = Math.floor(current / DAY_MS)
      const sentToday = limit.day === day ? limit.n : 0
      if (sentToday >= NET_DIAG_SUMMARY_MAX_PER_DAY) return false

      const body = JSON.stringify(buildSummary())
      try {
        deps.send(body)
      } catch {
        return false
      }
      writeLimit({ last: current, day, n: sentToday + 1 })
      reset()
      return true
    },
    getSummary: buildSummary,
  }
}

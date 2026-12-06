// [slow-loop] — лаг диагностика за event-loop забавяния под прага на CPU
// incident системата (по подразбиране >= 150 ms). Независима от нея: не
// променя праговете ѝ и не пише в SQLite. Не е нова мониторинг система —
// захранва се САМО от вече съществуващите 1 s прозорци (mainThreadTimings,
// gcMetrics, backgroundJobMetrics, activityCounters), които 1 s forensic
// tick-ът (index.ts cpuForensicSample) и без това снема и нулира всяка секунда,
// и от опашката с бавни прозорци на eventLoopMonitor.
//
// Поток:
//   1 s tick → observeSecond(): пази последните 2 прозореца (само референции
//     към вече създадените snapshot-и); за всеки бавен прозорец от опашката
//     записва събитие (време, max, p99, оценка `explained`) и слива двата
//     прозореца около него в ограничен агрегат за отчета;
//   10 s tick → flush(): ЕДИН ред, само ако е имало бавен прозорец (≤ 6 реда/мин).
//
// Нищо не се губи безследно: събития над лимита се броят (drop=) и максимумът
// им остава в max=. Всички колекции са с горна граница.
//
// explained= е ДИАГНОСТИЧНА ОЦЕНКА, не доказателство: измерена синхронна
// операция (или GC пауза) в същите ~2 s, чиято продължителност съвпада със
// забавянето (между EXPLAIN_MIN_RATIO × max и max + EXPLAIN_TOLERANCE_MS —
// един блок от D ms дава забавяне ≈ D − ≤20 ms резолюция). 'http' = само
// косвено (HTTP active включва и чакане); 'none' = нищо измерено не съвпада
// (неизмерен код, работа на ws библиотеката, недостиг на CPU/steal...).
//
// Без двойно броене: групите не се събират помежду си (ws ⊃ gameplay ⊃
// commit; sqlite е ВЪТРЕ в тях) — всеки label се показва със собствените си
// max/count/total; SQLite е в отделно поле sql=; inner= показва вложената
// SQLite заявка, без да я добавя към външната операция.
//
// Известно ограничение: пиковете идват от monitorEventLoopDelay, който не
// вижда блок, започнал до ~20 ms след всяко histogram.reset() (виж
// eventLoopHealth.ts) — отделна проба за това съзнателно не е добавена.
//
// Без лични данни: label-ите са константи от кода (WS тип, HTTP маршрут,
// job/phase, '<метод>.<глагол>.<таблица>'), числа и UTC време.

import {
  MAIN_THREAD_SYNC_TIMING_GROUPS,
  sanitizeMainThreadTimingLabel,
  type MainThreadTimingSnapshot,
} from './mainThreadTimingMetrics.js'
import type { GcStatsSnapshot } from './gcMetrics.js'
import type { BackgroundJobStatsSnapshot } from './backgroundJobMetrics.js'
import type { EventLoopSlowSample } from './eventLoopHealth.js'

export const SLOW_LOOP_DEFAULT_THRESHOLD_MS = 150
export const SLOW_LOOP_MIN_THRESHOLD_MS = 50
export const SLOW_LOOP_MAX_THRESHOLD_MS = 5000
export const SLOW_LOOP_MAX_EVENTS_PER_REPORT = 12
export const EXPLAIN_MIN_RATIO = 0.7
export const EXPLAIN_TOLERANCE_MS = 25

const RING_SIZE = 2
const MAX_MERGED_WINDOWS = 32
const MAX_SYNC_KEYS = 512
const MAX_SQLITE_KEYS = 256
const MAX_HTTP_KEYS = 128
const MAX_COUNT_KEYS = 128
const TOP_SYNC = 8
const TOP_SQLITE = 6
const TOP_HTTP = 3
const TOP_BG = 4
const TOP_WS = 6
const TOP_HTTP_CAT = 4
const TOP_ACT = 6
const OVERFLOW_KEY = 'other'

export type SlowLoopConfig = {
  enabled: boolean
  thresholdMs: number
  sqliteTiming: boolean
}

/**
 * SLOW_LOOP_DIAG=0 — изключва изцяло (без опашка, без SQLite обвивка, без лог).
 * SLOW_LOOP_MS — прагът (по подразбиране 150, в [50, 5000]).
 * SLOW_LOOP_SQLITE=0 — изключва само измерването на SQLite.
 */
export function resolveSlowLoopConfig(env: Record<string, string | undefined>): SlowLoopConfig {
  const enabled = env.SLOW_LOOP_DIAG !== '0'
  let thresholdMs = SLOW_LOOP_DEFAULT_THRESHOLD_MS
  const raw = env.SLOW_LOOP_MS
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) thresholdMs = Math.min(SLOW_LOOP_MAX_THRESHOLD_MS, Math.max(SLOW_LOOP_MIN_THRESHOLD_MS, Math.round(parsed)))
  }
  return { enabled, thresholdMs, sqliteTiming: enabled && env.SLOW_LOOP_SQLITE !== '0' }
}

export type SlowLoopActivityInput = {
  wsInboundByType?: Record<string, number>
  httpRequestsByCategory?: Record<string, number>
  [key: string]: unknown
}

export type SlowLoopSecondInput = {
  slowSamples: readonly EventLoopSlowSample[]
  droppedSlowSamples: number
  droppedSlowMaxMs: number | null
  mainThread: MainThreadTimingSnapshot
  sqlite: MainThreadTimingSnapshot | null
  gc: GcStatsSnapshot
  backgroundJobs: BackgroundJobStatsSnapshot
  activity: SlowLoopActivityInput
}

export type SlowLoopCollector = {
  observeSecond(input: SlowLoopSecondInput): void
  // Готовият ред (и нулиране), или null ако в отчетния период няма бавен прозорец.
  flush(nowWallMs: number): string | null
  // За тестове: текущият размер на вътрешните колекции.
  debugSizes(): { ring: number; events: number; merged: number; sync: number; sqlite: number; http: number; ws: number; httpCat: number; act: number }
}

type Window = { id: number; input: SlowLoopSecondInput }
type Agg = { count: number; total: number; max: number }
type Candidate = { label: string; durationMs: number }
type SlowEvent = {
  atMs: number
  maxMs: number
  p99Ms: number | null
  windowMs: number | null
  kind: 'sync' | 'gc' | 'sqlite' | 'http' | 'none'
  explained: Candidate | null
  inner: Candidate | null
}

const SYNC_GROUPS: readonly string[] = MAIN_THREAD_SYNC_TIMING_GROUPS

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function formatTime(atMs: number): string {
  try {
    return new Date(atMs).toISOString().slice(11, 23) + 'Z'
  } catch {
    return 'na'
  }
}

function addAgg(map: Map<string, Agg>, limit: number, key: string, count: number, total: number, max: number): void {
  let agg = map.get(key)
  if (agg === undefined) {
    if (map.size >= limit - 1 && key !== OVERFLOW_KEY) {
      key = OVERFLOW_KEY
      agg = map.get(key)
    }
    if (agg === undefined) {
      agg = { count: 0, total: 0, max: 0 }
      map.set(key, agg)
    }
  }
  agg.count += count
  agg.total += total
  if (max > agg.max) agg.max = max
}

function addCount(map: Map<string, number>, key: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) return
  const safe = sanitizeMainThreadTimingLabel(key)
  let target = safe
  if (!map.has(target) && map.size >= MAX_COUNT_KEYS - 1) target = OVERFLOW_KEY
  map.set(target, (map.get(target) ?? 0) + value)
}

function topAggs(map: Map<string, Agg>, limit: number): string {
  const entries = [...map.entries()].sort((a, b) => b[1].max - a[1].max || b[1].total - a[1].total)
  return entries.slice(0, limit).map(([key, agg]) => `${key}=${round1(agg.max)}/${agg.count}/${round1(agg.total)}`).join(',')
}

function topCounts(map: Map<string, number>, limit: number): string {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1])
  return entries.slice(0, limit).map(([key, value]) => `${key}:${value}`).join(',')
}

function better(current: Candidate | null, label: string, durationMs: number, lo: number, hi: number): Candidate | null {
  if (!Number.isFinite(durationMs) || durationMs < lo || durationMs > hi) return current
  if (current === null || durationMs > current.durationMs) return { label, durationMs }
  return current
}

export function createSlowLoopCollector(config: { thresholdMs: number; sqliteTiming: boolean }): SlowLoopCollector {
  let nextWindowId = 1
  const ring: Window[] = []
  let events: SlowEvent[] = []
  let seenEvents = 0
  let droppedEvents = 0
  let droppedSamples = 0
  let overallMaxMs = 0
  let mergedIds: number[] = []
  let syncAgg = new Map<string, Agg>()
  let sqliteAgg = new Map<string, Agg>()
  let httpAgg = new Map<string, Agg>()
  let bgAgg = new Map<string, Agg>()
  let gcAgg: Agg = { count: 0, total: 0, max: 0 }
  let wsIn = new Map<string, number>()
  let httpCat = new Map<string, number>()
  let act = new Map<string, number>()

  function explain(sample: EventLoopSlowSample): SlowEvent {
    const lo = EXPLAIN_MIN_RATIO * sample.maxMs
    const hi = sample.maxMs + EXPLAIN_TOLERANCE_MS
    let sync: Candidate | null = null
    let gc: Candidate | null = null
    let sqlite: Candidate | null = null
    let http: Candidate | null = null
    for (const window of ring) {
      const input = window.input
      for (const group of SYNC_GROUPS) {
        const labels = input.mainThread[group as keyof MainThreadTimingSnapshot]
        if (!labels) continue
        for (const label in labels) sync = better(sync, `${group}:${label}`, labels[label]!.maxDurationMs, lo, hi)
      }
      for (const name in input.backgroundJobs) {
        const stat = input.backgroundJobs[name as keyof BackgroundJobStatsSnapshot]
        if (stat && stat.count > 0) sync = better(sync, `bg:${name}`, stat.maxDurationMs, lo, hi)
      }
      if (input.gc.count > 0) gc = better(gc, 'gc', input.gc.maxDurationMs, lo, hi)
      const sqliteLabels = input.sqlite?.sqlite
      if (sqliteLabels) for (const label in sqliteLabels) sqlite = better(sqlite, `sqlite:${label}`, sqliteLabels[label]!.maxDurationMs, lo, hi)
      const httpLabels = input.mainThread.http
      // HTTP active може да включва чакане → само долна граница; косвен сигнал.
      if (httpLabels) for (const label in httpLabels) http = better(http, `http:${label}`, httpLabels[label]!.maxDurationMs, lo, Number.POSITIVE_INFINITY)
    }
    const base = { atMs: sample.atMs, maxMs: sample.maxMs, p99Ms: sample.p99Ms, windowMs: sample.windowMs }
    const primary = sync !== null && (gc === null || sync.durationMs >= gc.durationMs) ? sync : gc
    if (primary !== null) return { ...base, kind: primary === gc ? 'gc' : 'sync', explained: primary, inner: primary === sync ? sqlite : null }
    if (sqlite !== null) return { ...base, kind: 'sqlite', explained: sqlite, inner: null }
    if (http !== null) return { ...base, kind: 'http', explained: http, inner: null }
    return { ...base, kind: 'none', explained: null, inner: null }
  }

  function mergeWindow(window: Window): void {
    if (mergedIds.includes(window.id) || mergedIds.length >= MAX_MERGED_WINDOWS) return
    mergedIds.push(window.id)
    const input = window.input
    for (const group of SYNC_GROUPS) {
      const labels = input.mainThread[group as keyof MainThreadTimingSnapshot]
      if (!labels) continue
      for (const label in labels) {
        const stat = labels[label]!
        addAgg(syncAgg, MAX_SYNC_KEYS, `${group}:${label}`, stat.count, stat.totalDurationMs, stat.maxDurationMs)
      }
    }
    const httpLabels = input.mainThread.http
    if (httpLabels) for (const label in httpLabels) {
      const stat = httpLabels[label]!
      addAgg(httpAgg, MAX_HTTP_KEYS, label, stat.count, stat.totalDurationMs, stat.maxDurationMs)
    }
    const sqliteLabels = input.sqlite?.sqlite
    if (sqliteLabels) for (const label in sqliteLabels) {
      const stat = sqliteLabels[label]!
      addAgg(sqliteAgg, MAX_SQLITE_KEYS, label, stat.count, stat.totalDurationMs, stat.maxDurationMs)
    }
    for (const name in input.backgroundJobs) {
      const stat = input.backgroundJobs[name as keyof BackgroundJobStatsSnapshot]
      if (stat && stat.count > 0) addAgg(bgAgg, MAX_COUNT_KEYS, name, stat.count, stat.totalDurationMs, stat.maxDurationMs)
    }
    if (input.gc.count > 0) {
      gcAgg.count += input.gc.count
      gcAgg.total += input.gc.totalDurationMs
      if (input.gc.maxDurationMs > gcAgg.max) gcAgg.max = input.gc.maxDurationMs
    }
    const activity = input.activity
    if (activity.wsInboundByType) for (const type in activity.wsInboundByType) addCount(wsIn, type, activity.wsInboundByType[type]!)
    if (activity.httpRequestsByCategory) for (const category in activity.httpRequestsByCategory) addCount(httpCat, category, activity.httpRequestsByCategory[category]!)
    for (const key in activity) {
      const value = activity[key]
      if (typeof value === 'number') addCount(act, key, value)
    }
  }

  function reset(): void {
    events = []
    seenEvents = 0
    droppedEvents = 0
    droppedSamples = 0
    overallMaxMs = 0
    mergedIds = []
    syncAgg = new Map()
    sqliteAgg = new Map()
    httpAgg = new Map()
    bgAgg = new Map()
    gcAgg = { count: 0, total: 0, max: 0 }
    wsIn = new Map()
    httpCat = new Map()
    act = new Map()
  }

  return {
    observeSecond(input) {
      ring.push({ id: nextWindowId, input })
      nextWindowId += 1
      while (ring.length > RING_SIZE) ring.shift()

      if (input.droppedSlowSamples > 0) {
        droppedSamples += input.droppedSlowSamples
        if (input.droppedSlowMaxMs !== null && input.droppedSlowMaxMs > overallMaxMs) overallMaxMs = input.droppedSlowMaxMs
      }
      if (input.slowSamples.length === 0) return
      for (const sample of input.slowSamples) {
        if (!Number.isFinite(sample.maxMs)) continue
        seenEvents += 1
        if (sample.maxMs > overallMaxMs) overallMaxMs = sample.maxMs
        if (events.length < SLOW_LOOP_MAX_EVENTS_PER_REPORT) events.push(explain(sample))
        else droppedEvents += 1
      }
      for (const window of ring) mergeWindow(window)
    },

    flush(nowWallMs) {
      if (seenEvents === 0 && droppedSamples === 0) {
        reset()
        return null
      }
      const parts: string[] = [
        `[slow-loop] at=${new Date(nowWallMs).toISOString()}`,
        `thr=${config.thresholdMs}`,
        `n=${seenEvents + droppedSamples}`,
        `drop=${droppedEvents + droppedSamples}`,
        `max=${round1(overallMaxMs)}`,
        `win=${mergedIds.length}`,
        `sqliteTiming=${config.sqliteTiming ? 'on' : 'off'}`,
      ]
      for (const event of events) {
        let token = `ev=${formatTime(event.atMs)},max=${round1(event.maxMs)},p99=${event.p99Ms === null ? 'na' : round1(event.p99Ms)},win=${event.windowMs === null ? 'na' : Math.round(event.windowMs)}`
        // Видът се чете от префикса: '<група>:' / 'bg:' = синхронна операция,
        // 'gc' = GC пауза, 'sqlite:' = заявка извън измерена операция,
        // 'http:' = само косвено (HTTP active включва и чакане).
        token += event.explained === null
          ? ',explained=none'
          : `,explained=${event.explained.label}~${round1(event.explained.durationMs)}`
        if (event.inner !== null) token += `,inner=${event.inner.label}~${round1(event.inner.durationMs)}`
        parts.push(token)
      }
      if (syncAgg.size > 0) parts.push(`top=${topAggs(syncAgg, TOP_SYNC)}`)
      if (sqliteAgg.size > 0) parts.push(`sql=${topAggs(sqliteAgg, TOP_SQLITE)}`)
      if (httpAgg.size > 0) parts.push(`http=${topAggs(httpAgg, TOP_HTTP)}`)
      if (bgAgg.size > 0) parts.push(`bg=${topAggs(bgAgg, TOP_BG)}`)
      parts.push(`gc=${gcAgg.count}/${round1(gcAgg.max)}/${round1(gcAgg.total)}`)
      if (wsIn.size > 0) parts.push(`wsin=${topCounts(wsIn, TOP_WS)}`)
      if (httpCat.size > 0) parts.push(`httpcat=${topCounts(httpCat, TOP_HTTP_CAT)}`)
      if (act.size > 0) parts.push(`act=${topCounts(act, TOP_ACT)}`)
      reset()
      return parts.join(' ')
    },

    debugSizes() {
      return {
        ring: ring.length, events: events.length, merged: mergedIds.length, sync: syncAgg.size, sqlite: sqliteAgg.size,
        http: httpAgg.size, ws: wsIn.size, httpCat: httpCat.size, act: act.size,
      }
    },
  }
}

// Протокол главна нишка ↔ siteVisitStatsWorkerThread (само тук; не е свързан
// с игровия worker протокол).
import type { SiteVisitAdminStats, SiteVisitStatsBounds } from './siteVisitStatsQueries.js'

export type SiteVisitStatsWorkerData = {
  databaseFilePath: string
  busyTimeoutMs?: number
}

export type SiteVisitStatsMainToWorkerMessage =
  | { type: 'compute'; jobId: number; bounds: SiteVisitStatsBounds }
  | { type: 'close' }

export type SiteVisitStatsWorkerToMainMessage =
  | { type: 'ready' }
  | { type: 'result'; jobId: number; stats: SiteVisitAdminStats; durationMs: number; cpuMicros: number }
  | { type: 'job_error'; jobId: number; message: string }

const BOUND_KEYS = ['todayStart', 'tomorrowStart', 'yesterdayStart', 'last7Start', 'last30Start'] as const

export function isSiteVisitStatsBounds(value: unknown): value is SiteVisitStatsBounds {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return BOUND_KEYS.every((key) => typeof record[key] === 'string' && (record[key] as string).length > 0)
}

function isCounts(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return Number.isInteger(record['mobile']) && Number.isInteger(record['desktop'])
}

export function isSiteVisitAdminStats(value: unknown): value is SiteVisitAdminStats {
  if (value === null || typeof value !== 'object') return false
  const { visitors, viewLayout } = value as Record<string, unknown>
  if (visitors === null || typeof visitors !== 'object' || viewLayout === null || typeof viewLayout !== 'object') return false
  const v = visitors as Record<string, unknown>
  const l = viewLayout as Record<string, unknown>
  return (
    ['today', 'yesterday', 'last7days', 'last30days', 'newToday', 'newYesterday'].every((key) => Number.isInteger(v[key])) &&
    ['today', 'yesterday', 'last7days', 'last30days'].every((key) => isCounts(l[key]))
  )
}

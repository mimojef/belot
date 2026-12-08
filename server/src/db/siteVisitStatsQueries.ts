// Статистиката за посещенията на Admin → Информация (GET /api/admin/stats):
// SQL текстът, времевите граници и сглобяването на резултата — на ЕДНО място.
// Ползват го и siteVisitStore (главната нишка, тестове), и
// siteVisitStatsWorkerThread (отделна read-only връзка в worker_thread), затова
// семантиката е гарантирано еднаква. Без зависимост от останалия сървър.
import type { StatementSync } from 'node:sqlite'
import { getSofiaDayBoundsUtc, toSqliteUtc } from './sofiaDayBounds.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type VisitorSummary = {
  today: number
  yesterday: number
  last7days: number
  last30days: number
  newToday: number
  newYesterday: number
}

export type ViewLayoutPeriodCounts = {
  mobile: number
  desktop: number
}

export type ViewLayoutSummary = {
  today: ViewLayoutPeriodCounts
  yesterday: ViewLayoutPeriodCounts
  last7days: ViewLayoutPeriodCounts
  last30days: ViewLayoutPeriodCounts
}

export type SiteVisitAdminStats = {
  visitors: VisitorSummary
  viewLayout: ViewLayoutSummary
}

// Всички времеви граници на статистиката. today/yesterday — софийски
// календарни дни ([start, end)); last7/last30 — плъзгащи се от `now`. Формат
// като occurred_at/first_seen_at (CURRENT_TIMESTAMP UTC, до секунда).
export type SiteVisitStatsBounds = {
  todayStart: string
  tomorrowStart: string
  yesterdayStart: string
  last7Start: string
  last30Start: string
}

export function computeSiteVisitStatsBounds(now: Date): SiteVisitStatsBounds {
  const bounds = getSofiaDayBoundsUtc(now)
  return {
    todayStart: bounds.todayStart,
    tomorrowStart: bounds.tomorrowStart,
    yesterdayStart: bounds.yesterdayStart,
    last7Start: toSqliteUtc(new Date(now.getTime() - 7 * 86_400_000)),
    last30Start: toSqliteUtc(new Date(now.getTime() - 30 * 86_400_000)),
  }
}

export const SITE_VISIT_STATS_SQL = {
  // Counts distinct visitors in a half-open UTC interval [since, until).
  countInRange: `
    SELECT COUNT(DISTINCT anonymous_visitor_id) AS n
    FROM site_visit_events
    WHERE occurred_at >= ? AND occurred_at < ?;
  `,
  // Counts distinct visitors from a rolling UTC start to the present (no upper bound).
  countSince: `
    SELECT COUNT(DISTINCT anonymous_visitor_id) AS n
    FROM site_visit_events
    WHERE occurred_at >= ?;
  `,
  // Counts visitor records first seen in a half-open UTC interval [since, until),
  // based on site_visitors.first_seen_at (set once at INSERT, never updated on
  // return visits). This is distinct from countInRange, which counts any event
  // activity (including returning visitors) in the period.
  countNewInRange: `
    SELECT COUNT(*) AS n
    FROM site_visitors
    WHERE first_seen_at >= ? AND first_seen_at < ?;
  `,
  // Counts app-entry page-views by view_layout in a half-open UTC interval.
  // is_entry = 1 means the initial load (navigate/reload at startup, or
  // back_forward as the very first event). SPA pushState and in-app popstate
  // events are stored with is_entry = 0. Old rows default to 0 and are excluded.
  countLayoutInRange: `
    SELECT view_layout, COUNT(*) AS n
    FROM site_visit_events
    WHERE view_layout IN ('mobile', 'desktop')
      AND is_entry = 1
      AND occurred_at >= ?
      AND occurred_at < ?
    GROUP BY view_layout;
  `,
  // Same as above but without an upper bound (for rolling 7d/30d periods).
  countLayoutSince: `
    SELECT view_layout, COUNT(*) AS n
    FROM site_visit_events
    WHERE view_layout IN ('mobile', 'desktop')
      AND is_entry = 1
      AND occurred_at >= ?
    GROUP BY view_layout;
  `,
} as const

export type SiteVisitStatsStatements = Record<keyof typeof SITE_VISIT_STATS_SQL, StatementSync>

export function prepareSiteVisitStatsStatements(database: SqliteDatabase): SiteVisitStatsStatements {
  return {
    countInRange: database.prepare(SITE_VISIT_STATS_SQL.countInRange),
    countSince: database.prepare(SITE_VISIT_STATS_SQL.countSince),
    countNewInRange: database.prepare(SITE_VISIT_STATS_SQL.countNewInRange),
    countLayoutInRange: database.prepare(SITE_VISIT_STATS_SQL.countLayoutInRange),
    countLayoutSince: database.prepare(SITE_VISIT_STATS_SQL.countLayoutSince),
  }
}

function countOf(row: unknown): number {
  return (row as { n: number } | undefined)?.n ?? 0
}

export function computeVisitorSummary(statements: SiteVisitStatsStatements, bounds: SiteVisitStatsBounds): VisitorSummary {
  return {
    today:      countOf(statements.countInRange.get(bounds.todayStart,     bounds.tomorrowStart)),
    yesterday:  countOf(statements.countInRange.get(bounds.yesterdayStart, bounds.todayStart)),
    last7days:  countOf(statements.countSince.get(bounds.last7Start)),
    last30days: countOf(statements.countSince.get(bounds.last30Start)),
    newToday: countOf(statements.countNewInRange.get(bounds.todayStart, bounds.tomorrowStart)),
    newYesterday: countOf(statements.countNewInRange.get(bounds.yesterdayStart, bounds.todayStart)),
  }
}

export function computeViewLayoutSummary(statements: SiteVisitStatsStatements, bounds: SiteVisitStatsBounds): ViewLayoutSummary {
  type LayoutRow = { view_layout: string; n: number }

  function toCounts(rows: LayoutRow[]): ViewLayoutPeriodCounts {
    let mobile = 0
    let desktop = 0
    for (const row of rows) {
      if (row.view_layout === 'mobile') mobile = row.n
      else if (row.view_layout === 'desktop') desktop = row.n
    }
    return { mobile, desktop }
  }

  return {
    today:     toCounts(statements.countLayoutInRange.all(bounds.todayStart,     bounds.tomorrowStart) as LayoutRow[]),
    yesterday: toCounts(statements.countLayoutInRange.all(bounds.yesterdayStart, bounds.todayStart)    as LayoutRow[]),
    last7days:  toCounts(statements.countLayoutSince.all(bounds.last7Start)  as LayoutRow[]),
    last30days: toCounts(statements.countLayoutSince.all(bounds.last30Start) as LayoutRow[]),
  }
}

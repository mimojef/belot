// worker_thread за тежката статистика на GET /api/admin/stats (Admin →
// Информация): COUNT(DISTINCT) върху site_visit_events (last7/last30 обхождат
// целия idx_site_visit_events_visitor_time) и броячите на site_visitors.
// Изнесено от главната игрова нишка — node:sqlite е синхронен и тези заявки я
// блокираха 0,5–0,8 s в production (диагностика 07.12.2026).
//
// - Собствена READ-ONLY връзка към същата база (WAL: читателят не блокира
//   записите). Не променя journal_mode/synchronous/durability настройки.
// - Една задача = една кратка read транзакция (BEGIN … COMMIT) → всички броячи
//   са от един и същ консистентен snapshot; транзакцията се затваря веднага
//   след последната заявка (и при грешка — ROLLBACK).
// - SQL текстът и сглобяването са общите от siteVisitStatsQueries — същите
//   като на siteVisitStore.getVisitorSummary/getViewLayoutSummary.
// - Обработва по една задача наведнъж (опашката е в клиента).
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import {
  computeViewLayoutSummary,
  computeVisitorSummary,
  prepareSiteVisitStatsStatements,
  type SiteVisitStatsBounds,
} from './siteVisitStatsQueries.js'
import {
  isSiteVisitStatsBounds,
  type SiteVisitStatsWorkerData,
  type SiteVisitStatsWorkerToMainMessage,
} from './siteVisitStatsWorkerProtocol.js'

if (parentPort === null) {
  throw new Error('[site-visit-stats-worker] parentPort is null — must run as a worker_thread.')
}

const port = parentPort
const data = workerData as SiteVisitStatsWorkerData
if (typeof data?.databaseFilePath !== 'string' || data.databaseFilePath.trim() === '') {
  throw new Error('[site-visit-stats-worker] Invalid workerData: databaseFilePath is required.')
}

const database = new DatabaseSync(data.databaseFilePath, { open: true, readOnly: true })
database.exec(`PRAGMA busy_timeout = ${Number.isInteger(data.busyTimeoutMs) && data.busyTimeoutMs! >= 0 ? data.busyTimeoutMs : 5000};`)
const statements = prepareSiteVisitStatsStatements(database)
let closed = false

function send(message: SiteVisitStatsWorkerToMainMessage): void {
  port.postMessage(message)
}

function closeDatabase(): void {
  if (closed) return
  closed = true
  try {
    database.close()
  } catch {
    // already closed / teardown
  }
}

function runJob(jobId: number, bounds: SiteVisitStatsBounds): void {
  const cpuStart = process.cpuUsage()
  const startedAt = performance.now()
  database.exec('BEGIN;')
  try {
    const visitors = computeVisitorSummary(statements, bounds)
    const viewLayout = computeViewLayoutSummary(statements, bounds)
    database.exec('COMMIT;')
    const cpu = process.cpuUsage(cpuStart)
    send({
      type: 'result',
      jobId,
      stats: { visitors, viewLayout },
      durationMs: performance.now() - startedAt,
      cpuMicros: cpu.user + cpu.system,
    })
  } catch (error) {
    try {
      database.exec('ROLLBACK;')
    } catch {
      // няма активна транзакция
    }
    send({ type: 'job_error', jobId, message: error instanceof Error ? error.message : String(error) })
  }
}

port.on('message', (raw: unknown) => {
  if (raw === null || typeof raw !== 'object') return
  const msg = raw as Record<string, unknown>
  if (msg['type'] === 'close') {
    closeDatabase()
    port.close()
    return
  }
  if (msg['type'] === 'compute') {
    const jobId = msg['jobId']
    if (typeof jobId !== 'number' || !Number.isInteger(jobId)) return
    const bounds = msg['bounds']
    if (!isSiteVisitStatsBounds(bounds)) {
      send({ type: 'job_error', jobId, message: 'invalid bounds' })
      return
    }
    if (closed) {
      send({ type: 'job_error', jobId, message: 'worker closed' })
      return
    }
    runJob(jobId, bounds)
  }
})

send({ type: 'ready' })

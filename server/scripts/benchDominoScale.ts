/**
 * benchDominoScale — ИЗМЕРВАНЕ (НЕ проверка) на контролираното спиране и възстановяването на Домино при РЕАЛЕН брой едновременни мачове (Етап 5Ж, N5): колко време отнема спирането
 * (маркерите `stoppedAt`, порции по `maxMarkersPerTransaction`) и възстановяването, и колко мача се побират в продукционния срок `maxStopMs` = 1200 ms (под `kill_timeout` 1600 ms на PM2).
 *
 * Реални отделни процеси (runtime + реално трайно хранилище, WAL + synchronous=FULL) върху ИЗОЛИРАНА временна база; никога production базата, `.env` или PM2 конфигурацията.
 * Локално измерване на dev машина — НЕ е доказателство за VPS (виж docs/domino-architecture.md, раздел 45; процедура за VPS: docs/domino-vps-measurements.md).
 *
 * Пускане (от папка server):
 *   npm run bench:domino-scale                        — броеве 250, 500, 1000, 2000, 4000; порции 100/250/500/1000 (≈ 8–12 мин)
 *   npm run bench:domino-scale -- --quick             — 250 и 1000; порции 250 и 1000
 *   --sizes=250,1000   --markers=250,500   --dir=<папка> (същата файлова система като production)   --json=<файл>
 */
import { writeFileSync } from 'node:fs'
import { hostname, cpus, release, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { WorkerProcess } from './dominoCrashHarness.js'

const args = Object.fromEntries(process.argv.slice(2).map((item) => { const [key, ...rest] = item.replace(/^--/, '').split('='); return [key!, rest.length === 0 ? 'true' : rest.join('=')] }))
const QUICK = args.quick === 'true'
const SIZES = (args.sizes ?? (QUICK ? '250,1000' : '250,500,1000,2000,4000')).split(',').map(Number)
const MARKERS = (args.markers ?? (QUICK ? '250,1000' : '100,250,500,1000')).split(',').map(Number)
const baseDir = args.dir === undefined ? undefined : resolve(args.dir)
if (process.env.NODE_ENV === 'production' && args['allow-production-host'] !== 'true') {
  console.error('Refusing to run: NODE_ENV=production. Heavy measurements must NOT run on the production server without a separate permission (pass --allow-production-host only with that permission).')
  process.exit(2)
}
const PRODUCTION_MAX_STOP_MS = 1200
const f = (value: number, digits = 1): string => (Number.isFinite(value) ? value.toFixed(digits) : String(value))
const tempDb = (): ReturnType<typeof createIsolatedDominoTestDb> => createIsolatedDominoTestDb(baseDir === undefined ? {} : { baseDir })

console.log(`Domino scale benchmark (local, NOT a VPS proof) — ${hostname()} · ${process.platform} ${release()} · node ${process.version} · ${cpus().length}× ${cpus()[0]?.model.trim() ?? '?'} · ${(totalmem() / 2 ** 30).toFixed(1)} GiB`)
console.log(`Размери: ${SIZES.join(', ')} мача; порции на маркерите: ${MARKERS.join(', ')}; продукционен срок на спирането: ${PRODUCTION_MAX_STOP_MS} ms (PM2 kill_timeout 1600 ms).`)
console.log('(* — над продукционния лимит от 2000 едновременни мача на runtime: лимитът е вдигнат само за измерването.)')
console.log('')

type Row = Record<string, unknown>
const stopRows: Row[] = []
const recoveryRows: Row[] = []

/** Продукционният лимит на runtime е 2000 едновременни мача; над него измерването вдига лимита (изрично отбелязано в изхода). */
const capacityArgs = (count: number): string[] => (count > 2000 ? [`--maxMatches=${count + 100}`] : [])

async function populated(count: number): Promise<{ db: ReturnType<typeof createIsolatedDominoTestDb>; worker: WorkerProcess; populateMs: number }> {
  const db = tempDb()
  const worker = await WorkerProcess.spawn('server', db.file, ['--admission=open', ...capacityArgs(count)])
  const began = performance.now()
  await worker.call('populate', { matches: count, moves: false }, 900_000)
  return { db, worker, populateMs: performance.now() - began }
}

// ── [1] Спиране: естествената продължителност (без срок) при различни порции маркери ──
console.log('[1] Контролирано спиране: естествено време (maxStopMs = 60 s), без натоварване по време на спирането; порции от маркери')
for (const count of SIZES) {
  for (const markers of MARKERS) {
    const { db, worker, populateMs } = await populated(count)
    try {
      const stopped = await worker.call('shutdown', { maxStopMs: 60_000, maxMarkersPerTransaction: markers }, 180_000)
      const report = stopped.report
      console.log(`  ${String(count).padStart(5)}${count > 2000 ? '*' : ' '}мача, порция ${String(markers).padStart(4)}: спиране ${f(stopped.stopMs, 1).padStart(8)} ms (маркирани ${report.marked}/${report.active}, пропуснати ${report.skipped}, опити ${report.attempts}, статус ${report.status}${report.timedOut ? ', ИЗТЕКЪЛ СРОК' : ''}) · пълнене ${f(populateMs / 1000, 1)} s`)
      stopRows.push({ count, markers, stopMs: stopped.stopMs, marked: report.marked, active: report.active, skipped: report.skipped, attempts: report.attempts, status: report.status, timedOut: report.timedOut })
    } finally {
      await worker.close().catch(() => undefined)
      db.dispose()
    }
  }
}
console.log('')

// ── [2] Продукционните граници: maxStopMs = 1200, порция 250 — колко мача се побират; после рестарт и възстановяване ──
console.log(`[2] С продукционния срок (maxStopMs = ${PRODUCTION_MAX_STOP_MS} ms, порция 250): спиране, после рестарт и възстановяване (admission closed → ready)`)
for (const count of SIZES) {
  const { db, worker } = await populated(count)
  try {
    const stopped = await worker.call('shutdown', { maxStopMs: PRODUCTION_MAX_STOP_MS, maxMarkersPerTransaction: 250 }, 180_000)
    const report = stopped.report
    await worker.close()
    const began = performance.now()
    const second = await WorkerProcess.spawn('server', db.file, ['--admission=closed', ...capacityArgs(count)])
    try {
      const recovered = await second.call('recover', { timeoutMs: 600_000 }, 700_000)
      const wall = performance.now() - began
      const loop = await second.call('loopDelay')
      const ok = recovered.readiness === 'ready' && recovered.report.recovered === count
      console.log(`  ${String(count).padStart(5)}${count > 2000 ? '*' : ' '}мача: спиране ${f(stopped.stopMs, 0).padStart(6)} ms (${report.status}, маркирани ${report.marked}, пропуснати ${report.skipped}${report.timedOut ? ', ИЗТЕКЪЛ СРОК' : ''}); възстановяване ${f(recovered.recoverMs, 0).padStart(6)} ms (${ok ? 'ready' : `НЕУСПЕХ ${recovered.readiness} ${recovered.report.recovered}/${count}`}; цикли ${recovered.report.turns}, най-дълъг цикъл ${f(recovered.report.maxTurnWorkMs, 1)} ms; event loop p99 ${f(loop.p99)} / макс ${f(loop.max)} ms; процес до готовност ${f(wall, 0)} ms)`)
      stopRows.push({ count, production: true, stopMs: stopped.stopMs, marked: report.marked, skipped: report.skipped, status: report.status, timedOut: report.timedOut })
      recoveryRows.push({ count, recoverMs: recovered.recoverMs, wallMs: wall, readiness: recovered.readiness, recovered: recovered.report.recovered, turns: recovered.report.turns, maxTurnWorkMs: recovered.report.maxTurnWorkMs, loopP99: loop.p99, loopMax: loop.max })
    } finally {
      await second.close().catch(() => undefined)
    }
  } finally {
    await worker.close().catch(() => undefined)
    db.dispose()
  }
}
console.log('')

if (args.json !== undefined) {
  writeFileSync(resolve(args.json), JSON.stringify({ host: hostname(), platform: process.platform, node: process.version, sizes: SIZES, markers: MARKERS, productionMaxStopMs: PRODUCTION_MAX_STOP_MS, stop: stopRows, recovery: recoveryRows }, null, 2))
  console.log(`Суровите резултати: ${resolve(args.json)}`)
}

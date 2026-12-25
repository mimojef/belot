/**
 * benchDominoContention — ИЗМЕРВАНЕ (НЕ проверка) на конкуренцията за SQLite записи между Домино и ВЪНШНИ потребители на същата база (Етап 5Ж, R2): BUSY/`locked`, повторения и компенсации на
 * игровото време, event loop, закъснение на срокове, WAL — при кратки и дълги външни записи, дълъг читател (като резервното копие `VACUUM INTO`) и периодичен `wal_checkpoint`.
 *
 * Модел: домино процес (реален runtime + реално трайно хранилище, `busy_timeout = 0`, `synchronous = FULL`) под натоварване от N мача; ВЪНШЕН процес върху същия файл със `busy_timeout = 5000`
 * (като останалите хранилища на платформата), който изпълнява зададения модел. Всичко върху ИЗОЛИРАНА временна база; никога production базата, `.env` или пътища на разработката.
 *
 * Локално измерване на dev машина — НЕ е доказателство за VPS (виж docs/domino-architecture.md, раздел 45; процедура за VPS: docs/domino-vps-measurements.md).
 *
 * Пускане (от папка server):
 *   npm run bench:domino-contention                       — всички сценарии (≈ 6–8 мин при 100 мача × 20 s)
 *   npm run bench:domino-contention -- --quick            — 40 мача × 8 s
 *   --only=base,long-writes   — подмножество; --matches=<N>; --seconds=<S>; --dir=<папка> (напр. на същата файлова система като production); --json=<файл>
 */
import { writeFileSync } from 'node:fs'
import { hostname, cpus, release, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { WorkerProcess, sleepMs } from './dominoCrashHarness.js'

const args = Object.fromEntries(process.argv.slice(2).map((item) => { const [key, ...rest] = item.replace(/^--/, '').split('='); return [key!, rest.length === 0 ? 'true' : rest.join('=')] }))
const QUICK = args.quick === 'true'
const MATCHES = Number(args.matches ?? (QUICK ? 40 : 100))
const SECONDS = Number(args.seconds ?? (QUICK ? 8 : 20))
const baseDir = args.dir === undefined ? undefined : resolve(args.dir)
if (process.env.NODE_ENV === 'production' && args['allow-production-host'] !== 'true') {
  console.error('Refusing to run: NODE_ENV=production. Heavy measurements must NOT run on the production server without a separate permission (pass --allow-production-host only with that permission).')
  process.exit(2)
}

type Scenario = { id: string; label: string; pattern: null | { kind: 'writes' | 'checkpoint' | 'reader'; periodMs: number; holdMs?: number; mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' } }
const SCENARIOS: Scenario[] = [
  { id: 'base', label: 'само Домино (контрола)', pattern: null },
  { id: 'short-writes', label: 'външни КРАТКИ записи: на 20 ms, lock 2 ms (≈ 10 % от времето)', pattern: { kind: 'writes', periodMs: 20, holdMs: 2 } },
  { id: 'medium-writes', label: 'външни СРЕДНИ записи: на 200 ms, lock 30 ms (≈ 15 %)', pattern: { kind: 'writes', periodMs: 200, holdMs: 30 } },
  { id: 'long-writes', label: 'външни ДЪЛГИ записи: на 2 s, lock 300 ms (≈ 15 %)', pattern: { kind: 'writes', periodMs: 2000, holdMs: 300 } },
  { id: 'very-long-write', label: 'ЕДИНИЧЕН много дълъг запис: на 10 s, lock 2 s (≈ 20 %)', pattern: { kind: 'writes', periodMs: 10_000, holdMs: 2000 } },
  { id: 'reader', label: 'дълъг ЧИТАТЕЛ (като резервното копие): снимка 8 s на всеки 10 s', pattern: { kind: 'reader', periodMs: 10_000, holdMs: 8000 } },
  { id: 'checkpoint-passive', label: 'checkpoint PASSIVE на всеки 500 ms', pattern: { kind: 'checkpoint', periodMs: 500, mode: 'PASSIVE' } },
  { id: 'checkpoint-truncate', label: 'checkpoint TRUNCATE на всеки 2 s (блокира писатели, докато чака читателите)', pattern: { kind: 'checkpoint', periodMs: 2000, mode: 'TRUNCATE' } },
]
const only = args.only === undefined ? null : args.only.split(',').map((item) => item.trim())

const f = (value: number, digits = 1): string => (Number.isFinite(value) ? value.toFixed(digits) : String(value))
function tempDb(): ReturnType<typeof createIsolatedDominoTestDb> {
  return createIsolatedDominoTestDb(baseDir === undefined ? {} : { baseDir })
}

console.log(`Domino contention benchmark (local, NOT a VPS proof) — ${hostname()} · ${process.platform} ${release()} · node ${process.version} · ${cpus().length}× ${cpus()[0]?.model.trim() ?? '?'} · ${(totalmem() / 2 ** 30).toFixed(1)} GiB`)
console.log(`${MATCHES} мача × ${SECONDS} s под натоварване; Домино: busy_timeout 0, synchronous FULL; външният процес: busy_timeout 5000. Формат: p50 / p95 / p99 / макс, ms.`)
console.log('')

const results: Array<Record<string, unknown>> = []
for (const scenario of SCENARIOS) {
  if (only !== null && !only.includes(scenario.id)) continue
  const db = tempDb()
  const server = await WorkerProcess.spawn('server', db.file, ['--admission=open'])
  const external = scenario.pattern === null ? null : await WorkerProcess.spawn('external', db.file)
  try {
    const loading = server.call('load', { matches: MATCHES, seconds: SECONDS, seed: 7 }, (SECONDS + 120) * 1000)
    await sleepMs(500) // натоварването стартира първо; външният модел се включва след секунда
    const outside = external === null || scenario.pattern === null ? null : external.call('run', { pattern: { ...scenario.pattern, durationMs: Math.max(1000, (SECONDS - 1) * 1000) } }, (SECONDS + 120) * 1000)
    const outcome = await loading
    const ext = outside === null ? null : await outside
    const writes = outcome.writes
    const stats = outcome.stats
    const row = {
      scenario: scenario.id,
      label: scenario.label,
      transitions: outcome.transitions,
      rejected: outcome.rejected,
      writes: { n: writes.n, p50: writes.p50, p95: writes.p95, p99: writes.p99, max: writes.max, over20: writes.over20 },
      loop: outcome.loop,
      lateness: outcome.lateness,
      persistWrites: stats.persistWrites,
      persistRetries: stats.persistRetries,
      persistFaults: stats.persistFaults,
      compensations: stats.compensations,
      compensatedMs: stats.compensatedMs,
      persistUnknown: stats.persistUnknown,
      overBudget: stats.persistWritesOverBudget,
      external: ext,
    }
    results.push(row)
    console.log(`▶ ${scenario.label}`)
    console.log(`    Домино: преходи ${outcome.transitions}, отказани ${outcome.rejected}; трайни записи (n=${writes.n}) ${f(writes.p50, 2)} / ${f(writes.p95, 2)} / ${f(writes.p99, 2)} / ${f(writes.max, 2)} ms; над 20 ms: ${writes.over20}`)
    console.log(`    повторения при BUSY: ${stats.persistRetries}, повреди на записа: ${stats.persistFaults}, компенсации на времето: ${stats.compensations} (общо ${f(stats.compensatedMs, 0)} ms), неясен COMMIT: ${stats.persistUnknown}`)
    console.log(`    event loop: ${f(outcome.loop.p50)} / ${f(outcome.loop.p95)} / ${f(outcome.loop.p99)} / ${f(outcome.loop.max)} ms; закъснение на сроковете (n=${outcome.lateness.n}): ${f(outcome.lateness.p50)} / ${f(outcome.lateness.p95)} / ${f(outcome.lateness.p99)} / ${f(outcome.lateness.max)} ms`)
    if (ext !== null) {
      console.log(`    ВЪНШЕН процес: ${ext.n} операции, BUSY/грешки ${ext.busyErrors}${ext.checkpointBusy > 0 ? `, checkpoint busy ${ext.checkpointBusy}` : ''}; изчакване за lock ${f(ext.waitP50, 2)} / ${f(ext.waitP95, 2)} / ${f(ext.waitP99, 2)} / ${f(ext.waitMax, 2)} ms; WAL макс ${f(ext.maxWalBytes / 2 ** 20, 2)} MiB (в края ${f(ext.finalWalBytes / 2 ** 20, 2)} MiB)`)
    }
    console.log('')
  } finally {
    await external?.close().catch(() => undefined)
    await server.close().catch(() => undefined)
    db.dispose()
  }
}

if (args.json !== undefined) {
  writeFileSync(resolve(args.json), JSON.stringify({ host: hostname(), platform: process.platform, node: process.version, matches: MATCHES, seconds: SECONDS, results }, null, 2))
  console.log(`Суровите резултати: ${resolve(args.json)}`)
}

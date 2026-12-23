/**
 * benchDominoReliability — ИЗМЕРВАНЕ (НЕ проверка) на трайното съхранение и възстановяването на Домино в ОТДЕЛНИ процеси (Етап 4Е): закъснение на трайния
 * запис (p50/p95/p99/p99.9/макс), event loop delay, закъснение на таймерите, възстановяване при 20/100/200 мача, контролирано спиране под натоварване и
 * анализ на опашката на fsync (необяснимият пик от ~50 ms от Етап 4В).
 *
 * Локално измерване на dev машина — НЕ е доказателство за VPS и НЕ е окончателен капацитет. Всичко върху ИЗОЛИРАНА временна база (WAL + synchronous=FULL);
 * гаранциите за трайност никога не се намаляват (`synchronous=OFF` се ползва само като диагностичен КОНТРОЛ в анализа върху отделна временна база).
 *
 * Процедура за VPS (виж docs/domino-architecture.md, раздел 32.9): НЕ се пуска върху production сървъра без отделно разрешение. Скриптът не чете `.env`,
 * не отваря production база и не пише извън подадената папка.
 *
 * Пускане (от папка server):
 *   npm run bench:domino-reliability                      — всичко (≈ 6–8 мин)
 *   npm run bench:domino-reliability -- --quick           — 20 и 100 мача, по-кратки прозорци
 *   npm run bench:domino-reliability -- --only=analysis   — само анализът на опашката на fsync (≈ 1 мин)
 *   --only=load,recovery,stop,analysis   — подмножество; --dir=<папка> — временната база там (напр. на същата файлова система като production);
 *   --json=<файл> — суровите резултати за сравнение между машини.
 */
import { performance, PerformanceObserver } from 'node:perf_hooks'
import { mkdtempSync, rmSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import { tmpdir, hostname, cpus, release, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chooseDominoFallbackBotDecision, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { WorkerProcess, inspectDb, outboxProblems, sleepMs, tilesConserved } from './dominoCrashHarness.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { seeded } from './dominoTestTable.js'

const args = Object.fromEntries(process.argv.slice(2).map((item) => { const [key, ...rest] = item.replace(/^--/, '').split('='); return [key!, rest.length === 0 ? 'true' : rest.join('=')] }))
const QUICK = args.quick === 'true'
const only = (args.only ?? 'load,recovery,stop,analysis').split(',').map((item) => item.trim())
const baseDir = args.dir === undefined ? undefined : resolve(args.dir)
if (process.env.NODE_ENV === 'production' && args['allow-production-host'] !== 'true') {
  console.error('Refusing to run: NODE_ENV=production. Heavy measurements must NOT run on the production server without a separate permission (pass --allow-production-host only with that permission).')
  process.exit(2)
}
const results: Record<string, unknown> = {}
const f = (value: number, digits = 1): string => value.toFixed(digits)
const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!
}
const median = (values: number[]): number => percentile(values, 50)

function tempDb(): ReturnType<typeof createIsolatedDominoTestDb> {
  return createIsolatedDominoTestDb(baseDir === undefined ? {} : { baseDir })
}

console.log(`Domino reliability benchmark (local, NOT a VPS proof) — ${hostname()} · ${process.platform} ${release()} · node ${process.version} · ${cpus().length}× ${cpus()[0]?.model.trim() ?? '?'} · ${(totalmem() / 2 ** 30).toFixed(1)} GiB`)
console.log(`Реални отделни процеси, реална изолирана SQLite база (WAL + synchronous=FULL)${baseDir === undefined ? ` във временна папка на ОС (${tmpdir()})` : ` в ${baseDir}`}; секции: ${only.join(', ')}${QUICK ? '; --quick' : ''}`)
console.log('Формат на закъсненията: p50 / p95 / p99 (/ p99.9) / макс, ms. На Windows тикът на таймерите е ~15,6 ms: event loop delay на празен процес ≈ 16 ms.\n')

const SIZES = QUICK ? [20, 100] : [20, 100, 200]

// ── 1. Натоварване: трайният запис, event loop и закъснението на таймерите ──

async function sectionLoad(): Promise<void> {
  console.log('[1] Работа под натоварване (хора мислят 0,3–4 s, 25 % от ходовете се пропускат → изтичане на срока и бот; време за ход 5 s)')
  const rows: unknown[] = []
  for (const count of SIZES) {
    const db = tempDb()
    const worker = await WorkerProcess.spawn('server', db.file, ['--admission=open'])
    try {
      const outcome = await worker.call('load', { matches: count, seconds: QUICK ? 10 : 20, seed: 7 }, 300_000)
      const w = outcome.writes
      console.log(`  ${String(count).padStart(3)} мача, ${f(outcome.seconds)} s: преходи ${outcome.transitions} (системни ${outcome.system}), отказани ${outcome.rejected}, ELU ${f(outcome.elu * 100)} %`)
      console.log(`      трайни записи (n=${w.n}): ${f(w.p50, 2)} / ${f(w.p95, 2)} / ${f(w.p99, 2)} / ${f(w.p999, 2)} / ${f(w.max, 2)} ms; над 20 ms: ${w.over20}`)
      console.log(`      event loop delay: ${f(outcome.loop.p50)} / ${f(outcome.loop.p95)} / ${f(outcome.loop.p99)} / ${f(outcome.loop.max)} ms`)
      console.log(`      закъснение на сроковете (n=${outcome.lateness.n}): ${f(outcome.lateness.p50)} / ${f(outcome.lateness.p95)} / ${f(outcome.lateness.p99)} / ${f(outcome.lateness.max)} ms`)
      console.log(`      мек бюджет: най-дълъг цикъл ${f(outcome.stats.persistMaxTurnMs)} ms (бюджет 20), надхвърляния на цикъл ${outcome.stats.persistTurnOverruns}, отделни записи над целия бюджет ${outcome.stats.persistWritesOverBudget}, отложени срокове ${outcome.stats.persistSystemBudgetDeferrals}, отказани по бюджета ${outcome.stats.persistClientBudgetRejections}`)
      rows.push({ count, ...outcome })
    } finally {
      await worker.close()
      db.dispose()
    }
  }
  results.load = rows
  console.log('')
}

// ── 2. Възстановяване при 20 / 100 / 200 мача (отделни процеси) ─────────────

async function sectionRecovery(): Promise<void> {
  console.log('[2] Възстановяване при старт — нов процес върху базата, оставена от прекратен (срив) или спрян (контролирано спиране) процес')
  const rows: unknown[] = []
  for (const mode of ['crash', 'stop'] as const) {
    for (const count of SIZES) {
      const wall: number[] = []
      const inside: number[] = []
      const turns: number[] = []
      const maxTurn: number[] = []
      const loopP99: number[] = []
      const loopMax: number[] = []
      const repeats = QUICK ? 1 : 3
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        const db = tempDb()
        const first = await WorkerProcess.spawn('server', db.file, ['--admission=open'])
        try {
          await first.call('populate', { matches: count, moves: true }, 300_000)
          if (mode === 'crash') {
            first.kill()
            await first.waitExit()
          } else {
            const stopped = await first.call('shutdown')
            if (stopped.report.skipped !== 0) throw new Error('the stop skipped matches')
            await first.close()
          }
          const began = performance.now()
          const second = await WorkerProcess.spawn('server', db.file, ['--admission=closed'])
          try {
            const recovered = await second.call('recover', { timeoutMs: 120_000 }, 150_000)
            wall.push(performance.now() - began)
            if (recovered.readiness !== 'ready' || recovered.report.recovered !== count) throw new Error(`recovery ${recovered.readiness} ${recovered.report.recovered}/${count}`)
            inside.push(recovered.recoverMs)
            turns.push(recovered.report.turns)
            maxTurn.push(recovered.report.maxTurnWorkMs)
            const loop = await second.call('loopDelay')
            loopP99.push(loop.p99)
            loopMax.push(loop.max)
          } finally {
            await second.close()
          }
        } finally {
          await first.close().catch(() => undefined)
          db.dispose()
        }
      }
      console.log(`  ${mode === 'crash' ? 'срив (savedAt)' : 'контролирано спиране (stoppedAt)'}, ${String(count).padStart(3)} мача (${repeats}×): възстановяване ${f(median(inside))} ms (мин ${f(Math.min(...inside))}, макс ${f(Math.max(...inside))}); с пускането на процеса ${f(median(wall))} ms; на мач ${f(median(inside) / count, 2)} ms; цикли ${f(median(turns), 0)}; най-дълъг цикъл ${f(median(maxTurn))} ms; event loop p99 ${f(median(loopP99))} / макс ${f(Math.max(...loopMax))} ms`)
      rows.push({ mode, count, inside, wall, turns, maxTurn, loopP99, loopMax })
    }
  }
  results.recovery = rows
  console.log('')
}

// ── 3. Контролирано спиране под натоварване ─────────────────────────────────

async function sectionStop(): Promise<void> {
  console.log('[3] Контролирано спиране ПОД натоварване (играта тече; спирането се иска по средата), после рестарт и проверка на трайното състояние')
  const rows: unknown[] = []
  for (const count of SIZES) {
    const db = tempDb()
    const worker = await WorkerProcess.spawn('server', db.file, ['--admission=open'])
    try {
      const loading = worker.call('load', { matches: count, seconds: 60, seed: 11 }, 300_000)
      await sleepMs(QUICK ? 3000 : 5000)
      const stopped = await worker.call('shutdown', {}, 60_000)
      const stoppedRuntime = await worker.call('stats')
      void stoppedRuntime
      await loading.catch(() => undefined)
      const report = stopped.report
      await worker.close()
      const dump = inspectDb(db.file)
      const marked = Object.values(dump.matches).filter((match) => match.status === 'in-progress' && match.snapshot?.stoppedAt !== null).length
      const second = await WorkerProcess.spawn('server', db.file, ['--admission=closed'])
      try {
        const recovered = await second.call('recover', { timeoutMs: 120_000 }, 150_000)
        const after = inspectDb(db.file)
        let tiles = true
        for (const match of Object.values(after.matches)) if (match.status === 'in-progress' && !tilesConserved(match.snapshot.state)) tiles = false
        console.log(`  ${String(count).padStart(3)} мача под натоварване: спиране ${f(stopped.stopMs)} ms (маркирани ${report.marked}, пропуснати ${report.skipped}, опити ${report.attempts}, неясни проверени ${report.settled.written + report.settled.notWritten}); маркери в базата ${marked}; рестарт: възстановени ${recovered.report.recovered}/${recovered.report.total}, готовност ${recovered.readiness}; outbox проблеми ${outboxProblems(after).length}; плочки цели ${tiles}`)
        rows.push({ count, stopMs: stopped.stopMs, report, recovered: recovered.report.recovered, total: recovered.report.total })
      } finally {
        await second.close()
      }
    } finally {
      await worker.close().catch(() => undefined)
      db.dispose()
    }
  }
  results.stop = rows
  console.log('')
}

// ── 4. Анализ на опашката на fsync (необяснимият пик от ~50 ms, Етап 4В) ────

type Sample = { start: number; end: number; ms: number }

function summarize(label: string, samples: Sample[], gcs: Array<{ start: number; end: number }>): Record<string, number> {
  const values = samples.map((sample) => sample.ms)
  const slow = samples.filter((sample) => sample.ms > 15)
  const withGc = slow.filter((sample) => gcs.some((gc) => gc.start < sample.end && gc.end > sample.start))
  const over = (limit: number): number => values.filter((value) => value > limit).length
  // Разстояние (в брой операции) между последователните бавни операции: периодичност = периодично събитие (напр. автоматичен checkpoint на WAL).
  const slowIndexes = samples.flatMap((sample, index) => (sample.ms > 15 ? [index] : []))
  const gaps = slowIndexes.slice(1).map((index, position) => index - slowIndexes[position]!)
  const spacing = gaps.length === 0 ? 'няма' : `медиана ${median(gaps)} (мин ${Math.min(...gaps)}, макс ${Math.max(...gaps)})`
  console.log(`  ${label.padEnd(44)} n=${String(values.length).padStart(5)}  ${f(percentile(values, 50), 2)} / ${f(percentile(values, 95), 2)} / ${f(percentile(values, 99), 2)} / ${f(percentile(values, 99.9), 2)} / ${f(Math.max(...values), 2)} ms  >10: ${over(10)}  >20: ${over(20)}  >30: ${over(30)}  >50: ${over(50)}  (бавни >15 ms: ${slow.length}, от тях съвпадат със GC: ${withGc.length}; разстояние между бавните, в операции: ${spacing})`)
  return { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99), p999: percentile(values, 99.9), max: Math.max(...values), over20: over(20), over50: over(50), slow: slow.length, slowWithGc: withGc.length }
}

async function sectionAnalysis(): Promise<void> {
  const count = QUICK ? 1500 : 4000
  console.log(`[4] Анализ на опашката на закъснението на трайния запис (${count} операции на слой; p50 / p95 / p99 / p99.9 / макс)`)
  const gcs: Array<{ start: number; end: number }> = []
  const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) gcs.push({ start: entry.startTime, end: entry.startTime + entry.duration }) })
  observer.observe({ entryTypes: ['gc'] })
  const out: Record<string, unknown> = {}
  const dir = mkdtempSync(join(baseDir ?? tmpdir(), 'pika-domino-store-fsync-'))
  try {
    // А) Суров fsync на файл (без SQLite): запис на 4 KiB + fsync — чиста цена на диска и ОС.
    {
      const file = join(dir, 'raw-fsync.bin')
      const fd = openSync(file, 'w')
      const buffer = Buffer.alloc(4096, 7)
      const samples: Sample[] = []
      for (let index = 0; index < count; index += 1) {
        const start = performance.now()
        writeSync(fd, buffer, 0, buffer.length, 0)
        fsyncSync(fd)
        const end = performance.now()
        samples.push({ start, end, ms: end - start })
      }
      closeSync(fd)
      out.rawFsync = summarize('суров fsync на файл (без SQLite)', samples, gcs)
    }
    // Б) Гол SQLite: BEGIN IMMEDIATE; INSERT; COMMIT при WAL + synchronous=FULL (по подразбиране: автоматичен checkpoint на всеки 1000 страници на WAL);
    //    КОНТРОЛИ: synchronous=OFF (никога за production) и FULL с изключен автоматичен checkpoint (трайността е същата — всеки COMMIT пак е с fsync на WAL).
    for (const mode of ['FULL', 'FULL-NOCKPT', 'OFF'] as const) {
      const db = new DatabaseSync(join(dir, `bare-${mode}.sqlite`))
      db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${mode === 'OFF' ? 'OFF' : 'FULL'}; ${mode === 'FULL-NOCKPT' ? 'PRAGMA wal_autocheckpoint = 0;' : ''} CREATE TABLE t (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);`)
      const payload = 'x'.repeat(3000)
      const insert = db.prepare('INSERT INTO t (payload) VALUES (?)')
      const samples: Sample[] = []
      for (let index = 0; index < count; index += 1) {
        const start = performance.now()
        db.exec('BEGIN IMMEDIATE;')
        insert.run(payload)
        db.exec('COMMIT;')
        const end = performance.now()
        samples.push({ start, end, ms: end - start })
      }
      db.close()
      out[`bare${mode}`] = summarize(mode === 'FULL' ? 'гол SQLite, WAL + synchronous=FULL' : mode === 'FULL-NOCKPT' ? 'гол SQLite, FULL, wal_autocheckpoint=0 (контрол)' : 'гол SQLite, synchronous=OFF (само КОНТРОЛ)', samples, gcs)
    }
    // В) Store на Домино: реални преходи (saveTransition) — ход след ход, мач след мач.
    {
      const db = tempDb()
      try {
        const raw = db.connect()
        const store = createDominoMatchStoreForDatabase(raw as never)
        const clock = new FakeClock(1_700_000_000_000)
        const scheduler = new FakeScheduler(clock)
        const samples: Sample[] = []
        let transitions = 0
        const persistence = {
          createMatch: store.createMatch,
          resolveUnconfirmed: store.resolveUnconfirmed,
          saveTransition: (input: Parameters<typeof store.saveTransition>[0]) => {
            const start = performance.now()
            const result = store.saveTransition(input)
            const end = performance.now()
            samples.push({ start, end, ms: end - start })
            transitions += 1
            return result
          },
        }
        const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(5), seedSource: seeded(6), seatRandom: seeded(7), workClock: () => 0 }, { persistence: persistence as never })
        let matchNo = 0
        while (transitions < count) {
          if (matchNo > 5000) throw new Error('the analysis loop did not make progress')
          matchNo += 1
          const id = `an-${matchNo}`
          const started = runtime.startMatch({ matchId: id, playerIds: [`${id}-a`, `${id}-b`], table: { tableId: `t-${id}`, creatorProfileId: `${id}-a`, entryFee: 0 }, targetScore: 1 })
          if (started.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(started)}`)
          scheduler.runImmediates()
          scheduler.advanceBy(1100)
          for (let guard = 0; guard < 400 && transitions < count; guard += 1) {
            const state = runtime.getMatchStateCopy(id)
            if (state === null || state.phase === 'finished' || state.round.currentPlayerId === null) break
            const mover = state.round.currentPlayerId
            const view = runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
            runtime.submitClientCommand(id, mover, commandOfDecision(view, chooseDominoFallbackBotDecision(view), id))
            scheduler.runImmediates()
          }
          // Крайният резултат се потвърждава (с точния instance и ревизия), за да не се натрупват задържани мачове.
          const info = runtime.getMatchInfo(id)
          if (info !== null && state_finished(runtime, id)) runtime.acknowledgeMatchResult(id, info.instance, info.revision)
        }
        const stats = store.getStatsForServer()
        out.store = summarize('store на Домино: saveTransition (реални ходове)', samples, gcs)
        console.log(`      сериализация+сума ${f(stats.serializeMs)} ms общо, SQLite ${f(stats.sqliteMs)} ms общо, най-дълъг SQLite ${f(stats.maxSqliteMs, 2)} ms; бележка: цената на записа е практически изцяло в SQLite/fsync`)
        runtime.stop()
        store.close()
      } finally {
        db.dispose()
      }
    }
    // Изводи: делът на опашката, обяснен от GC, и контролът с synchronous=OFF.
    // Цената на самия checkpoint (изолирано): PASSIVE checkpoint след серия записи.
    {
      const db = new DatabaseSync(join(dir, 'checkpoint.sqlite'))
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);')
      const insert = db.prepare('INSERT INTO t (payload) VALUES (?)')
      const durations: number[] = []
      for (let round = 0; round < 6; round += 1) {
        for (let index = 0; index < 350; index += 1) { db.exec('BEGIN IMMEDIATE;'); insert.run('x'.repeat(3000)); db.exec('COMMIT;') }
        const start = performance.now()
        db.exec('PRAGMA wal_checkpoint(PASSIVE);')
        durations.push(performance.now() - start)
      }
      db.close()
      out.checkpoint = { durations }
      console.log(`  изолиран PASSIVE checkpoint на ≈ 350 записа (≈ 1000 страници WAL): ${durations.map((value) => f(value, 1)).join(' / ')} ms`)
    }
    const full = out.bareFULL as Record<string, number>
    const nocheckpoint = out['bareFULL-NOCKPT'] as Record<string, number>
    const off = out.bareOFF as Record<string, number>
    const raw = out.rawFsync as Record<string, number>
    console.log(`  извод: суровият fsync без SQLite е тесен (p99.9 ${f(raw.p999!, 2)}, макс ${f(raw.max!, 2)} ms); гол SQLite с FULL има опашка ${f(full.p999!, 2)} / ${f(full.max!, 2)} ms, която е ПЕРИОДИЧНА; с изключен автоматичен checkpoint (трайността е същата) опашката е ${f(nocheckpoint.p999!, 2)} / ${f(nocheckpoint.max!, 2)} ms; при synchronous=OFF — ${f(off.p999!, 2)} / ${f(off.max!, 2)} ms. GC съвпада с ${full.slowWithGc} от ${full.slow} бавни операции.`)
    results.analysis = out
  } finally {
    observer.disconnect()
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('')
}

function state_finished(runtime: { getMatchStateCopy(id: string): { phase: string } | null }, id: string): boolean {
  return runtime.getMatchStateCopy(id)?.phase === 'finished'
}

for (const section of only) {
  if (section === 'load') await sectionLoad()
  else if (section === 'recovery') await sectionRecovery()
  else if (section === 'stop') await sectionStop()
  else if (section === 'analysis') await sectionAnalysis()
  else console.log(`unknown section: ${section}`)
}
if (args.json !== undefined) writeFileSync(resolve(args.json), JSON.stringify({ host: hostname(), platform: process.platform, release: release(), node: process.version, quick: QUICK, results }, null, 2))

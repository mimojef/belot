/**
 * benchDominoRecovery — измерване (НЕ проверка) на възстановяването при старт на Домино (Етап 4Г): време за възстановяване на 20, 100 и 200 едновременни
 * мача, цена на мач, закъснение на event loop-а и влияние на мекия бюджет на цикъл. Реални таймери и продукционни входове (createDominoRuntime,
 * createDominoRecovery, createDominoMatchStore), изолирана временна база (WAL + synchronous=FULL), един процес.
 *
 * ЛОКАЛНО измерване на dev машина (Windows) — НЕ е доказателство за VPS и НЕ е окончателен капацитет.
 *
 * Пускане: npm run bench:domino-recovery (от папка server); `--quick` — само 20 и 100 мача, едно повторение; `--dir=<папка>` — временната база там.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import {
  chooseDominoFallbackBotDecision,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import { createDominoRuntimeWithDependencies, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMatchStore, createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { createDominoRecovery } from '../src/games/domino/recovery/dominoRecovery.js'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { FaultDb } from './dominoTestFaultDb.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { seeded } from './dominoTestTable.js'

const QUICK = process.argv.includes('--quick')
const dirArg = process.argv.find((argument) => argument.startsWith('--dir='))?.slice('--dir='.length)
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const percentile = (values: number[], p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!
}
const median = (values: number[]): number => percentile(values, 50)
const f = (value: number, digits = 1): string => value.toFixed(digits)

/** Изгражда `count` активни мача с различни състояния (раздаване, човешки ход, бот, пауза не — само активни) и „срив“ или контролирано спиране. */
function buildMatches(file: string, count: number, mode: 'crash' | 'stop', baseTime: number): void {
  const clock = new FakeClock(baseTime)
  const scheduler = new FakeScheduler(clock)
  const fault = new FaultDb(new DatabaseSync(file, { enableForeignKeyConstraints: true }))
  let tick = 1_900_000_000_000
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (tick += 1), failStop: (error) => { throw error } })
  const notes: DominoRuntimeNotification[] = []
  const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(7), seedSource: seeded(8), seatRandom: seeded(9), workClock: () => 0 }, { onNotification: (note) => { notes.push(note) }, persistence: store as never })
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const id = `bench-${String(index).padStart(4, '0')}`
    ids.push(id)
    const players = index % 4 === 0 ? [`${id}-a`, `${id}-b`, `${id}-c`, `${id}-d`] : [`${id}-a`, `${id}-b`]
    const started = runtime.startMatch({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0]!, entryFee: 500 } })
    if (started.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(started)}`)
    scheduler.runImmediates()
  }
  scheduler.advanceTo(clock.value + 1000)
  scheduler.runImmediates()
  const humanMove = (id: string): void => {
    const state = runtime.getMatchStateCopy(id)!
    const mover = state.round.currentPlayerId!
    if (state.control[mover] !== 'human') return
    const view = runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
    runtime.submitClientCommand(id, mover, commandOfDecision(view, chooseDominoFallbackBotDecision(view), id))
    scheduler.runImmediates()
  }
  // Различни състояния: част от играчите играят, част мълчат (изтичане → бот), няколко кръга.
  for (let round = 0; round < 3; round += 1) {
    for (const [index, id] of ids.entries()) if ((index + round) % 3 !== 0) humanMove(id)
    scheduler.advanceTo(clock.value + (round === 1 ? 16_000 : 2500))
    scheduler.runImmediates()
  }
  if (mode === 'stop') {
    const entries = ids.map((matchId) => ({ matchId, expectedRevision: runtime.getMatchInfo(matchId)!.revision }))
    const marked = store.markStopped(entries, clock.value) as { status: string }
    if (marked.status !== 'done') throw new Error(`markStopped: ${JSON.stringify(marked)}`)
  }
  runtime.stop()
  store.close()
}

type Run = { readyMs: number; turns: number; maxTurnMs: number; totalWorkMs: number; loopP99: number; loopMax: number; perMatch: number[]; recovered: number; other: number; wakeups: number }

async function recoverOnce(file: string, matches: number, workBudgetMs: number): Promise<Run> {
  const store = await createDominoMatchStore(file, { failStop: (error) => { throw error } })
  const notes: DominoRuntimeNotification[] = []
  const runtime = createDominoRuntime({ onNotification: (note) => { notes.push(note) }, persistence: store as never, admission: 'closed' })
  const recovery = createDominoRecovery({ store: store as never, runtime }, { limits: { maxWorkMsPerTurn: workBudgetMs } })
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  histogram.enable()
  await sleep(20) // стабилизира хистограмата
  const began = performance.now()
  recovery.start()
  while (recovery.getReadiness() === 'recovering') await sleep(1)
  const readyMs = performance.now() - began
  histogram.disable()
  const report = recovery.getReport()
  try {
    if (recovery.getReadiness() !== 'ready' || report.recovered !== matches) throw new Error(`recovery: ${recovery.getReadiness()} recovered ${report.recovered}/${matches}`)
    return {
      readyMs, turns: report.turns, maxTurnMs: report.maxTurnWorkMs, totalWorkMs: report.totalWorkMs, loopP99: histogram.percentile(99) / 1e6, loopMax: histogram.max / 1e6,
      perMatch: report.matches.map((item) => item.workMs), recovered: report.recovered, other: report.total - report.recovered, wakeups: report.wakeups,
    }
  } finally {
    recovery.stop()
    runtime.stop()
    store.close()
  }
}

console.log(`Domino recovery benchmark (local, NOT a VPS proof; one process; WAL + synchronous=FULL; node ${process.version}; real timers, product entries)`)
console.log('Формат: p50 / p95 / max; на Windows тикът на таймерите е ~15,6 ms (event loop delay на празен процес ≈ 16 ms).\n')

const sizes = QUICK ? [20, 100] : [20, 100, 200]
const repeats = QUICK ? 1 : 3
const db = createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg })
console.log(`Временна база: ${db.dir} (${dirArg === undefined ? `системен temp ${tmpdir()}` : 'зададена папка'})\n`)
try {
  for (const mode of ['crash', 'stop'] as const) {
    for (const count of sizes) {
      const runs: Run[] = []
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        const scratch = createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg })
        try {
          buildMatches(scratch.file, count, mode, Date.now() - 120_000)
          runs.push(await recoverOnce(scratch.file, count, 10))
        } finally {
          scratch.dispose()
        }
      }
      const readyMs = runs.map((run) => run.readyMs)
      const perMatch = runs.flatMap((run) => run.perMatch)
      console.log(`${mode === 'crash' ? 'срив (savedAt)' : 'контролирано спиране (stoppedAt)'}, ${count} мача (${repeats} повторения):`)
      console.log(`  време до готовност: ${f(median(readyMs))} ms (мин ${f(Math.min(...readyMs))}, макс ${f(Math.max(...readyMs))}); на мач ${f(median(readyMs) / count, 2)} ms`)
      console.log(`  работа на мач (четене + проверка + запис + регистрация): ${f(percentile(perMatch, 50), 2)} / ${f(percentile(perMatch, 95), 2)} / ${f(Math.max(...perMatch), 2)} ms`)
      console.log(`  цикли ${f(median(runs.map((run) => run.turns)), 0)}; най-дълъг цикъл на синхронна работа ${f(median(runs.map((run) => run.maxTurnMs)))} ms (макс ${f(Math.max(...runs.map((run) => run.maxTurnMs)))}); event loop p99 ${f(median(runs.map((run) => run.loopP99)))} / макс ${f(Math.max(...runs.map((run) => run.loopMax)))} ms`)
    }
    console.log('')
  }
  // Влиянието на мекия бюджет на цикъл (200 мача, срив).
  const size = QUICK ? 100 : 200
  console.log(`Мек бюджет на цикъл (срив, ${size} мача):`)
  for (const budget of [2, 10, 50, 1000]) {
    const scratch = createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg })
    try {
      buildMatches(scratch.file, size, 'crash', Date.now() - 120_000)
      const run = await recoverOnce(scratch.file, size, budget)
      console.log(`  бюджет ${String(budget).padStart(4)} ms: готовност ${f(run.readyMs)} ms; цикли ${run.turns}; най-дълъг цикъл ${f(run.maxTurnMs)} ms; event loop p99 ${f(run.loopP99)} / макс ${f(run.loopMax)} ms`)
    } finally {
      scratch.dispose()
    }
  }
} finally {
  db.dispose()
}

/**
 * benchDominoRuntimePersistence — измерване на runtime на Домино С трайния запис (Етап 4В) срещу същия runtime БЕЗ запис, с РЕАЛНИ таймери на Node.js.
 *
 * НЕ е проверка и НЕ е доказателство за production капацитета: числата са от локалната машина (Windows, тик на таймерите ~15,6 ms), ЕДНА нишка,
 * временна SQLite база с WAL + synchronous = FULL (гаранциите за трайност не са занижени). Окончателният капацитет се определя след измерване на VPS
 * (fsync, прагът 30 ms за event loop) — тук НЕ се фиксира брой мачове.
 *
 * Модел на натоварването: N едновременни мача (половината с 2, половината с 4 играчи), време за ход 5 s; „играчите“ мислят 0,3–4 s, 25 % от
 * ходовете се пропускат (изтичане → заместване с бот), заместеният се връща след 2–8 s (50 %); приключил мач се заменя с нов (N е постоянно).
 * Измерва се: прехода/s, натоварване на нишката (ELU), закъснение на event loop-а, продължителност на отделния трайен запис, закъснение на
 * системните срокове (реално време минус срока), мекият бюджет (отложени срокове и стартове, клиентски откази, надхвърляне) и възстановяването на N мача
 * след блокирана база (всички мачове се деблокират едновременно).
 *
 * Пускане: npm run bench:domino-runtime-persistence (от папка server). По избор: DOMINO_BENCH_SECONDS=8, `-- --quick` (по-къси прозорци, по-малко N),
 * `-- --dir=D:\tmp` (папка за временната база — друг диск).
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { chooseDominoFallbackBotDecision, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeNotification, type DominoRuntimePersistence, type DominoRuntimeStats } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMonotonicClock, createNodeDominoScheduler } from '../src/games/domino/runtime/dominoRuntimeTime.js'
import { createDominoMatchStore, type DominoMatchStore } from '../src/games/domino/store/dominoMatchStore.js'
import { commandOfDecision } from './dominoTestBot.js'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { makeRng } from './dominoTestTable.js'

const QUICK = process.argv.includes('--quick')
const SECONDS = Number(process.env.DOMINO_BENCH_SECONDS ?? (QUICK ? 4 : 8))
const dirArg = process.argv.find((arg) => arg.startsWith('--dir='))?.slice('--dir='.length)
const WARMUP_MS = 2000
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function percentiles(values: readonly number[]): { p50: number; p95: number; p99: number; max: number; n: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, n: 0 }
  const sorted = Float64Array.from(values).sort()
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[sorted.length - 1]!, n: sorted.length }
}
const f = (value: number, digits = 2): string => value.toFixed(digits)
const fmt = (p: { p50: number; p95: number; p99: number; max: number }, digits = 2): string => `${f(p.p50, digits)} / ${f(p.p95, digits)} / ${f(p.p99, digits)} / ${f(p.max, digits)}`

type Row = {
  label: string
  transitionsPerSecond: number
  elu: number
  loop: { p50: number; p95: number; p99: number; max: number }
  write: { p50: number; p95: number; p99: number; max: number; n: number }
  lateness: { p50: number; p95: number; p99: number; max: number; n: number }
  stats: DominoRuntimeStats
  base: DominoRuntimeStats
  failures: number
}

async function scenario(label: string, matches: number, withStore: boolean, seconds: number): Promise<Row> {
  const db = withStore ? createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg }) : null
  let store: DominoMatchStore | null = null
  const writes: number[] = []
  const lateness: number[] = []
  const clock = createDominoMonotonicClock()
  const scheduler = createNodeDominoScheduler()
  const rng = makeRng(matches * 7919 + (withStore ? 1 : 0))
  const timeouts = new Set<ReturnType<typeof setTimeout>>()
  let measuring = false
  let nextId = 0
  let stopped = false
  let runtime: DominoRuntime
  const dueOf = new Map<string, number>()
  let persistence: DominoRuntimePersistence | undefined
  if (db !== null) {
    store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
    const s = store
    const timed = <T>(fn: () => T): T => {
      const started = performance.now()
      const result = fn()
      if (measuring) writes.push(performance.now() - started)
      return result
    }
    persistence = {
      createMatch: (input) => timed(() => s.createMatch(input as never)) as never,
      saveTransition: (input) => timed(() => s.saveTransition(input as never)) as never,
      resolveUnconfirmed: (matchId) => timed(() => s.resolveUnconfirmed(matchId)) as never,
    }
  }
  const startOne = (): void => {
    const players = nextId % 2 === 0 ? 2 : 4
    const id = `bm-${nextId}`
    const ids = Array.from({ length: players }, (_, seat) => `bm${nextId}p${seat}`)
    nextId += 1
    const request = { matchId: id, playerIds: ids, turnSeconds: 5, targetScore: players === 2 ? 40 : 80, table: { tableId: `tb-${id}`, creatorProfileId: ids[0]!, entryFee: 0 } }
    const attempt = (tries: number): void => {
      if (stopped) return
      const result = runtime.startMatch(request)
      if (result.status === 'rejected' && result.reason === 'overloaded' && tries < 200) setImmediate(() => attempt(tries + 1)) // следващия цикъл: бюджетът е подновен
    }
    attempt(0)
  }
  const humanMoveLater = (matchId: string): void => {
    if (rng() < 0.25) return // пропуснат ход: срокът изтича и ботът поема
    const handle = setTimeout(() => {
      timeouts.delete(handle)
      if (stopped) return
      const state = runtime.getMatchStateCopy(matchId)
      if (state === null || state.phase !== 'round-active' || state.timing?.kind !== 'turn') return
      const mover = state.round.currentPlayerId!
      if (state.control[mover] !== 'human') return
      const view = runtime.getDelivery(matchId, mover)?.view.round as unknown as DominoRoundView | undefined
      if (view === undefined) return
      runtime.submitClientCommand(matchId, mover, commandOfDecision(view, chooseDominoFallbackBotDecision(view), matchId))
    }, 300 + Math.floor(rng() * 3700))
    timeouts.add(handle)
  }
  const returnLater = (matchId: string, playerId: string): void => {
    if (rng() < 0.5) return
    const handle = setTimeout(() => {
      timeouts.delete(handle)
      if (stopped) return
      const state = runtime.getMatchStateCopy(matchId)
      if (state === null || state.phase === 'finished' || state.control[playerId] !== 'bot' || state.statuses[playerId] !== 'active') return
      runtime.submitClientCommand(matchId, playerId, { type: 'resume', matchId, playerId, controlEpoch: state.controlEpoch[playerId] })
    }, 2000 + Math.floor(rng() * 6000))
    timeouts.add(handle)
  }
  const onNotification = (note: DominoRuntimeNotification): void => {
    if (stopped) return
    if (note.kind === 'match-finished') {
      runtime.acknowledgeMatchResult(note.matchId, note.instance, note.revision)
      runtime.releaseMatch(note.matchId)
      dueOf.delete(note.matchId)
      startOne()
      return
    }
    if (note.kind !== 'match-updated' && note.kind !== 'match-started') return
    const id = note.matchId
    if (measuring && note.kind === 'match-updated' && note.trigger === 'system' && note.action !== 'infrastructure-pause') {
      const due = dueOf.get(id)
      if (due !== undefined) lateness.push(Math.max(0, clock.now() - due))
    }
    const info = runtime.getMatchInfo(id)
    if (info !== null && info.timer !== null) dueOf.set(id, info.timer.dueAt)
    const state = runtime.getMatchStateCopy(id)
    if (state === null || state.phase !== 'round-active' || state.timing?.kind !== 'turn') return
    const mover = state.round.currentPlayerId!
    if (state.control[mover] === 'human') humanMoveLater(id)
    for (const playerId of state.playerOrder) if (state.control[playerId] === 'bot' && state.statuses[playerId] === 'active' && playerId !== mover) returnLater(id, playerId)
  }
  runtime = createDominoRuntimeWithDependencies({ clock, scheduler }, { onNotification, ...(persistence === undefined ? {} : { persistence }) })
  for (let index = 0; index < matches; index += 1) startOne()
  await sleep(WARMUP_MS)
  const base = runtime.getStats()
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  histogram.enable()
  const eluStart = performance.eventLoopUtilization()
  measuring = true
  const windowStart = performance.now()
  await sleep(seconds * 1000)
  const elapsed = (performance.now() - windowStart) / 1000
  const elu = performance.eventLoopUtilization(eluStart)
  measuring = false
  histogram.disable()
  const stats = runtime.getStats()
  stopped = true
  for (const handle of timeouts) clearTimeout(handle)
  runtime.stop()
  const audit = store === null ? null : store.auditStore()
  const failures = (stats.faults - base.faults) + (stats.persistFaults - base.persistFaults) + (audit !== null && !(audit.status === 'ok' && audit.value.ok) ? 1 : 0)
  store?.close()
  db?.dispose()
  return {
    label,
    transitionsPerSecond: (stats.transitions - base.transitions) / elapsed,
    elu: elu.utilization * 100,
    loop: { p50: histogram.percentile(50) / 1e6, p95: histogram.percentile(95) / 1e6, p99: histogram.percentile(99) / 1e6, max: histogram.max / 1e6 },
    write: percentiles(writes),
    lateness: percentiles(lateness),
    stats,
    base,
    failures,
  }
}

/**
 * Възстановяване след блокирана база: N мача (2 играчи, 5 s на ход), никой не играе. Втора връзка държи write lock от 4,5-ата до 9-ата секунда; срокът на
 * първия ход изтича на 6-ата (неуспешен запис на ВСИЧКИ мачове едновременно), а при освобождаването всички мачове се опитват да компенсират времето си
 * в един и същи момент — най-тежкото натоварване на бюджета на трайните записи. Измерва се колко време е нужно да се деблокират всички мачове.
 */
async function recovery(matches: number): Promise<{ drainMs: number; blockedPeak: number; maxTurnMs: number; deferrals: number; retryDeferrals: number; loopMax: number; loopP99: number; compensations: number; lateness: ReturnType<typeof percentiles>; faults: number; takeovers: number; compensatedAfter: ReturnType<typeof percentiles> }> {
  const db = createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg })
  const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
  const clock = createDominoMonotonicClock()
  const takeovers: number[] = []
  const lateness: number[] = []
  const compensatedAt: number[] = []
  const dueOf = new Map<string, number>()
  let runtime: DominoRuntime
  runtime = createDominoRuntimeWithDependencies({ clock, scheduler: createNodeDominoScheduler() }, {
    onNotification: (note) => {
      if (note.kind !== 'match-updated') return
      if (note.action === 'infrastructure-pause') compensatedAt.push(performance.now())
      if (note.action === 'turn-timeout') {
        takeovers.push(clock.now())
        const due = dueOf.get(note.matchId)
        if (due !== undefined) lateness.push(Math.max(0, clock.now() - due))
      }
      const info = runtime.getMatchInfo(note.matchId)
      if (info?.timer != null) dueOf.set(note.matchId, info.timer.dueAt)
    },
    persistence: store as unknown as DominoRuntimePersistence,
  })
  for (let index = 0; index < matches; index += 1) {
    const request = { matchId: `rc-${index}`, playerIds: [`rc${index}a`, `rc${index}b`], turnSeconds: 5, table: { tableId: `rct-${index}`, creatorProfileId: `rc${index}a`, entryFee: 0 } }
    await new Promise<void>((done) => {
      const attempt = (): void => {
        const result = runtime.startMatch(request)
        if (result.status === 'rejected' && result.reason === 'overloaded') setImmediate(attempt)
        else done()
      }
      attempt()
    })
  }
  await sleep(4500) // раздаването е свършило, ходът тече
  const holder = db.connect()
  holder.exec('BEGIN IMMEDIATE')
  await sleep(4500)
  const blockedPeak = runtime.getStats().blockedMatches
  holder.exec('ROLLBACK')
  compensatedAt.length = 0
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  histogram.enable()
  const released = performance.now()
  while (runtime.getStats().blockedMatches + runtime.getStats().unconfirmedMatches > 0 && performance.now() - released < 90_000) await sleep(5)
  const drainMs = performance.now() - released
  // Изчакваме и изпълнението на изтеклите (замразени) срокове след компенсацията.
  await sleep(1500)
  histogram.disable()
  const stats = runtime.getStats()
  const result = { drainMs, blockedPeak, maxTurnMs: stats.persistMaxTurnMs, deferrals: stats.persistSystemBudgetDeferrals, retryDeferrals: stats.persistRetryDeferrals, loopMax: histogram.max / 1e6, loopP99: histogram.percentile(99) / 1e6, compensations: stats.compensations, lateness: percentiles(lateness), faults: stats.faults + stats.persistFaults, takeovers: takeovers.length, compensatedAfter: percentiles(compensatedAt.map((at) => at - released)) }
  runtime.stop()
  const audit = store.auditStore()
  if (!(audit.status === 'ok' && audit.value.ok)) result.faults += 1
  store.close()
  db.dispose()
  return result
}

console.log(`Domino runtime persistence benchmark (local, NOT a VPS proof; one thread; WAL + synchronous=FULL; node ${process.version}; window ${SECONDS} s after ${WARMUP_MS / 1000} s warm-up)`)
console.log('Формат на закъсненията: p50 / p95 / p99 / max, ms. На Windows тикът на таймерите е ~15,6 ms: event loop delay на празен процес е ~16 ms.\n')
const sizes = process.env.DOMINO_BENCH_RECOVERY_ONLY ? [] : QUICK ? [10, 50] : [10, 50, 100, 200]
for (const n of sizes) {
  const rows: Row[] = []
  for (const withStore of [false, true]) rows.push(await scenario(`${n} мача, ${withStore ? 'със запис' : 'без запис'}`, n, withStore, SECONDS))
  for (const row of rows) {
    const delta = (key: keyof DominoRuntimeStats): number => Number(row.stats[key]) - Number(row.base[key])
    console.log(`${row.label}:`)
    console.log(`  прехода/s ${f(row.transitionsPerSecond, 1)}; ELU ${f(row.elu, 1)} %; event loop delay ${fmt(row.loop)}; закъснение на сроковете ${fmt(row.lateness)} (n=${row.lateness.n})`)
    if (row.write.n > 0) {
      console.log(`  трайни записи (n=${row.write.n}): ${fmt(row.write)}; отложени срокове ${delta('persistSystemBudgetDeferrals')}, клиентски откази по бюджета ${delta('persistClientBudgetRejections')}, най-дълъг цикъл ${f(row.stats.persistMaxTurnMs)} ms, надхвърляния на бюджета ${delta('persistTurnOverruns')}, отделни записи над бюджета ${delta('persistWritesOverBudget')}`)
      console.log(`  неуспешни опити ${delta('persistNotWritten')}, неясни COMMIT ${delta('persistUnknown')}, компенсации ${delta('compensations')}`)
    }
    console.log(`  повреди: ${row.failures}`)
  }
  console.log('')
}
for (const n of process.env.DOMINO_BENCH_RECOVERY_ONLY ? [200] : QUICK ? [20, 100] : [20, 100, 200]) {
  const r = await recovery(n)
  console.log(`възстановяване на ${n} мача след 4,5 s блокирана база (lock от втора връзка; срокът на първия ход изтича по време на блокирането):`)
  console.log(`  блокирани мачове в пика ${r.blockedPeak}; всички деблокирани ${f(r.drainMs, 0)} ms след освобождаването; компенсации ${r.compensations}; заместени с бот ${r.takeovers} (след компенсацията)`)
  console.log(`  най-дълъг цикъл на трайна работа ${f(r.maxTurnMs)} ms (мек бюджет 20 ms); отложени срокове ${r.deferrals}, отложени повторения ${r.retryDeferrals}; event loop p99 ${f(r.loopP99)} / max ${f(r.loopMax)} ms; закъснение на изтичанията след компенсацията ${fmt(r.lateness, 0)} ms; повреди ${r.faults}`)
  console.log(`  момент на компенсацията след освобождаването (p50 / p95 / p99 / max, ms): ${fmt(r.compensatedAfter, 0)} (n=${r.compensatedAfter.n})`)
}

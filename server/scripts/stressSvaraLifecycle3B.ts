/**
 * stressSvaraLifecycle3B.ts — локален stress тест на lifecycle-а на заместващите ботове (Етап 3Б, точка 6).
 * НЕ е част от автоматичната регресия (името не започва с „check“): измерва, не проверява.
 *
 * Методология
 *  – Един процес, един runtime, един lifecycle, ИСТИНСКА SQLite база (synchronous=FULL, както в production), управляем часовник
 *    (виртуално време). Всички играчи са заместени от ботове (никой човек не действа), затова мачовете вървят само от
 *    таймерите на lifecycle-а и от записите — най-тежкото за lifecycle-а натоварване.
 *  – Измерва се реалното процесорно време (process.cpuUsage) за цялото виртуално време; делът от едно ядро при темпо на
 *    реално време е cpu / виртуално време. Включва разходите на теста (часовник, сериализация), т.е. е консервативен.
 *  – Всеки callback на таймер се засича отделно: това е най-дългата синхронна операция, която би блокирала цикъла на събитията.
 *    SQLite записът се засича отделно (sqliteMs). Размерът на записа е дължината на сериализирания JSON.
 *  – Ресурси: брой активни таймери (пик), размери на вътрешните структури (lifecycle.diagnostics()), и след края на мачовете.
 *  – Сценарий А: нормално натоварване. Б: еднакъв момент на старт (едновременно изтичане на срокове).
 *    В: инжектирани SQLite проблеми (случайни неуспешни/неясни записи; пълен срив за 60 s и възстановяване).
 *
 * Пускане: npx tsx scripts/stressSvaraLifecycle3B.ts [5 10 25 50]
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError, type SvaraMatchPersistence, type SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { chooseMinimalSvaraBotDecision, type SvaraBotChoices } from '../src/games/svara/runtime/svaraBotMinimalDecision.js'
import type { SvaraBotDecision } from '../src/games/svara/engine/svaraMatch.js'
import { assertSvaraMatchInvariants } from '../src/games/svara/engine/svaraMatch.js'
import { FakeClock, mulberry32 } from './lib/svaraLifecycleHarness.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'

class TimedClock extends FakeClock {
  readonly durations: number[] = []
  /** Връща [сериализация, SQLite] (натрупани ms) към момента; задава се от workload. */
  probe: () => [number, number] = () => [0, 0]
  /** Бавните callback-и (≥ 25 ms): общо, сериализация, SQLite, останалото (JS/GC/двигател). */
  readonly slow: Array<{ total: number; serialize: number; sqlite: number }> = []
  peakJobs = 0
  override advanceTo(target: number): void {
    for (;;) {
      const job = this.jobs.filter((j) => j.active && j.at <= target).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = Math.max(this.time, job.at)
      job.active = false
      const before = this.probe()
      const started = performance.now()
      job.callback()
      const total = performance.now() - started
      this.durations.push(total)
      if (total >= 25) { const after = this.probe(); this.slow.push({ total, serialize: after[0] - before[0], sqlite: after[1] - before[1] }) }
      this.jobs = this.jobs.filter((j) => j.active)
      this.peakJobs = Math.max(this.peakJobs, this.jobs.length)
    }
    this.time = Math.max(this.time, target)
  }
}

const quantile = (values: number[], q: number): number => { if (!values.length) return 0; const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! }
const fixed = (value: number, digits = 2) => value.toFixed(digits)

/**
 * Стратегия за реалистично дълги мачове: поглежда, после най-спокойното позволено действие; в ~14% от решенията — ол-ин
 * (чиста функция на семето, ревизията, играча и брояча), за да приключват мачовете за разумно време.
 */
const toTheEnd = (choices: SvaraBotChoices): SvaraBotDecision => {
  if (choices.canLook && !choices.looked) return { kind: 'look' }
  let hash = 2166136261
  for (const ch of `${choices.seed}|${choices.revision}|${choices.playerId}`) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619) }
  if (choices.options && choices.options.canAct && choices.options.allIn !== null && ((hash >>> 0) % 100) < 14) return { kind: 'act', action: { kind: 'all-in' } }
  return chooseMinimalSvaraBotDecision(choices)
}

type Faults = { mode: 'none' | 'random' | 'outage'; ratio: number; outageFrom: number; outageTo: number }
type Result = {
  matches: number; finished: number; virtualMs: number; wallMs: number; cpuMs: number; cpuFraction: number
  commands: number; saves: number; failedSaves: number; sqliteMs: number[]; snapshotBytes: number[]; callbacks: number[]
  peakJobs: number; peakDiag: { deadlineTimers: number; retries: number; continuations: number; failureStreaks: number; botDecisions: number; blocks: number }
  durationsMin: number[]; endDiag: Record<string, number>; slow: Array<{ total: number; serialize: number; sqlite: number }>; leftoverJobs: number; heapDeltaMb: number; errors: number; invariantProblems: string[]
  attemptsPerMatchDuringOutage?: number; recoveredAfterMs?: number
}

async function workload(matchCount: number, options: { stagger: number; faults: Faults; seed: number }): Promise<Result> {
  const directory = mkdtempSync(join(tmpdir(), 'svara-stress-'))
  const dbPath = join(directory, 'isolated.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
  const store = await createSvaraMatchSnapshotStore(dbPath)
  const clock = new TimedClock()
  const faultRandom = mulberry32(options.seed * 31)
  clock.probe = () => { const m = store.getWriteMetricsForServer(); return [m.serializeMs, m.sqliteMs] }
  const sqliteMs: number[] = [], snapshotBytes: number[] = []
  let saves = 0, failedSaves = 0, commands = 0, errors = 0
  let outageAttempts = 0
  let faultsOn = false // неуспехите започват след старта на всички мачове (създаването не е част от измерваното)
  const t0 = clock.time
  const persistence: SvaraMatchPersistence = { ...store,
    save(candidate: SvaraStoredMatch, expected, writeOptions) {
      const elapsedVirtual = clock.time - t0
      const inOutage = options.faults.mode === 'outage' && elapsedVirtual >= options.faults.outageFrom && elapsedVirtual < options.faults.outageTo
      if (inOutage && faultsOn) { failedSaves++; outageAttempts++; throw new SvaraPersistenceError('write-failed', 'not-written') }
      if (faultsOn && options.faults.mode === 'random' && faultRandom() < options.faults.ratio) {
        failedSaves++
        if (faultRandom() < 0.5) throw new SvaraPersistenceError('write-failed', 'not-written')
        store.save(candidate, expected, writeOptions); saves++
        throw new SvaraPersistenceError('write-failed', 'unknown')
      }
      const started = performance.now()
      store.save(candidate, expected, writeOptions)
      sqliteMs.push(performance.now() - started)
      saves++
      if (candidate.revision % 10 === 0) snapshotBytes.push(serializeSvaraStoredMatch(candidate).length)
    },
    verifyWrite: store.verifyWrite }
  const deal = mulberry32(options.seed), order = mulberry32(options.seed + 77)
  const base = createSvaraMatchRuntime({ persistence, now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) }, botRulesForTests: {} })
  const runtime = { ...base, executeSystemCommand: (...args: Parameters<typeof base.executeSystemCommand>) => { commands++; return base.executeSystemCommand(...args) } }
  const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => {}, onError: () => { errors++ }, botDecision: toTheEnd, tickBudgetMs: 0 /* виртуално време: бюджетът се мери отделно с истински таймери (stressRealTimersSvara3G) */ })
  const heapBefore = process.memoryUsage().heapUsed
  const cpuBefore = process.cpuUsage()
  const wallStart = performance.now()
  // Старт на мачовете (с разстояние `stagger` ms между тях).
  for (let i = 0; i < matchCount; i++) {
    clock.advanceTo(t0 + i * options.stagger)
    const matchId = `s${i}`
    const players = 2 + (i % 3)
    base.registerMatch({ matchId, creator: { playerId: `a${i}` }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', turnSeconds: 15 })
    for (let p = 1; p < players; p++) base.executeParticipantCommand(matchId, { playerId: `${'bcd'[p - 1]}${i}` }, `j${p}`, { type: 'join-seat' })
    base.executeParticipantCommand(matchId, { playerId: `a${i}` }, 'start', { type: 'start-match' })
    lifecycle.refresh(matchId)
    try { lifecycle.sync(matchId) } catch { errors++ }
  }
  faultsOn = true
  // Виртуално време: до приключване на всички мачове (таван 3 часа).
  const peak = { deadlineTimers: 0, retries: 0, continuations: 0, failureStreaks: 0, botDecisions: 0, blocks: 0 }
  const problems: string[] = []
  const durationsMin: number[] = []
  const finishedIds = new Set<string>()
  let outageStart = -1, recoveredAt = -1, resumedRevisions = 0
  const revisionSum = () => base.listMatchIds().reduce((sum, id) => sum + base.getMatchRevision(id), 0)
  const finishedCount = () => base.listMatchIds().filter((id) => base.isMatchFinished(id)).length
  for (let second = 0; second < 3 * 3600 && finishedCount() < matchCount; second++) {
    clock.advanceBy(1000)
    for (const id of base.listMatchIds()) if (!finishedIds.has(id) && base.isMatchFinished(id)) { finishedIds.add(id); durationsMin.push((clock.time - t0 - Number(id.slice(1)) * options.stagger) / 60000) }
    const d = lifecycle.diagnostics()
    for (const key of Object.keys(peak) as Array<keyof typeof peak>) peak[key] = Math.max(peak[key], d[key])
    if (options.faults.mode === 'outage') {
      const elapsed = clock.time - t0
      if (elapsed >= options.faults.outageFrom && outageStart < 0) { outageStart = elapsed; resumedRevisions = revisionSum() }
      if (elapsed >= options.faults.outageTo && recoveredAt < 0 && revisionSum() > resumedRevisions) recoveredAt = elapsed
    }
  }
  const virtualMs = clock.time - t0
  const cpu = process.cpuUsage(cpuBefore)
  const wallMs = performance.now() - wallStart
  // Инварианти на всички мачове (чипове, дневник) и изчистване.
  for (const id of base.listMatchIds()) {
    try { const state = base.exportInternalStateForServer(id); assertSvaraMatchInvariants(state) } catch (error) { problems.push(`${id}: ${String((error as Error).message)}`) }
    const stored = base.exportStoredMatchForServer(id)
    if (store.load(id) && JSON.stringify(store.load(id)) !== JSON.stringify(stored) && base.isMatchFinished(id)) problems.push(`${id}: паметта и базата се разминават`)
  }
  const finished = finishedCount()
  const endDiag = lifecycle.diagnostics()
  const leftoverJobs = clock.jobs.filter((j) => j.active).length
  for (const id of base.listMatchIds()) { if (base.isMatchFinished(id)) { base.releaseMatch(id); lifecycle.refresh(id) } }
  const result: Result = { matches: matchCount, finished, virtualMs, wallMs, cpuMs: (cpu.user + cpu.system) / 1000, cpuFraction: ((cpu.user + cpu.system) / 1000) / Math.max(1, virtualMs),
    commands, saves, failedSaves, sqliteMs, snapshotBytes, callbacks: clock.durations, peakJobs: clock.peakJobs, peakDiag: peak, durationsMin, slow: clock.slow, endDiag, leftoverJobs,
    heapDeltaMb: (process.memoryUsage().heapUsed - heapBefore) / 1048576, errors, invariantProblems: problems }
  if (options.faults.mode === 'outage') {
    result.attemptsPerMatchDuringOutage = outageAttempts / matchCount
    result.recoveredAfterMs = recoveredAt < 0 ? -1 : recoveredAt - options.faults.outageTo
  }
  lifecycle.shutdown()
  store.close()
  try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ }
  return result
}

function report(label: string, r: Result): void {
  const cb = r.callbacks, sq = r.sqliteMs
  console.log(`\n${label}`)
  console.log(`  мачове: ${r.finished}/${r.matches} приключили; виртуално време ${fixed(r.virtualMs / 60000, 1)} мин; реално ${fixed(r.wallMs / 1000, 1)} s; CPU ${fixed(r.cpuMs / 1000, 2)} s → ${fixed(r.cpuFraction * 100, 2)}% от едно ядро при темпо на реално време`)
  console.log(`  продължителност на мач (виртуални мин): медиана ${fixed(quantile(r.durationsMin, 0.5), 1)}; p90 ${fixed(quantile(r.durationsMin, 0.9), 1)}; max ${fixed(r.durationsMin.reduce((m, v) => Math.max(m, v), 0), 1)}`)
  console.log(`  команди ${r.commands}; успешни записи ${r.saves}; неуспешни ${r.failedSaves}; грешки към onError ${r.errors}`)
  console.log(`  callback на таймер (най-дългата синхронна операция): брой ${cb.length}; p50 ${fixed(quantile(cb, 0.5))} ms; p95 ${fixed(quantile(cb, 0.95))} ms; p99 ${fixed(quantile(cb, 0.99))} ms; max ${fixed(cb.reduce((m, v) => Math.max(m, v), 0))} ms`)
  if (r.slow.length) {
    const avg = (pick: (s: { total: number; serialize: number; sqlite: number }) => number) => r.slow.reduce((sum, s) => sum + pick(s), 0) / r.slow.length
    console.log(`  бавни callback-и (≥ 25 ms): ${r.slow.length} от ${cb.length}; средно ${fixed(avg((s) => s.total))} ms, от тях сериализация ${fixed(avg((s) => s.serialize))}, SQLite ${fixed(avg((s) => s.sqlite))}, друго (двигател/GC/JS) ${fixed(avg((s) => s.total - s.serialize - s.sqlite))} ms`)
  } else console.log('  бавни callback-и (≥ 25 ms): няма')
  console.log(`  SQLite запис (sqliteMs): p50 ${fixed(quantile(sq, 0.5))}; p95 ${fixed(quantile(sq, 0.95))}; max ${fixed(sq.reduce((m, v) => Math.max(m, v), 0))} ms; записи/виртуална секунда ${fixed(r.saves / Math.max(1, r.virtualMs / 1000), 2)}`)
  console.log(`  размер на записа: p50 ${Math.round(quantile(r.snapshotBytes, 0.5) / 1024)} kB; max ${Math.round(r.snapshotBytes.reduce((m, v) => Math.max(m, v), 0) / 1024)} kB`)
  console.log(`  таймери: пик активни задачи ${r.peakJobs}; пик (срокове ${r.peakDiag.deadlineTimers}, retry ${r.peakDiag.retries}, continuation ${r.peakDiag.continuations}, кеш решения ${r.peakDiag.botDecisions}, блокове ${r.peakDiag.blocks})`)
  console.log(`  след края: ${JSON.stringify(r.endDiag)}; активни задачи в часовника ${r.leftoverJobs}; heap Δ ${fixed(r.heapDeltaMb, 1)} MB`)
  if (r.attemptsPerMatchDuringOutage !== undefined) console.log(`  срив 60 s: опити за запис на мач ${fixed(r.attemptsPerMatchDuringOutage, 1)}; възстановяване ${r.recoveredAfterMs! < 0 ? 'НЕ' : fixed(r.recoveredAfterMs! / 1000, 1) + ' s след края на срива'}`)
  if (r.invariantProblems.length) console.log(`  НАРУШЕНИЯ: ${r.invariantProblems.slice(0, 3).join(' | ')}`)
}

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0)
const list = sizes.length ? sizes : [5, 10, 25, 50]
let bad = 0
console.log('=== А. Нормално натоварване (само ботове; мачове с разстояние 250 ms) ===')
for (const n of list) { const r = await workload(n, { stagger: 250, faults: { mode: 'none', ratio: 0, outageFrom: 0, outageTo: 0 }, seed: 100 + n }); report(`${n} маси`, r); bad += r.invariantProblems.length + (r.finished === n ? 0 : 1) }
console.log('\n=== Б. Едновременно изтичане на срокове (всички мачове стартират в един и същ момент) ===')
for (const n of list) { const r = await workload(n, { stagger: 0, faults: { mode: 'none', ratio: 0, outageFrom: 0, outageTo: 0 }, seed: 200 + n }); report(`${n} маси, едновременен старт`, r); bad += r.invariantProblems.length + (r.finished === n ? 0 : 1) }
console.log('\n=== В. Инжектирани SQLite проблеми ===')
for (const n of [10, 25]) {
  const a = await workload(n, { stagger: 250, faults: { mode: 'random', ratio: 0.2, outageFrom: 0, outageTo: 0 }, seed: 300 + n }); report(`${n} маси, 20% случайни неуспешни/неясни записа`, a); bad += a.invariantProblems.length + (a.finished === n ? 0 : 1)
  const b = await workload(n, { stagger: 250, faults: { mode: 'outage', ratio: 0, outageFrom: 120_000, outageTo: 180_000 }, seed: 400 + n }); report(`${n} маси, пълен срив на записа 60 s (след 2 мин)`, b); bad += b.invariantProblems.length + (b.finished === n ? 0 : 1)
}
console.log(bad === 0 ? '\nвсички мачове приключиха, инвариантите са цели' : `\nПРОБЛЕМИ: ${bad}`)
process.exit(bad === 0 ? 0 : 1)

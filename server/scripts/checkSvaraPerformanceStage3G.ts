/**
 * checkSvaraPerformanceStage3G.ts — Етап 3Г: целеви проверки на оптимизациите (раздел 21 на docs/svara-bot-takeover-architecture.md).
 *
 *  1. Кеширащата сериализация е БАЙТ-ИДЕНТИЧНА със строгия JSON.stringify на целия запис (старото поведение) за реални записи на
 *     мачове по старите и новите правила, за записи, възстановени от JSON, и при всички видове недопустими стойности.
 *  2. Бюджетът на тик на lifecycle-а не променя резултата, реда в мача и не губи срокове; ограничава работата за един тик.
 *  3. Освобождаване: приключилите и освободените мачове не оставят таймери, кешове или задържана памет.
 *
 * Пускане: npx tsx scripts/checkSvaraPerformanceStage3G.ts (при нужда сам се рестартира с --expose-gc)
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle, type SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime, type SvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError, type SvaraMatchPersistence, type SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { FakeClock, mulberry32 } from './lib/svaraLifecycleHarness.js'

// За проверката на паметта е нужен явен GC: рестартираме се с --expose-gc (веднъж).
const gc = (globalThis as { gc?: () => void }).gc
if (!gc && process.env.SVARA_3G_CHILD !== '1') {
  const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [tsx, fileURLToPath(import.meta.url)], { stdio: 'inherit', env: { ...process.env, SVARA_3G_CHILD: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --expose-gc`.trim() } })
  process.exit(result.status ?? 1)
}
process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

/** ЕТАЛОНЪТ: сериализацията от Етап 3А/3Б дословно (строг replacer върху целия запис + лека проверка). */
function referenceSerialize(snapshot: SvaraStoredMatch): string {
  try {
    const json = JSON.stringify(snapshot, function (key, value: unknown) {
      const original: unknown = (this as Record<string, unknown>)[key]
      if (original !== value) throw new Error()
      if (original === undefined || typeof original === 'function' || typeof original === 'symbol' || typeof original === 'bigint') throw new Error()
      if (typeof original === 'number' && !Number.isSafeInteger(original)) throw new Error()
      if (original && typeof original === 'object' && !Array.isArray(original) &&
        Object.getPrototypeOf(original) !== Object.prototype && Object.getPrototypeOf(original) !== null) throw new Error()
      return value
    })
    validateSvaraStoredMatch(snapshot, false)
    return json
  } catch { throw new SvaraPersistenceError('invalid-snapshot') }
}
const outcome = (run: () => string): string => { try { return run() } catch (error) { return `ГРЕШКА:${(error as { code?: string }).code ?? 'x'}` } }

/** Мач само с ботове; ВСЕКИ кандидат за запис (реалните, замразени от двигателя обекти) се подава на `observe`. */
function runBotMatch(seed: number, players: number, botRules: boolean, observe: (candidate: SvaraStoredMatch) => void, maxRevision = 250): SvaraMatchRuntime {
  const clock = new FakeClock()
  const deal = mulberry32(seed), order = mulberry32(seed + 77)
  const persistence = { save: (candidate: SvaraStoredMatch) => { observe(candidate) }, load: () => null, loadActiveMatches: () => [], findActiveMatchId: () => null } as unknown as SvaraMatchPersistence
  const runtime = createSvaraMatchRuntime({ persistence, now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) },
    ...(botRules ? { botRulesForTests: { strategy: (['cautious', 'normal', 'aggressive'] as const)[seed % 3]! } } : {}) })
  const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => {}, onError: () => {} })
  const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
  runtime.registerMatch({ matchId: 'm', creator: { playerId: 'p1' }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', anteIncreaseIntervalMs: 10 * 60_000, turnSeconds: 15 })
  for (const id of ids.slice(1)) runtime.executeParticipantCommand('m', { playerId: id }, `j-${id}`, { type: 'join-seat' })
  runtime.executeParticipantCommand('m', { playerId: 'p1' }, 'start', { type: 'start-match' })
  lifecycle.refresh('m'); lifecycle.sync('m')
  for (let i = 0; i < 100_000 && !runtime.isMatchFinished('m') && runtime.getMatchRevision('m') < maxRevision; i++) clock.advanceBy(500)
  lifecycle.shutdown()
  return runtime
}

await scenario('1. Кеширащата сериализация е байт-идентична с еталона (строг JSON.stringify на целия запис)', () => {
  let compared = 0, different = 0, restoredCompared = 0
  const samples: SvaraStoredMatch[] = []
  for (const [seed, players, botRules] of [[1, 2, false], [2, 3, false], [3, 4, false], [4, 2, true], [5, 3, true], [6, 4, true], [7, 3, true], [8, 4, true], [9, 2, true]] as const) {
    runBotMatch(seed, players, botRules, (candidate) => {
      const fast = outcome(() => serializeSvaraStoredMatch(candidate)), reference = outcome(() => referenceSerialize(candidate))
      compared++
      if (fast !== reference) different++
      if (candidate.revision % 25 === 0) samples.push(candidate)
    })
  }
  check(`${compared} реални записа (замразените обекти на двигателя; стари и нови правила): байт по байт еднакви`, compared > 800 && different === 0, { compared, different })
  let identical = 0
  for (const sample of samples) {
    const parsed = JSON.parse(referenceSerialize(sample)) as SvaraStoredMatch // възстановен от JSON: нито един обект не е замразен
    restoredCompared++
    if (serializeSvaraStoredMatch(parsed) === referenceSerialize(parsed) && referenceSerialize(parsed) === referenceSerialize(sample)) identical++
  }
  check(`${restoredCompared} записа, възстановени от JSON (без замразени обекти, без кеш): еднакви с еталона и с оригинала`, restoredCompared > 20 && identical === restoredCompared)
  // Повторно сериализиране на същия (вече кеширан) запис — същото; и два последователни записа на един мач — всеки равен на еталона.
  const again = samples.slice(-5).every((s) => serializeSvaraStoredMatch(s) === referenceSerialize(s) && serializeSvaraStoredMatch(s) === serializeSvaraStoredMatch(s))
  check('повторно сериализиране на кеширани записи дава същия резултат', again)
})

await scenario('2. Недопустимите стойности се отхвърлят точно като преди — във всяка част на записа, вкл. в архивите', () => {
  let base: SvaraStoredMatch | null = null
  runBotMatch(12, 3, true, (candidate) => { if (candidate.deadlines.length > 0 && candidate.state.history.length > 0 && candidate.state.ledger.length > 1) base = candidate }, 120)
  if (!base) throw new Error('няма подходящ запис')
  const clone = (): SvaraStoredMatch => structuredClone(base!)
  const cases: Array<[string, (s: any) => void]> = [
    ['NaN в дневника', (s) => { s.state.ledger[0].amount = Number.NaN }],
    ['Infinity в историята', (s) => { s.state.history[0].roundId = Number.POSITIVE_INFINITY }],
    ['undefined в обработена команда', (s) => { const k = Object.keys(s.state.processedCommands)[0]!; s.state.processedCommands[k].outcome = undefined }],
    ['функция в дневника', (s) => { s.state.ledger[1].fn = () => 1 }],
    ['Date в историята', (s) => { s.state.history[0].when = new Date(0) }],
    ['клас в обработена команда', (s) => { class X { a = 1 }; const k = Object.keys(s.state.processedCommands)[1]!; s.state.processedCommands[k].extra = new X() }],
    ['bigint в състоянието', (s) => { s.state.extraKey = 10n }],
    ['symbol в записа', (s) => { s.extra = Symbol('x') }],
    ['undefined в записа на най-високо ниво', (s) => { s.access = undefined }],
    ['не-безопасно цяло в срок', (s) => { s.deadlines[0].deadlineAt = 2 ** 60 }],
    ['масив с дупка в дневника', (s) => { delete s.state.ledger[0] }],
    ['toJSON в елемент на историята', (s) => { s.state.history[0].toJSON = () => ({}) }],
  ]
  let parity = 0
  const failures: string[] = []
  for (const [label, mutate] of cases) {
    const s = clone(); mutate(s)
    const a = outcome(() => serializeSvaraStoredMatch(s)), b = outcome(() => referenceSerialize(s))
    if (a === b && a.startsWith('ГРЕШКА')) parity++; else failures.push(`${label}: ново=${a.slice(0, 30)} еталон=${b.slice(0, 30)}`)
  }
  check(`${cases.length} вида недопустими стойности: еднакъв отказ (invalid-snapshot) като при еталона`, parity === cases.length, failures)
  const good = clone()
  check('допустим запис: еднакъв резултат', serializeSvaraStoredMatch(good) === referenceSerialize(good))
})

await scenario('3. Кешът е безопасен: променлив (не напълно замразен) елемент никога не се кешира; промяна се отразява веднага', () => {
  let base: SvaraStoredMatch | null = null
  runBotMatch(12, 3, true, (candidate) => { if (candidate.deadlines.length > 0 && candidate.state.history.length > 0 && candidate.state.ledger.length > 1) base = candidate }, 120)
  if (!base) throw new Error('няма подходящ запис')
  const s = structuredClone(base!) as any
  s.state.ledger[0].note = 'a'
  const before = serializeSvaraStoredMatch(s)
  s.state.ledger[0].note = 'b'
  const after = serializeSvaraStoredMatch(s)
  check('промяна в не-замразен елемент на дневника се вижда при следващия запис (и е равна на еталона)', before !== after && after === referenceSerialize(s))
  // частично замразен: горното ниво е замразено, вложеното — не
  const partial = structuredClone(base!) as any
  partial.state.history[0] = Object.freeze({ ...partial.state.history[0], nested: { v: 1 } })
  const p1 = serializeSvaraStoredMatch(partial)
  partial.state.history[0].nested.v = 2
  const p2 = serializeSvaraStoredMatch(partial)
  check('частично замразен елемент (вложен обект още променлив) не се кешира: промяната във вложеното се вижда', p1 !== p2 && p2 === referenceSerialize(partial))
  // напълно замразен елемент: кешира се и остава същият
  const frozen = structuredClone(base!) as any
  const deep = (v: any): any => { if (v && typeof v === 'object') { Object.values(v).forEach(deep); Object.freeze(v) } return v }
  frozen.state.ledger = frozen.state.ledger.map((entry: unknown) => deep(entry))
  check('напълно замразен архив: същият резултат като еталона (при повторение — от кеша)', serializeSvaraStoredMatch(frozen) === referenceSerialize(frozen) && serializeSvaraStoredMatch(frozen) === referenceSerialize(frozen))
})

await scenario('4. Скорост: сериализацията на голям запис е кратно по-бърза от еталона (същите байтове)', () => {
  let big: SvaraStoredMatch | null = null
  runBotMatch(24, 4, true, (candidate) => { if (!big || candidate.revision > big.revision) big = candidate }, 600) // предпазлива, четирима: дълъг мач
  if (!big || JSON.stringify(big).length < 150_000) { check('достигнат е голям запис (≥ 150 kB)', false, big ? JSON.stringify(big).length : 0); return }
  const bytes = referenceSerialize(big).length
  const time = (fn: () => void) => { for (let i = 0; i < 3; i++) fn(); const t: number[] = []; for (let i = 0; i < 30; i++) { const s = performance.now(); fn(); t.push(performance.now() - s) } t.sort((a, b) => a - b); return t[0]! } // най-доброто от 30 (устойчиво на шум от другите процеси)
  const reference = time(() => { referenceSerialize(big!) })
  const fast = time(() => { serializeSvaraStoredMatch(big!) })
  console.log(`  (запис ${(bytes / 1024).toFixed(0)} kB: еталон ${reference.toFixed(2)} ms, ново ${fast.toFixed(2)} ms, ускорение ${(reference / fast).toFixed(1)}×)`)
  check('новата сериализация е поне 2× по-бърза (най-доброто от 30) върху замразения запис', reference / fast >= 2, { reference, fast })
})

/** Часовник с ясни фази на цикъла на събитията: таймерите се изпълняват заедно (като в Node), отложеното — в следващия кадър. */
class PhaseClock implements SvaraClock {
  time = 1_800_000_000_000
  timers: Array<{ at: number; callback: () => void; active: boolean }> = []
  immediates: Array<{ callback: () => void; active: boolean }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, callback, active: true }; this.timers.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => { const job = { callback, active: true }; this.immediates.push(job); return () => { job.active = false } }
  /** Една „фаза таймери“: всички изтекли таймери един след друг. */
  runTimers(): number { const due = this.timers.filter((j) => j.active && j.at <= this.time); this.timers = this.timers.filter((j) => !due.includes(j)); let n = 0; for (const j of due) if (j.active) { j.active = false; j.callback(); n++ } return n }
  /** Една „фаза check“: отложеното от предишния кадър. */
  runImmediates(): number { const queue = this.immediates; this.immediates = []; let n = 0; for (const j of queue) if (j.active) { j.active = false; j.callback(); n++ } return n }
}
function spin(ms: number): void { const end = performance.now() + ms; while (performance.now() < end) { /* натоварване */ } }

await scenario('5. Бюджет на тик: съвпадащи срокове на много мачове се разпределят по фази на цикъла; нищо не се губи, редът в мача е същият', () => {
  const run = (tickBudgetMs: number | undefined, matches: number) => {
    const clock = new PhaseClock()
    const executed: Array<{ matchId: string; type: string; phase: number }> = []
    let phase = 0
    const deadlines = new Map<string, Array<{ kind: string; key: string; generation: number; phase: 'in-progress'; baseRevision: number; deadlineAt: number; playerId: string; roundId: string; actionVersion: number }>>()
    const stub = {
      hasMatch: () => true, isMatchFinished: () => false, getMatchRevision: () => 1, getPublicTable: () => ({ players: [] }),
      getDeadlinesForServer: (id: string) => structuredClone(deadlines.get(id) ?? []),
      getDeadlineGeneration: (id: string, kind: string) => deadlines.get(id)?.find((d) => d.kind === kind)?.generation ?? null,
      getRulesFacts: () => ({ botRules: false, paused: false }), getAutomaticCommand: () => null,
      getLifecycleView: () => ({ pause: null, botTurn: null, botJoinPlayerIds: [], roundId: 'r1', revision: 1 }),
      executeSystemCommand: (id: string, _cid: string, command: { type: string }) => {
        spin(8) // „запис“ от 8 ms
        executed.push({ matchId: id, type: command.type, phase })
        deadlines.set(id, (deadlines.get(id) ?? []).filter((d) => !(d.kind === 'dealing' && command.type === 'finish-dealing') && !(d.kind === 'turn' && command.type === 'turn-timeout')))
        return { status: 'applied', type: command.type, completedRounds: [], phase: 'in-progress' }
      },
    } as unknown as SvaraMatchRuntime
    const lifecycle = createSvaraLifecycle(stub, { clock, onChange: () => {}, onError: () => {}, ...(tickBudgetMs !== undefined ? { tickBudgetMs } : {}) })
    const start = clock.time
    for (let i = 0; i < matches; i++) {
      const id = `m${i}`
      deadlines.set(id, [{ kind: 'dealing', key: '["dealing","r1"]', generation: 1, phase: 'in-progress', baseRevision: 0, deadlineAt: start + 1000, playerId: 'p1', roundId: 'r1', actionVersion: 0 },
        { kind: 'turn', key: '["turn","r1","p1",0]', generation: 2, phase: 'in-progress', baseRevision: 0, deadlineAt: start + 1001, playerId: 'p1', roundId: 'r1', actionVersion: 0 }])
      lifecycle.refresh(id)
    }
    const perPhase: number[] = []
    for (const at of [start + 1000, start + 1001]) {
      clock.time = at
      for (let frame = 0; frame < 60; frame++) {
        const before = executed.length
        phase++; clock.runTimers(); perPhase.push(executed.length - before) // един „тик“: всички изтекли таймери един след друг
        if (!clock.timers.some((j) => j.active && j.at <= clock.time + 60)) break
        clock.time += 60; spin(60) // реално време за прозореца (50 ms) и виртуално време за отложените таймери
      }
    }
    const diag = lifecycle.diagnostics()
    lifecycle.shutdown()
    return { executed, perPhase: perPhase.filter((n) => n > 0), diag }
  }
  const unlimited = run(0, 12)
  const budgeted = run(20, 12)
  const byMatch = (r: ReturnType<typeof run>, id: string) => r.executed.filter((e) => e.matchId === id).map((e) => e.type)
  check('без бюджет: 12 мача с едновременен срок — ВСИЧКИ 12 команди в една фаза на цикъла (блок около 100 ms)', unlimited.executed.length === 24 && unlimited.perPhase[0] === 12, unlimited.perPhase.slice(0, 5))
  check('с бюджет 20 ms на прозорец от 50 ms: същите 24 команди, но най-много 3–4 на тик (при 8 ms на запис) — цикълът обслужва вход/изход между тиковете', budgeted.executed.length === 24 && Math.max(...budgeted.perPhase) <= 4 && budgeted.perPhase.length >= 6, budgeted.perPhase)
  check('редът на командите във всеки мач е същият (dealing → turn), нищо не се губи и не се дублира', Array.from({ length: 12 }, (_, i) => `m${i}`).every((id) => JSON.stringify(byMatch(budgeted, id)) === JSON.stringify(['finish-dealing', 'turn-timeout']) && JSON.stringify(byMatch(budgeted, id)) === JSON.stringify(byMatch(unlimited, id))))
  check('отложените срокове са отчетени, а ресурсите — освободени (без таймери и retry след края)', budgeted.diag.deferredFires > 0 && unlimited.diag.deferredFires === 0 && budgeted.diag.retries === 0 && budgeted.diag.blocks === 0)
})

await scenario('6. Освобождаване: приключилите мачове не оставят таймери, кеш или задържана памет (heap след GC)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'svara-3g-'))
  const dbPath = join(directory, 'isolated.sqlite')
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
    const store = await createSvaraMatchSnapshotStore(dbPath)
    const clock = new FakeClock()
    const deal = mulberry32(31), order = mulberry32(32)
    const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) }, botRulesForTests: { strategy: 'aggressive' } })
    const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => {}, onError: () => {} })
    const heap = () => { gc!(); gc!(); return process.memoryUsage().heapUsed }
    let round = 0
    const warm = (n: number) => { // един кръг мачове (с нови идентификатори), довеждани до край и освобождавани
      round++
      for (let i = 0; i < n; i++) {
        const id = `w${round}-${i}`
        runtime.registerMatch({ matchId: id, creator: { playerId: `a${i}` }, capacity: 3, entryFee: 5000, startMode: 'manual', anteIncreaseIntervalMs: 10 * 60_000 })
        for (const p of ['b', 'c']) runtime.executeParticipantCommand(id, { playerId: `${p}${i}` }, 'j', { type: 'join-seat' })
        runtime.executeParticipantCommand(id, { playerId: `a${i}` }, 'start', { type: 'start-match' })
        lifecycle.refresh(id); lifecycle.sync(id)
      }
      for (let i = 0; i < 100_000 && runtime.listMatchIds().some((m) => !runtime.isMatchFinished(m)); i++) clock.advanceBy(500)
      for (const m of runtime.listMatchIds()) { runtime.releaseMatch(m); lifecycle.refresh(m) }
      ;(clock as FakeClock).everScheduled.length = 0 // записът на всички насрочени задачи е само за тестовете (иначе държи затварянията)
    }
    warm(5)
    const before = heap()
    warm(40)
    const after = heap()
    warm(40)
    const after2 = heap()
    const d = lifecycle.diagnostics()
    check(`след 40 приключили и освободени мача: runtime-ът не държи мачове, lifecycle-ът — таймери, retry, кеш или блокове`, runtime.listMatchIds().length === 0 && d.matches + d.deadlineTimers + d.continuations + d.retries + d.failureStreaks + d.botDecisions + d.blocks === 0 && (clock as FakeClock).jobs.filter((j) => j.active).length === 0, d)
    console.log(`  (heap след GC: преди ${(before / 1048576).toFixed(1)} MB, след ${(after / 1048576).toFixed(1)} MB, разлика ${((after - before) / 1048576).toFixed(1)} MB)`)
    console.log(`  (втори кръг от 40 мача: heap ${(after2 / 1048576).toFixed(1)} MB, растеж спрямо първия кръг ${((after2 - after) / 1048576).toFixed(1)} MB)`)
    check('паметта не расте с броя мачове: втори кръг от 40 приключили и освободени мача добавя под 2 MB (няма натрупване; кешът на сериализацията е слаб)', after2 - after < 2 * 1048576, { before, after, after2 })
    lifecycle.shutdown()
    store.close()
  } finally { try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ } }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

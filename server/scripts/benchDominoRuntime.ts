/**
 * benchDominoRuntime — измерване на runtime на Домино с РЕАЛНИ таймери на Node.js (методика след одита на Етап 3Ж).
 *
 * НЕ е проверка и НЕ е доказателство за production капацитета: числата са от локалната машина. Прагът от 30 ms за event loop
 * (раздел 25 на docs/domino-architecture.md) се проверява само на VPS.
 *
 * МЕТОДИКА (раздел 26.8 на документацията):
 *   • Всеки сценарий е в ОТДЕЛЕН процес (чист heap и JIT), с 3 s загряване, после прозорец на измерването (по подразбиране 8 s);
 *     всеки сценарий се пуска по DOMINO_BENCH_RUNS пъти (по подразбиране 3) — отчитат се всички пускания и медианата.
 *   • Синхронното време на основната нишка се отчита ПО КАТЕГОРИИ (вложените се изваждат от родителя): runtime (команди, срокове,
 *     опашка, подновяване на бюджета), изгледи (getDelivery), сериализация (JSON на получател) и генератор на натоварването (решенията на
 *     „играчите“, копия на състоянието за тях, проследяването). Генераторът НЕ се смесва с runtime.
 *   • Натоварването на нишката е ELU (event loop utilization). process.cpuUsage() е за всички нишки на процеса спрямо едно ядро и се дава
 *     само за справка.
 *   • monitorEventLoopDelay (resolution 1 ms) мери целия интервал до следващата проверка; на Windows таймерите следват системния тик
 *     (~15,6 ms), затова p50 на празен процес е ~16 ms — реалното закъснение е стойността минус тика.
 *   • GC: реалните GC събития (PerformanceObserver 'gc') и тяхното припокриване с всяка задача над 10 ms. Пиковете НЕ се приписват на GC
 *     без такова припокриване.
 *   • Закъснението на сроковете е `updatedAt` на системния преход минус срока на дължимото действие (доверено време на runtime).
 *   • Участниците са уникални за всеки мач (реалните профили не се повтарят между мачовете — бюджетът на подател е по профил).
 *   • Паметта след освобождаване: heap след двоен GC (node --expose-gc) спрямо началото на процеса.
 *
 * Сценарии: idle (празен процес), runtime-N (само runtime), views-N (+ индивидуалните изгледи на участниците), observers-N (+ 5 наблюдатели
 * на мач и JSON сериализация) за N = 100 и 500, и peak-500 (500 мача, стартирани в една милисекунда, никой не играе — концентриран пик на
 * системните срокове). Отделно (детерминирано, без таймери): разходът по слоеве и R5.
 *
 * Пускане: npm run bench:domino-runtime (от папка server). По избор: DOMINO_BENCH_SECONDS=8, DOMINO_BENCH_RUNS=3.
 */
import { spawnSync } from 'node:child_process'
import { PerformanceObserver, monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  applyDominoClientCommand,
  assertDominoMatchState,
  chooseDominoFallbackBotDecision,
  createDominoMatchView,
  projectDominoMatchEvents,
  type DominoMatchState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMonotonicClock, createNodeDominoScheduler, type DominoRuntimeScheduler } from '../src/games/domino/runtime/dominoRuntimeTime.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'

const SECONDS = Number(process.env.DOMINO_BENCH_SECONDS ?? 8)
const RUNS = Number(process.env.DOMINO_BENCH_RUNS ?? 3)
const WARMUP_MS = 3000
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function percentiles(values: number[]): { p50: number; p95: number; p99: number; max: number; n: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, n: 0 }
  const sorted = Float64Array.from(values).sort()
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[sorted.length - 1]!, n: sorted.length }
}
const ms = (value: number, digits = 2): string => value.toFixed(digits)
const fmt = (p: { p50: number; p95: number; p99: number; max: number }, digits = 2): string => `${ms(p.p50, digits)} / ${ms(p.p95, digits)} / ${ms(p.p99, digits)} / ${ms(p.max, digits)}`
const mb = (bytes: number): number => Number((bytes / 1048576).toFixed(1))
const countTimeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

// ── Един сценарий (в собствен процес) ───────────────────────────────────────

type Config = 'idle' | 'runtime' | 'views' | 'observers' | 'peak'
type Cat = 'runtime' | 'views' | 'serialize' | 'generator'

async function runScenario(config: Config, matches: number, seconds: number): Promise<Record<string, unknown>> {
  const gc = (globalThis as { gc?: () => void }).gc
  gc?.()
  gc?.()
  const heapAtStart = process.memoryUsage().heapUsed
  const baselineTimeouts = countTimeouts()
  // Отчитане на синхронното време по категории.
  const spent: Record<Cat, number> = { runtime: 0, views: 0, serialize: 0, generator: 0 }
  const stack: Array<{ start: number; child: number }> = []
  const cats: Cat[] = []
  const measure = <T>(cat: Cat, fn: () => T): T => {
    const frame = { start: performance.now(), child: 0 }
    stack.push(frame)
    cats.push(cat)
    try {
      return fn()
    } finally {
      stack.pop()
      cats.pop()
      const total = performance.now() - frame.start
      spent[cat] += total - frame.child
      if (stack.length > 0) stack[stack.length - 1]!.child += total
    }
  }
  const tasks: Array<{ start: number; duration: number; kind: string }> = []
  const topLevel = (kind: string, fn: () => void): void => {
    const start = performance.now()
    fn()
    const duration = performance.now() - start
    if (duration > 2) tasks.push({ start, duration, kind })
  }
  const gcs: Array<{ start: number; duration: number }> = []
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcs.push({ start: entry.startTime, duration: entry.duration })
  })
  observer.observe({ entryTypes: ['gc'] })
  const base = createNodeDominoScheduler()
  const scheduler: DominoRuntimeScheduler = {
    setTimer: (callback, delay) => base.setTimer(() => topLevel('runtime-timer', () => measure('runtime', callback)), delay),
    clearTimer: base.clearTimer,
    setImmediate: (callback) => base.setImmediate(() => measure('runtime', callback)),
    clearImmediate: base.clearImmediate,
  }
  let running = true
  const generatorTimers = new Set<ReturnType<typeof setTimeout>>()
  const later = (delay: number, action: () => void): void => {
    if (!running) return
    const handle = setTimeout(() => {
      generatorTimers.delete(handle)
      if (running) topLevel('generator', () => measure('generator', action))
    }, delay)
    generatorTimers.add(handle)
  }
  let rng = 12345
  const rand = (): number => {
    rng = (rng * 1103515245 + 12345) % 2147483648
    return rng / 2147483648
  }
  const players = (index: number): string[] => Array.from({ length: index % 2 === 0 ? 2 : 4 }, (_, seat) => `x${index}-p${seat}`)
  let rt: DominoRuntime
  let commands = 0
  let systemActions = 0
  let measuring = false
  const lateness: number[] = []
  const lastDue = new Map<string, number>()
  let maxActiveTimers = 0
  let maxCached = 0
  let maxMatches = 0
  const submit = (id: string, actor: string, command: unknown): void => {
    commands += 1
    measure('runtime', () => rt.submitClientCommand(id, actor, command))
  }
  const publish = (id: string): void => {
    if (config === 'runtime' || config === 'peak') return
    const state = rt.getMatchStateCopy(id)
    if (state === null) return
    const audiences = new Set<unknown>()
    measure('views', () => {
      for (const player of state.playerOrder) audiences.add(rt.getDelivery(id, player))
    })
    if (config === 'observers') {
      measure('views', () => {
        for (let index = 0; index < 5; index += 1) audiences.add(rt.getDelivery(id, `w-${id}-${index}`))
      })
      measure('serialize', () => {
        for (const delivery of audiences) if (delivery !== null) JSON.stringify(delivery)
      })
    }
  }
  const plan = (id: string): void => {
    if (config === 'peak') return
    const state = rt.getMatchStateCopy(id)
    if (state === null || state.phase !== 'round-active' || state.timing?.kind !== 'turn') return
    const player = state.round.currentPlayerId!
    if (state.control[player] !== 'human' || rand() < 0.25) return // ~25 % пропуснати срокове → timeout → бот
    const turnSeq = state.round.turnSeq
    later(300 + rand() * 3700, () => {
      const now = rt.getMatchStateCopy(id)
      if (now === null || now.phase !== 'round-active' || now.round.turnSeq !== turnSeq || now.round.currentPlayerId !== player || now.control[player] !== 'human') return
      let view: DominoRoundView
      if (config === 'runtime') view = createDominoMatchView(now, player).round as unknown as DominoRoundView // изгледът на „играча“ е в генератора
      else view = measure('views', () => rt.getDelivery(id, player)!.view.round as unknown as DominoRoundView)
      if (view.own === null || (view.own.actions.moves.length === 0 && view.own.actions.draw === null)) return
      const command = commandOfDecision(view, chooseDominoFallbackBotDecision(view), id)
      submit(id, player, command)
      if (rand() < 0.05) submit(id, player, command) // двоен клик / повторно изпращане
    })
  }
  const onNotification = (note: DominoRuntimeNotification): void => {
    measure('generator', () => {
      if (note.kind === 'match-updated' && note.trigger === 'system') {
        if (measuring) {
          systemActions += 1
          const dueAt = lastDue.get(note.matchId)
          const state = rt.getMatchStateCopy(note.matchId)
          if (dueAt !== undefined && state !== null) lateness.push(state.updatedAt - dueAt)
        }
      }
      const timer = rt.getMatchInfo(note.matchId)?.timer
      if (timer) lastDue.set(note.matchId, timer.dueAt)
      if (note.kind === 'match-started' || note.kind === 'match-updated') {
        later(0, () => publish(note.matchId))
        plan(note.matchId)
      }
      if (note.kind === 'match-finished') {
        // Интеграцията: потвърждение на предадения резултат, после изрично освобождаване.
        confirm(note)
        later(50, () => rt.releaseMatch(note.matchId))
      }
    })
  }
  const confirm = (note: Extract<DominoRuntimeNotification, { kind: 'match-finished' }>): void => {
    rt.acknowledgeMatchResult(note.matchId, note.instance, note.revision)
  }
  rt = createDominoRuntimeWithDependencies({ clock: createDominoMonotonicClock(), scheduler }, { onNotification })
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  await sleep(200)
  if (config !== 'idle') {
    for (let index = 0; index < matches; index += 1) {
      const start = (): void => {
        measure('runtime', () => rt.startMatch({ matchId: `x${index}`, playerIds: players(index), turnSeconds: 5, targetScore: 1000 }))
      }
      if (config === 'peak') continue
      later(rand() * 1000, start)
    }
    // Напускания: ~15 % от мачовете губят по един играч; връщания на заместени.
    for (let index = 0; index < matches && config !== 'peak'; index += 1) {
      if (rand() < 0.15) later(2000 + rand() * (WARMUP_MS + seconds * 1000 - 2000), () => {
        const state = rt.getMatchStateCopy(`x${index}`)
        if (state === null) return
        const active = state.playerOrder.filter((id) => state.statuses[id] === 'active')
        if (active.length > 1) submit(`x${index}`, active[0]!, { type: 'leave', matchId: `x${index}`, playerId: active[0]! })
      })
    }
    // Невалидни команди: участник с грешна команда и външен профил (не-участник).
    const junk = (): void => {
      const perTick = config === 'peak' ? 200 : Math.max(1, Math.round(matches / 50))
      for (let index = 0; index < perTick; index += 1) {
        const match = Math.floor(rand() * Math.max(matches, 1))
        const id = `x${match}`
        if (rand() < 0.5) submit(id, players(match)[0]!, { type: 'place', matchId: id, playerId: players(match)[0]!, roundNo: 1, turnSeq: 99, step: 0, tile: 3 })
        else submit(id, 'eve', { junk: true })
      }
      later(100, junk)
    }
    later(100, junk)
  }
  if (config === 'peak') {
    // Загряване на JIT с кратък отделен товар (не се отчита), после пикът.
    for (let index = 0; index < 50; index += 1) rt.startMatch({ matchId: `warm${index}`, playerIds: [`warm${index}-a`, `warm${index}-b`], turnSeconds: 5 })
    await sleep(WARMUP_MS)
    for (let index = 0; index < 50; index += 1) {
      const state = rt.getMatchStateCopy(`warm${index}`)
      if (state !== null && state.phase !== 'finished') rt.submitClientCommand(`warm${index}`, `warm${index}-a`, { type: 'leave', matchId: `warm${index}`, playerId: `warm${index}-a` })
    }
    await sleep(100)
  } else await sleep(WARMUP_MS)
  for (const key of Object.keys(spent) as Cat[]) spent[key] = 0
  commands = 0
  systemActions = 0
  lateness.length = 0
  const before = rt.getStats()
  measuring = true
  histogram.enable()
  const elu0 = performance.eventLoopUtilization()
  const cpu0 = process.cpuUsage()
  const t0 = performance.now()
  if (config === 'peak') {
    for (let index = 0; index < matches; index += 1) measure('runtime', () => rt.startMatch({ matchId: `x${index}`, playerIds: players(index), turnSeconds: 5, targetScore: 1000 }))
  }
  const sample = (): void => {
    const stats = rt.getStats()
    maxActiveTimers = Math.max(maxActiveTimers, stats.activeGameTimers)
    maxCached = Math.max(maxCached, stats.cachedDeliveries)
    maxMatches = Math.max(maxMatches, stats.matches)
    later(250, sample)
  }
  sample()
  await sleep(seconds * 1000)
  const wall = performance.now() - t0
  const elu = performance.eventLoopUtilization(elu0)
  const cpu = process.cpuUsage(cpu0)
  histogram.disable()
  measuring = false
  running = false
  for (const handle of generatorTimers) clearTimeout(handle)
  const stats = rt.getStats()
  rt.stop()
  for (let index = 0; index < matches; index += 1) rt.releaseMatch(`x${index}`)
  for (let index = 0; index < 50; index += 1) rt.releaseMatch(`warm${index}`)
  observer.disconnect()
  await sleep(50)
  gc?.()
  gc?.()
  const after = rt.getStats()
  const windowGc = gcs.filter((entry) => entry.start >= t0 && entry.start <= t0 + wall)
  const overlap = (task: { start: number; duration: number }): number => windowGc.reduce((sum, entry) => sum + Math.max(0, Math.min(task.start + task.duration, entry.start + entry.duration) - Math.max(task.start, entry.start)), 0)
  const long = tasks.filter((task) => task.start >= t0 && task.duration > 10)
  const perSecond = (value: number): number => Number((value / (wall / 1000)).toFixed(1))
  const late = percentiles(lateness)
  return {
    config,
    matches,
    seconds: Number((wall / 1000).toFixed(1)),
    cmdPerSec: Math.round((commands + systemActions) / (wall / 1000)),
    loop: fmt({ p50: histogram.percentile(50) / 1e6, p95: histogram.percentile(95) / 1e6, p99: histogram.percentile(99) / 1e6, max: histogram.max / 1e6 }, 1),
    elu: Number((elu.utilization * 100).toFixed(1)),
    cpuProcess: Number((((cpu.user + cpu.system) / 1000 / wall) * 100).toFixed(1)),
    runtimeMsPerSec: perSecond(spent.runtime),
    viewsMsPerSec: perSecond(spent.views),
    serializeMsPerSec: perSecond(spent.serialize),
    generatorMsPerSec: perSecond(spent.generator),
    lateness: fmt(late, 0),
    deferred: stats.deferredCallbacks - before.deferredCallbacks,
    maxOverdueQueue: (stats as { maxOverdueQueue?: number }).maxOverdueQueue ?? null,
    maxTurnClient: stats.maxTurnClientLoad,
    maxTurnSystem: stats.maxTurnSystemLoad,
    overloaded: stats.overloadRejections - before.overloadRejections,
    maxActiveTimers,
    maxCached,
    maxMatches,
    gcPerSec: Number((windowGc.length / (wall / 1000)).toFixed(1)),
    gcMsPerSec: perSecond(windowGc.reduce((sum, entry) => sum + entry.duration, 0)),
    gcMaxMs: Number(windowGc.reduce((max, entry) => Math.max(max, entry.duration), 0).toFixed(1)),
    tasksOver10ms: long.length,
    tasksOver10msWithGc: long.filter((task) => overlap(task) > 0).length,
    heapAfterReleaseMB: gc === undefined ? null : mb(process.memoryUsage().heapUsed),
    heapDeltaMB: gc === undefined ? null : mb(process.memoryUsage().heapUsed - heapAtStart),
    leftover: after.matches + after.activeGameTimers + after.releaseTimers + (countTimeouts() - baselineTimeouts),
  }
}

// ── Разходи по слоеве (детерминирано, без таймери) ──────────────────────────

function measureLayers(): Record<string, string> {
  const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
  const clock = new FakeClock(1_000_000)
  const scheduler = new FakeScheduler(clock)
  const rt = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: createSeededDominoRandomSourceForTests(5), seedSource: createSeededDominoRandomSourceForTests(6), seatRandom: createSeededDominoRandomSourceForTests(7) },
    {
      limits: { maxClientCommandsPerMatchPerTurn: 1024, maxClientCommandsPerActorPerTurn: 1024, maxClientCommandsPerTurn: 100_000 },
      // Интеграцията потвърждава резултата — иначе releaseMatch по-долу не освобождава приключилия мач.
      onNotification: (note) => {
        if (note.kind === 'match-finished') rt.acknowledgeMatchResult(note.matchId, note.instance, note.revision)
      },
    },
  )
  const total: number[] = []
  const engine: number[] = []
  const validation: number[] = []
  const publicView: number[] = []
  const participantView: number[] = []
  const serialization: number[] = []
  const samples: DominoMatchState[] = []
  for (let match = 0; match < 120; match += 1) {
    const matchId = `L${match}`
    rt.startMatch({ matchId, playerIds: PLAYER_IDS.slice(0, match % 2 === 0 ? 2 : 4), targetScore: 60 })
    for (let step = 0; step < 4000; step += 1) {
      const state = rt.getMatchStateCopy(matchId)!
      if (state.phase === 'finished') break
      const player = state.round.currentPlayerId!
      if (state.timing!.kind === 'turn' && state.control[player] === 'human' && step % 9 !== 0) {
        const view = rt.getDelivery(matchId, player)!.view.round as unknown as DominoRoundView
        const command = commandOfDecision(view, chooseDominoFallbackBotDecision(view), matchId)
        clock.value += 37
        // Двигателят сам, върху копие на същото състояние и със същото време (извън измерването на runtime).
        const begin = performance.now()
        applyDominoClientCommand(state, command, { actorId: player, now: clock.value })
        engine.push(performance.now() - begin)
        const start = performance.now()
        rt.submitClientCommand(matchId, player, command)
        total.push(performance.now() - start)
        scheduler.runImmediates()
        if (step % 5 === 0) samples.push(rt.getMatchStateCopy(matchId)!)
      } else scheduler.advanceTo(rt.getMatchInfo(matchId)!.timer!.dueAt)
    }
    rt.releaseMatch(matchId)
  }
  for (const state of samples) {
    let begin = performance.now()
    assertDominoMatchState(state)
    validation.push(performance.now() - begin)
    begin = performance.now()
    const view = createDominoMatchView(state, null)
    projectDominoMatchEvents([], null, state)
    publicView.push(performance.now() - begin)
    begin = performance.now()
    createDominoMatchView(state, state.round.currentPlayerId)
    participantView.push(performance.now() - begin)
    begin = performance.now()
    JSON.stringify(view)
    serialization.push(performance.now() - begin)
  }
  // R5: един общ изглед (изграждане + сериализация веднъж) срещу 50 отделно изградени и сериализирани.
  const shared: number[] = []
  const individual: number[] = []
  for (const state of samples.slice(0, 1500)) {
    let begin = performance.now()
    const view = createDominoMatchView(state, null)
    const json = JSON.stringify({ view, events: projectDominoMatchEvents([], null, state) })
    for (let index = 0; index < 50; index += 1) void json.length
    shared.push(performance.now() - begin)
    begin = performance.now()
    for (let index = 0; index < 50; index += 1) JSON.stringify({ view: createDominoMatchView(state, `watch-${index}`), events: projectDominoMatchEvents([], `watch-${index}`, state) })
    individual.push(performance.now() - begin)
  }
  const t = percentiles(total)
  const e = percentiles(engine)
  const s = percentiles(shared)
  const i = percentiles(individual)
  rt.stop()
  return {
    samples: `${total.length} команди, ${samples.length} състояния`,
    'runtime: цяла клиентска команда': fmt(t, 3),
    'двигател: същата команда': fmt(e, 3),
    'runtime без двигателя (p50 разлика)': ms(t.p50 - e.p50, 3),
    'валидация (assertDominoMatchState)': fmt(percentiles(validation), 3),
    'публичен изглед + събития': fmt(percentiles(publicView), 3),
    'изглед на участник': fmt(percentiles(participantView), 3),
    'сериализация (JSON на изгледа)': fmt(percentiles(serialization), 3),
    'R5: един общ изглед за 50 наблюдатели': fmt(s, 3),
    'без R5: 50 отделни изгледа': fmt(i, 3),
    'R5 печалба (p50)': `×${(i.p50 / Math.max(s.p50, 1e-6)).toFixed(1)}`,
  }
}

// ── Изпълнение ──────────────────────────────────────────────────────────────

if (process.argv[2] === '--scenario') {
  // Дъщерен процес: един сценарий, един ред JSON.
  const result = await runScenario(process.argv[3] as Config, Number(process.argv[4]), Number(process.argv[5]))
  console.log(`RESULT ${JSON.stringify(result)}`)
  process.exit(0)
}

console.log(`Domino runtime benchmark — Node ${process.version}, ${process.platform}; прозорец ${SECONDS} s, ${RUNS} пускания на сценарий. НЕ е доказателство за VPS.\n`)
const layers = measureLayers()
console.log('Разход по слоеве (ms; p50 / p95 / p99 / max):')
for (const [key, value] of Object.entries(layers)) console.log(`  ${key}: ${value}`)
console.log('')
const scenarios: Array<[Config, number]> = [['idle', 0], ['runtime', 100], ['views', 100], ['observers', 100], ['runtime', 500], ['views', 500], ['observers', 500], ['peak', 500]]
const self = fileURLToPath(import.meta.url)
const rows: Array<Record<string, unknown>> = []
for (const [config, matches] of scenarios) {
  for (let run = 1; run <= RUNS; run += 1) {
    const child = spawnSync(process.execPath, ['--expose-gc', ...process.execArgv, self, '--scenario', config, String(matches), String(config === 'peak' ? 10 : SECONDS)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    const line = child.stdout.split('\n').find((text) => text.startsWith('RESULT '))
    if (line === undefined) {
      console.error(`  сценарий ${config}-${matches}, пускане ${run}: няма резултат (код ${child.status})\n${child.stderr}`)
      continue
    }
    rows.push({ scenario: `${config}-${matches}`, run, ...(JSON.parse(line.slice(7)) as Record<string, unknown>) })
    console.log(`  готово: ${config}-${matches}, пускане ${run}`)
  }
}
const columns = ['scenario', 'run', 'cmdPerSec', 'loop', 'elu', 'cpuProcess', 'runtimeMsPerSec', 'viewsMsPerSec', 'serializeMsPerSec', 'generatorMsPerSec', 'lateness', 'deferred', 'maxOverdueQueue', 'maxTurnClient', 'maxTurnSystem', 'overloaded', 'maxActiveTimers', 'maxCached', 'gcMsPerSec', 'gcMaxMs', 'tasksOver10ms', 'tasksOver10msWithGc', 'heapAfterReleaseMB', 'heapDeltaMB', 'leftover']
console.log('\n| ' + columns.join(' | ') + ' |')
console.log('|' + columns.map(() => '---').join('|') + '|')
for (const row of rows) console.log('| ' + columns.map((key) => String(row[key])).join(' | ') + ' |')
console.log('\nloop и lateness — ms, p50 / p95 / p99 / max; *MsPerSec — ms синхронна работа на основната нишка за секунда; elu — % от основната нишка.')
const leftovers = rows.reduce((sum, row) => sum + Number(row.leftover), 0)
console.log(`Остатъчни ресурси след спиране и освобождаване: ${leftovers === 0 ? 'няма' : leftovers}`)

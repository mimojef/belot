/**
 * benchDominoRuntime — измерване на runtime на Домино (Етап 3Ж) с РЕАЛНИ таймери на Node.js.
 *
 * НЕ е проверка и НЕ е доказателство за production капацитета: числата са от локалната машина. Прагът от 30 ms за event loop
 * (раздел 25 на docs/domino-architecture.md) се проверява само на VPS.
 *
 * Сценарии:
 *   • нормално натоварване: 10 / 50 / 100 / 250 / 500 едновременно активни мача (по половина с 2 и 4 играчи), време за ход 5 s,
 *     хора с време за мислене 0,3–4 s, ~25 % пропуснати срокове (timeout → бот), връщания, напускания, невалидни команди и по 5
 *     наблюдатели на мач (изгледът се взема за всяка ревизия и се сериализира веднъж за получател);
 *   • пиково натоварване: 500 мача, стартирани в една милисекунда — едновременно раздаване, едновременно изтичащи срокове, никой не
 *     играе, плюс поток от невалидни команди.
 * Отделно (детерминирано, без таймери): разходът на двигателя, на runtime, на валидацията, на изгледите и на сериализацията; R5 срещу
 * 50 отделно изградени наблюдателски изгледа.
 *
 * Пускане: npm run bench:domino-runtime (от папка server). По избор: DOMINO_BENCH_SECONDS=12 (продължителност на нормален сценарий).
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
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

const NORMAL_SECONDS = Number(process.env.DOMINO_BENCH_SECONDS ?? 12)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function percentiles(values: number[]): { p50: number; p95: number; p99: number; max: number; n: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, n: 0 }
  const sorted = Float64Array.from(values).sort()
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[sorted.length - 1]!, n: sorted.length }
}
const ms = (value: number, digits = 2): string => value.toFixed(digits)
const fmt = (p: { p50: number; p95: number; p99: number; max: number }, digits = 2): string => `${ms(p.p50, digits)} / ${ms(p.p95, digits)} / ${ms(p.p99, digits)} / ${ms(p.max, digits)}`
const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1)
const countTimeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

// ── Сценарий с реални таймери ───────────────────────────────────────────────

type ScenarioResult = Record<string, string | number>

async function runScenario(label: string, matches: number, seconds: number, mode: 'normal' | 'peak'): Promise<ScenarioResult> {
  const lateness: number[] = []
  const systemCost: number[] = []
  const clientCost: number[] = []
  const observerCost: number[] = []
  const generatorTimers = new Set<ReturnType<typeof setTimeout>>()
  let maxActiveTimers = 0
  let maxCached = 0
  let maxRss = 0
  let maxHeap = 0
  let clientCommands = 0
  let systemActions = 0
  let finishedCount = 0
  let running = true
  const base = createNodeDominoScheduler()
  // Обвивка на scheduler-а само за измерване: закъснение на таймера и цена на callback-а (системното действие на runtime).
  const scheduler: DominoRuntimeScheduler = {
    setTimer: (callback, delayMs) => {
      const expected = performance.now() + delayMs
      return base.setTimer(() => {
        const begin = performance.now()
        lateness.push(begin - expected)
        callback()
        systemCost.push(performance.now() - begin)
      }, delayMs)
    },
    clearTimer: base.clearTimer,
    setImmediate: base.setImmediate,
    clearImmediate: base.clearImmediate,
  }
  const later = (delay: number, action: () => void): void => {
    if (!running) return
    const handle = setTimeout(() => {
      generatorTimers.delete(handle)
      if (running) action()
    }, delay)
    generatorTimers.add(handle)
  }
  const rand = Math.random
  let rt: DominoRuntime
  const observe = (matchId: string): void => {
    // Наблюдателите и участниците взимат изгледа на новата ревизия; всеки получател се сериализира веднъж (споделено между връзките).
    const begin = performance.now()
    const state = rt.getMatchStateCopy(matchId)
    if (state === null) return
    const audiences = new Set<unknown>()
    for (let index = 0; index < 5; index += 1) audiences.add(rt.getDelivery(matchId, `watch-${matchId}-${index}`))
    for (const player of state.playerOrder) audiences.add(rt.getDelivery(matchId, player))
    for (const delivery of audiences) if (delivery !== null) JSON.stringify(delivery)
    observerCost.push(performance.now() - begin)
  }
  const submit = (matchId: string, actor: string, command: unknown): void => {
    const begin = performance.now()
    rt.submitClientCommand(matchId, actor, command)
    clientCost.push(performance.now() - begin)
    clientCommands += 1
  }
  const plan = (matchId: string): void => {
    if (mode === 'peak') return
    const state = rt.getMatchStateCopy(matchId)
    if (state === null || state.phase !== 'round-active' || state.timing?.kind !== 'turn') return
    const player = state.round.currentPlayerId!
    if (state.control[player] !== 'human') return
    const turnSeq = state.round.turnSeq
    if (rand() < 0.25) return // пропуснат срок → timeout → бот
    later(300 + rand() * 3700, () => {
      const now = rt.getMatchStateCopy(matchId)
      if (now === null || now.phase !== 'round-active' || now.round.turnSeq !== turnSeq || now.round.currentPlayerId !== player) {
        if (now !== null) submit(matchId, player, { type: 'place', matchId, playerId: player, roundNo: now.roundNo, turnSeq, step: 0, tile: 0 }) // закъсняла команда
        return
      }
      const delivery = rt.getDelivery(matchId, player)
      if (delivery === null || delivery.view.round.own === null || (delivery.view.round.own.actions.moves.length === 0 && delivery.view.round.own.actions.draw === null)) return
      const view = delivery.view.round as unknown as DominoRoundView
      submit(matchId, player, commandOfDecision(view, chooseDominoFallbackBotDecision(view), matchId))
      // Понякога същата команда идва два пъти (двоен клик / повторно изпращане).
      if (rand() < 0.05) submit(matchId, player, commandOfDecision(view, chooseDominoFallbackBotDecision(view), matchId))
    })
  }
  const onNotification = (note: DominoRuntimeNotification): void => {
    if (note.kind === 'match-updated' && note.trigger === 'system') systemActions += 1
    if (note.kind === 'match-started' || note.kind === 'match-updated') {
      later(0, () => observe(note.matchId))
      plan(note.matchId)
      if (mode === 'normal' && note.kind === 'match-updated' && note.trigger === 'system' && note.action === 'turn-timeout') {
        // Заместеният се връща след 2–8 s в половината от случаите.
        const state = rt.getMatchStateCopy(note.matchId)!
        const replaced = state.playerOrder.filter((id) => state.statuses[id] === 'active' && state.control[id] === 'bot')
        for (const player of replaced) {
          if (rand() < 0.5) later(2000 + rand() * 6000, () => {
            const now = rt.getMatchStateCopy(note.matchId)
            if (now !== null) submit(note.matchId, player, { type: 'resume', matchId: note.matchId, playerId: player, controlEpoch: now.controlEpoch[player] })
          })
        }
      }
    }
    if (note.kind === 'match-finished') {
      finishedCount += 1
      later(50, () => rt.releaseMatch(note.matchId))
    }
  }
  rt = createDominoRuntimeWithDependencies({ clock: createDominoMonotonicClock(), scheduler }, { onNotification })
  const histogram = monitorEventLoopDelay({ resolution: 10 })
  const baselineTimeouts = countTimeouts()
  await sleep(50)
  histogram.enable()
  const cpuStart = process.cpuUsage()
  const wallStart = performance.now()
  // Старт: нормално — разпределено в първата секунда; пик — всички в една милисекунда.
  for (let index = 0; index < matches; index += 1) {
    const start = (): void => {
      const players = index % 2 === 0 ? 2 : 4
      rt.startMatch({ matchId: `${label}-${index}`, playerIds: PLAYER_IDS.slice(0, players), turnSeconds: 5, targetScore: 1000 })
    }
    if (mode === 'peak') start()
    else later(rand() * 1000, start)
  }
  // Напускания (нормално): ~15 % от мачовете губят по един играч в случаен момент.
  if (mode === 'normal') {
    for (let index = 0; index < matches; index += 1) {
      if (rand() < 0.15) later(2000 + rand() * (seconds - 3) * 1000, () => {
        const matchId = `${label}-${index}`
        const state = rt.getMatchStateCopy(matchId)
        if (state === null) return
        const active = state.playerOrder.filter((id) => state.statuses[id] === 'active')
        if (active.length > 0) submit(matchId, active[0]!, { type: 'leave', matchId, playerId: active[0]! })
      })
    }
  }
  // Невалидни команди: нормално ~1 на мач на 5 s; пик — 2000 в секунда.
  const junkPerTick = mode === 'peak' ? 200 : Math.max(1, Math.round(matches / 50))
  const junk = (): void => {
    for (let index = 0; index < junkPerTick; index += 1) {
      const matchId = `${label}-${Math.floor(rand() * matches)}`
      submit(matchId, PLAYER_IDS[Math.floor(rand() * 4)]!, rand() < 0.5 ? { type: 'place', matchId, playerId: 'ann', roundNo: 1, turnSeq: 99, step: 0, tile: 3 } : { junk: true })
    }
    later(100, junk)
  }
  later(100, junk)
  // Наблюдение на ресурсите.
  const sample = (): void => {
    const stats = rt.getStats()
    maxActiveTimers = Math.max(maxActiveTimers, stats.activeGameTimers)
    maxCached = Math.max(maxCached, stats.cachedDeliveries)
    const memory = process.memoryUsage()
    maxRss = Math.max(maxRss, memory.rss)
    maxHeap = Math.max(maxHeap, memory.heapUsed)
    later(250, sample)
  }
  sample()
  await sleep(seconds * 1000)
  // Измерването на event loop и CPU спира ПРЕДИ допълнителното измерване на кеша по-долу.
  const wall = (performance.now() - wallStart) / 1000
  const cpu = process.cpuUsage(cpuStart)
  histogram.disable()
  running = false
  for (const handle of generatorTimers) clearTimeout(handle)
  generatorTimers.clear()
  const stats = rt.getStats()
  // Размерът на кешираните изгледи (сериализирани байтове) в края — изгражда липсващите изгледи на участниците.
  let cachedBytes = 0
  for (let index = 0; index < matches; index += 1) {
    const matchId = `${label}-${index}`
    const state = rt.getMatchStateCopy(matchId)
    if (state === null) continue
    cachedBytes += JSON.stringify(rt.getDelivery(matchId, null) ?? '').length
    for (const player of state.playerOrder) cachedBytes += JSON.stringify(rt.getDelivery(matchId, player) ?? '').length
  }
  rt.stop()
  for (let index = 0; index < matches; index += 1) rt.releaseMatch(`${label}-${index}`)
  await sleep(50)
  const after = rt.getStats()
  const loop = { p50: histogram.percentile(50) / 1e6, p95: histogram.percentile(95) / 1e6, p99: histogram.percentile(99) / 1e6, max: histogram.max / 1e6 }
  const client = percentiles(clientCost)
  const system = percentiles(systemCost)
  const late = percentiles(lateness)
  const views = percentiles(observerCost)
  return {
    scenario: label,
    matches,
    seconds: Number(wall.toFixed(1)),
    commandsPerSecond: Math.round((clientCommands + systemActions) / wall),
    clientPerSecond: Math.round(clientCommands / wall),
    systemPerSecond: Math.round(systemActions / wall),
    client: fmt(client, 3),
    system: fmt(system, 3),
    observers: fmt(views, 3),
    loop: fmt(loop, 1),
    lateness: fmt(late, 1),
    cpu: `${(((cpu.user + cpu.system) / 1000 / (wall * 1000)) * 100).toFixed(1)} %`,
    rss: `${mb(maxRss)} MB`,
    heap: `${mb(maxHeap)} MB`,
    maxTurnClient: stats.maxTurnClientLoad,
    maxTurnSystem: stats.maxTurnSystemLoad,
    deferred: stats.deferredCallbacks,
    overloaded: stats.overloadRejections,
    maxActiveTimers,
    timersArmed: stats.timersArmed,
    timersKept: stats.timersKept,
    timersCancelled: stats.timersCancelled,
    stale: stats.staleCallbacks,
    premature: stats.prematureCallbacks,
    cachedMax: maxCached,
    cachedKB: Math.round(cachedBytes / 1024),
    faults: stats.faults,
    leftoverMatches: after.matches,
    leftoverTimers: after.activeGameTimers + after.releaseTimers,
    leftoverNodeTimeouts: countTimeouts() - baselineTimeouts,
    finished: finishedCount,
  }
}

// ── Разходи по слоеве (детерминирано, без таймери) ──────────────────────────

function measureLayers(): Record<string, string> {
  const clock = new FakeClock(1_000_000)
  const scheduler = new FakeScheduler(clock)
  const rt = createDominoRuntimeWithDependencies({ clock, scheduler, random: createSeededDominoRandomSourceForTests(5), seedSource: createSeededDominoRandomSourceForTests(6), seatRandom: createSeededDominoRandomSourceForTests(7) }, { limits: { maxClientCommandsPerMatchPerTurn: 1024, maxClientCommandsPerTurn: 100_000 } })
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

console.log(`Domino runtime benchmark (Етап 3Ж) — Node ${process.version}, ${process.platform}; нормален сценарий ${NORMAL_SECONDS} s. НЕ е доказателство за VPS.\n`)
const layers = measureLayers()
console.log('Разход по слоеве (ms; p50 / p95 / p99 / max):')
for (const [key, value] of Object.entries(layers)) console.log(`  ${key}: ${value}`)
console.log('')
// Загряване (не се отчита), после базова линия без мачове: event loop и таймерите на празен процес (на Windows таймерите са ~15,6 ms).
await runScenario('warmup', 100, 4, 'normal')
const results: ScenarioResult[] = [await runScenario('idle', 0, 5, 'normal')]
console.log('  готово: загряване и базова линия')
for (const matches of [10, 50, 100, 250, 500]) {
  const result = await runScenario(`n${matches}`, matches, NORMAL_SECONDS, 'normal')
  results.push(result)
  console.log(`  готово: ${matches} мача (нормално)`)
}
results.push(await runScenario('peak500', 500, 10, 'peak'))
console.log('  готово: 500 мача (пик)\n')
const keys = Object.keys(results[0]!)
console.log('| показател | ' + results.map((result) => String(result.scenario)).join(' | ') + ' |')
console.log('|---|' + results.map(() => '---').join('|') + '|')
for (const key of keys.filter((name) => name !== 'scenario')) console.log(`| ${key} | ` + results.map((result) => String(result[key])).join(' | ') + ' |')
console.log('\nОбработка, наблюдатели, event loop и закъснение — ms, p50 / p95 / p99 / max. „system“ е callback на таймер (вкл. остарели/отложени).')
const leftovers = results.reduce((sum, result) => sum + Number(result.leftoverMatches) + Number(result.leftoverTimers) + Number(result.leftoverNodeTimeouts), 0)
console.log(`Остатъчни ресурси след спиране: ${leftovers === 0 ? 'няма' : leftovers}`)

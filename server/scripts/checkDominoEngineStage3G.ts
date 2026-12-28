/**
 * checkDominoEngineStage3G — Етап 3Ж на Домино: runtime в паметта, реални сървърни таймери и конкурентни действия.
 *
 *   [1]  Старт: 2 и 4 реални участници, разбъркване на местата от runtime, ревизия 1, таймер за раздаването; откази без случайност; дублиран мач, капацитет; продукционният вход не приема тестови настройки
 *   [2]  Активиране след раздаването (deal-end по таймера), ход по време на раздаването
 *   [3]  Един таймер на мач; без ненужно пресъздаване (теглене, връщане на друг); отказана команда не пипа срока; без таймер след края
 *   [4]  Остарял callback след отмяна: без промяна, без случайност, без стратегия, без нов таймер
 *   [5]  Преждевременен callback: действието не се губи
 *   [6]  Закъснял callback и човешки ход след срока, преди timeout
 *   [7]  Промяна на системния часовник; продукционният монотонен часовник
 *   [8]  Монотонност между отказани команди (15000 → 14999)
 *   [9]  Едновременни човешки команди (двата реда)
 *   [10] Човешки ход срещу timeout (двата реда)
 *   [11] Връщане срещу bot-act (двата реда)
 *   [12] Напускане срещу timeout и срещу bot-act (двата реда)
 *   [13] Напускане срещу финализиране (двата реда)
 *   [14] Отложено връщане срещу финализиране (двата реда)
 *   [15] Повторен старт на рунд
 *   [16] Точно едно финализиране и неизменяем краен резултат
 *   [17] Подправени команди и идентичности
 *   [18] Грешки в получателя на уведомленията и в стратегията
 *   [19] Повторно влизане в обработката
 *   [20] Претоварване: бюджети на цикъла; системните срокове не се губят
 *   [21] Независимост между мачовете; fail-closed за засегнатия мач
 *   [22] Защитени изгледи: кеш по ревизия, R5, без изтичане на скрити данни, неизменяемост
 *   [23] Освобождаване на приключили мачове
 *   [24] Безопасно спиране на runtime
 *   [25] Случайни конкурентни сценарии срещу независим оракул (двигателят, приложен в същия ред)
 *   [26] Реални таймери на Node.js (продукционният runtime): раздаване, timeout, bot-act, следващ рунд, без останали таймери
 *   [27] Изолация и документация
 *
 * Пускане: npm run check:domino-engine-stage3g (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeDominoTurnOptions,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  chooseDominoBotDecision,
  chooseDominoFallbackBotDecision,
  createDominoMatchView,
  getDominoNextDueAction,
  listLegalDominoMoves,
  shuffleWithDominoRandom,
  startDominoMatch,
  type DominoBotStrategy,
  type DominoMatchState,
  type DominoRandomSource,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeLimits, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import * as runtimeApi from '../src/games/domino/runtime/index.js'
import { DOMINO_RUNTIME_DEFAULT_LIMITS, DominoRuntimeError, createDominoMonotonicClock, createDominoRuntime } from '../src/games/domino/runtime/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler, countingSource, type CountingSource, type FakeTimer } from './dominoTestRuntime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете (асинхронна — заради реалните таймери) ───────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0
const checks: Array<{ label: string; fn: () => void | Promise<void> }> = []

function check(label: string, fn: () => void | Promise<void>): void {
  checks.push({ label, fn })
}

function ok(condition: unknown, message = 'expected condition'): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

type Obj = Record<string, unknown>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
const idsFor = (n: number): string[] => PLAYER_IDS.slice(0, n)
const START = 1_000_000
const RETENTION = DOMINO_RUNTIME_DEFAULT_LIMITS.finishedRetentionMs
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// ── Тестова среда ───────────────────────────────────────────────────────────

type Env = {
  rt: DominoRuntime
  clock: FakeClock
  scheduler: FakeScheduler
  random: CountingSource
  seedSource: CountingSource
  seatRandom: CountingSource
  notes: DominoRuntimeNotification[]
  strategyCalls: { count: number }
}

type SetupOptions = {
  seed?: number
  limits?: Partial<DominoRuntimeLimits>
  listener?: (notification: DominoRuntimeNotification, env: Env) => void
  botStrategy?: DominoBotStrategy
  /** Тестовата интеграция потвърждава предадения резултат след успешния си получател (по подразбиране — да). */
  acknowledge?: boolean
}

/** Runtime с изкуствен часовник, контролиран scheduler, детерминирани и броени източници и броена (продуктова по подразбиране) стратегия. */
function setup(options: SetupOptions = {}): Env {
  const seed = options.seed ?? 1
  const clock = new FakeClock(START)
  const scheduler = new FakeScheduler(clock)
  const random = countingSource(seeded(seed))
  const seedSource = countingSource(seeded(seed + 1_000_003))
  const seatRandom = countingSource(seeded(seed + 2_000_003))
  const strategyCalls = { count: 0 }
  const inner = options.botStrategy ?? chooseDominoBotDecision
  const strategy: DominoBotStrategy = (view) => {
    strategyCalls.count += 1
    return inner(view)
  }
  const env = { clock, scheduler, random, seedSource, seatRandom, notes: [] as DominoRuntimeNotification[], strategyCalls } as Env
  env.rt = createDominoRuntimeWithDependencies(
    { clock, scheduler, random, seedSource, seatRandom, botStrategy: strategy },
    {
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      onNotification: (notification) => {
        env.notes.push(notification)
        options.listener?.(notification, env)
        // Потвърждение САМО след успешния получател (получател, който хвърля, оставя резултата непотвърден и задържан).
        if (notification.kind === 'match-finished' && options.acknowledge !== false) env.rt.acknowledgeMatchResult(notification.matchId, notification.instance, notification.revision)
      },
    },
  )
  return env
}

function start(env: Env, matchId = 'm1', players = 2, extra: Obj = {}): string {
  const result = env.rt.startMatch({ matchId, playerIds: idsFor(players), ...extra })
  eq(result.status, 'started', `start ${matchId}`)
  return matchId
}

const S = (env: Env, id = 'm1'): DominoMatchState => env.rt.getMatchStateCopy(id)!
const info = (env: Env, id = 'm1'): Loose => env.rt.getMatchInfo(id)!
const cur = (env: Env, id = 'm1'): string => S(env, id).round.currentPlayerId!
const gameTimers = (env: Env): FakeTimer[] => env.scheduler.pending().filter((timer) => timer.delay !== RETENTION)
function onlyTimer(env: Env): FakeTimer {
  const timers = gameTimers(env)
  eq(timers.length, 1, 'exactly one game timer')
  return timers[0]!
}
/** До срока на текущото дължимо действие на мача (изпълнява го). */
function toDue(env: Env, id = 'm1'): void {
  const timer = info(env, id).timer
  ok(timer !== null, `${id}: a due action exists`)
  env.scheduler.advanceTo(timer.dueAt)
}
function endDeal(env: Env, id = 'm1'): void {
  // Мачове, започнали в една и съща милисекунда, приключват раздаването заедно (един цикъл).
  if (info(env, id).timer?.kind === 'deal-end') toDue(env, id)
  eq(S(env, id).timing!.kind, 'turn', `${id}: the deal is over`)
}
function roundView(env: Env, id: string, player: string): DominoRoundView {
  return env.rt.getDelivery(id, player)!.view.round as unknown as DominoRoundView
}
/** Командата на играча (първият позволен ход / първото теглене) с идентичността от защитения му изглед. */
function cmdFor(env: Env, id: string, player: string): Obj {
  const view = roundView(env, id, player)
  return commandOfDecision(view, chooseDominoFallbackBotDecision(view), id)
}
function submit(env: Env, id: string, actor: string, command: unknown): Loose {
  const result = env.rt.submitClientCommand(id, actor, command)
  env.scheduler.runImmediates()
  return result
}
function humanMove(env: Env, id = 'm1', player = cur(env, id)): Loose {
  return submit(env, id, player, cmdFor(env, id, player))
}
const resumeCmd = (env: Env, id: string, player: string): Obj => ({ type: 'resume', matchId: id, playerId: player, controlEpoch: S(env, id).controlEpoch[player] })
const leaveCmd = (id: string, player: string): Obj => ({ type: 'leave', matchId: id, playerId: player })

/** Една стъпка напред: срок (раздаване, пауза, ход на бот) или ход на човека на ход. false — мачът е приключил. */
function step(env: Env, id = 'm1'): boolean {
  const state = S(env, id)
  if (state.phase === 'finished') return false
  if (state.timing!.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') {
    eq(humanMove(env, id).status, 'accepted', 'a legal human move')
  } else toDue(env, id)
  return true
}
function driveUntil(env: Env, id: string, predicate: () => boolean, max = 3000): boolean {
  for (let index = 0; index < max; index += 1) {
    if (predicate()) return true
    if (!step(env, id)) return predicate()
  }
  return false
}
/** Състояние за сравнение без времето (за сценарии в двата реда). */
const snapshotOf = (env: Env, id = 'm1'): Loose => ({ revision: info(env, id).revision, state: S(env, id) })

// ── [1] Старт ───────────────────────────────────────────────────────────────

check('[1] старт: 2 и 4 реални участници, места от runtime, ревизия 1, таймер за раздаването; откази без случайност; дублиран мач, капацитет, продукционен вход', () => {
  for (const n of [2, 4]) {
    const seed = 10 + n
    const env = setup({ seed })
    const result: Loose = env.rt.startMatch({ matchId: 'm1', playerIds: idsFor(n) })
    eq(result.status, 'started')
    const expectedSeats = shuffleWithDominoRandom(idsFor(n), seeded(seed + 2_000_003))
    eq([...result.seats], expectedSeats, 'the runtime shuffles the seats with its seat source')
    ok(Object.isFrozen(result) && Object.isFrozen(result.seats), 'the start result is frozen')
    const state = S(env)
    const direct = startDominoMatch({ matchId: 'm1', playerIds: expectedSeats, now: START, random: seeded(seed), seedSource: seeded(seed + 1_000_003) })
    eq(state, direct, 'the state is exactly the engine start with the same sources and the trusted time')
    eq(info(env).revision, 1)
    eq(info(env).timer, { kind: 'deal-end', dueAt: START + 1000 })
    eq(gameTimers(env).length, 1)
    eq(env.notes.map((note) => note.kind), ['match-started'])
    eq((env.notes[0] as Loose).seats, expectedSeats)
    for (const player of idsFor(n)) eq(state.control[player], 'human', 'a match starts with real players only')
  }
  // Откази: без случайност, без таймер, без мач.
  const env = setup()
  const draws = (): number[] => [env.random.calls, env.seedSource.calls, env.seatRandom.calls]
  const before = draws()
  const hostile = new Proxy({}, { ownKeys: () => { throw new Error('boom') } })
  const inherited = Object.create({ matchId: 'm1', playerIds: ['ann', 'bob'] }) as Obj
  class Request { matchId = 'm1'; playerIds = ['ann', 'bob'] }
  const bad: unknown[] = [
    null, undefined, 1, 'm1', [], hostile, inherited, new Request(),
    { matchId: 'm1', playerIds: ['ann'] }, { matchId: 'm1', playerIds: ['ann', 'bob', 'cid'] }, { matchId: 'm1', playerIds: idsFor(4).concat('eve') },
    { matchId: 'm1', playerIds: ['ann', 'ann'] }, { matchId: 'm1', playerIds: ['ann', ''] }, { matchId: 'm1', playerIds: ['ann', 7] }, { matchId: '', playerIds: ['ann', 'bob'] },
    { matchId: 'x'.repeat(129), playerIds: ['ann', 'bob'] }, { matchId: 'm1', playerIds: 'annbob' }, { playerIds: ['ann', 'bob'] },
    { matchId: 'm1', playerIds: ['ann', 'bob'], random: seeded(1) }, { matchId: 'm1', playerIds: ['ann', 'bob'], seedSource: seeded(1) },
    { matchId: 'm1', playerIds: ['ann', 'bob'], seatRandom: seeded(1) }, { matchId: 'm1', playerIds: ['ann', 'bob'], botStrategy: () => null },
    { matchId: 'm1', playerIds: ['ann', 'bob'], now: 5 }, { matchId: 'm1', playerIds: ['ann', 'bob'], roundPauseMs: 1 }, { matchId: 'm1', playerIds: ['ann', 'bob'], dealMs: 1 },
    { matchId: 'm1', playerIds: ['ann', 'bob'], control: { ann: 'bot' } }, { matchId: 'm1', playerIds: ['ann', 'bob'], turnSeconds: 7 }, { matchId: 'm1', playerIds: ['ann', 'bob'], turnSeconds: '15' },
    { matchId: 'm1', playerIds: ['ann', 'bob'], targetScore: 0 }, { matchId: 'm1', playerIds: ['ann', 'bob'], targetScore: 1.5 }, { matchId: 'm1', playerIds: ['ann', 'bob'], targetScore: 2_000_000 },
  ]
  for (const request of bad) eq(env.rt.startMatch(request), { status: 'rejected', reason: 'invalid-request' } as Loose, `refused: ${String((request as Obj | null)?.constructor?.name)}`)
  eq(draws(), before, 'a refused start draws no randomness')
  eq(env.scheduler.timers.length, 0, 'no timer for a refused start')
  eq(env.rt.getStats().matches, 0)
  // Дублиран активен мач, после капацитет.
  const small = setup({ limits: { maxMatches: 2 } })
  start(small, 'm1')
  const draws2 = [small.seatRandom.calls, small.random.calls]
  eq(small.rt.startMatch({ matchId: 'm1', playerIds: ['cid', 'dan'] }), { status: 'rejected', reason: 'duplicate-match' } as Loose)
  eq([small.seatRandom.calls, small.random.calls], draws2, 'a duplicate draws no randomness')
  start(small, 'm2', 4)
  eq(small.rt.startMatch({ matchId: 'm3', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'capacity-exceeded' } as Loose)
  // Имена от прототипа са обикновени идентификатори.
  const proto = setup()
  eq(proto.rt.startMatch({ matchId: '__proto__', playerIds: ['__proto__', 'constructor'], turnSeconds: 5, targetScore: 7 }).status, 'started')
  eq(S(proto, '__proto__').config.turnSeconds, 5)
  eq(S(proto, '__proto__').config.targetScore, 7)
  endDeal(proto, '__proto__')
  eq(humanMove(proto, '__proto__').status, 'accepted')
  // Продукционният вход не приема тестови настройки.
  for (const options of [{ random: seeded(1) }, { seedSource: seeded(1) }, { seatRandom: seeded(1) }, { botStrategy: () => null }, { clock: new FakeClock(0) }, { scheduler: {} }, { limits: { maxMatches: 0 } }, { limits: { unknown: 1 } }, { limits: { maxClientCommandsPerMatchPerTurn: 300, maxClientCommandsPerTurn: 200 } }, { limits: { maxClientCommandsPerActorPerTurn: 300, maxClientCommandsPerTurn: 200 } }, { onNotification: 5 }, {}, { limits: { maxMatches: 5 } }, undefined]) {
    assert.throws(() => createDominoRuntime(options as Loose), (error: unknown) => error instanceof DominoRuntimeError && error.code === 'invalid-config')
    assertions += 1
  }
  const product = createDominoRuntime({ limits: { maxMatches: 5 }, onNotification: () => undefined })
  eq(product.startMatch({ matchId: 'p1', playerIds: ['ann', 'bob'], random: seeded(1) }), { status: 'rejected', reason: 'invalid-request' } as Loose, 'the product runtime refuses a test source in the request')
  eq(product.startMatch({ matchId: 'p1', playerIds: ['ann', 'bob'] }).status, 'started')
  product.stop()
  eq(product.getStats().activeGameTimers, 0)
})

// ── [2] Раздаване ───────────────────────────────────────────────────────────

check('[2] реално активиране след раздаването: deal-end по таймера; игра по време на раздаването е отказана', () => {
  const env = setup()
  start(env)
  const dealTimer = onlyTimer(env)
  eq(dealTimer.at, START + 1000)
  const player = cur(env)
  const command = { type: 'place', matchId: 'm1', playerId: player, roundNo: 1, turnSeq: 1, step: 0, tile: 27 }
  eq(submit(env, 'm1', player, command), { status: 'rejected', reason: 'deal-in-progress' })
  env.scheduler.advanceTo(START + 999)
  eq(info(env).revision, 1, 'nothing happens before the end of the deal')
  eq(S(env).timing!.kind, 'deal')
  env.scheduler.advanceTo(START + 1000)
  ok(dealTimer.fired, 'the deal timer fired')
  eq(info(env).revision, 2)
  const timing = S(env).timing as Loose
  eq([timing.kind, timing.startedAt, timing.deadlineAt], ['turn', START + 1000, START + 1000 + 15_000])
  eq(info(env).timer, { kind: 'turn-timeout', dueAt: START + 16_000 })
  eq(gameTimers(env).length, 1)
  const last = env.notes.at(-1) as Loose
  eq([last.kind, last.trigger, last.action, last.revision, last.prevRevision], ['match-updated', 'system', 'deal-end', 2, 1])
  eq(humanMove(env).status, 'accepted', 'the first human move after the deal')
})

// ── [3] Един таймер на мач ──────────────────────────────────────────────────

check('[3] един таймер на мач; без ненужно пресъздаване (теглене, връщане на друг); отказана команда не пипа срока; без таймер след края', () => {
  // Теглене в същия ход: докато играчът още трябва да тегли — срокът за теглене (общ, 30 s) и таймерът остават; допустима плочка → таймерът се прережда на пълното време за поставяне.
  let drawChecked = 0
  let rearmedChecked = 0
  for (let seed = 1; seed <= 200 && (drawChecked < 3 || rearmedChecked < 2); seed += 1) {
    const env = setup({ seed })
    start(env)
    endDeal(env)
    const found = driveUntil(env, 'm1', () => {
      const state = S(env)
      if (state.phase !== 'round-active' || state.timing!.kind !== 'turn' || state.control[cur(env)] !== 'human') return false
      const own = roundView(env, 'm1', cur(env)).own!
      return own.actions.moves.length === 0 && own.actions.draw !== null
    }, 200)
    if (!found) continue
    const timer = onlyTimer(env)
    const stats = env.rt.getStats()
    const before = S(env)
    eq(humanMove(env).status, 'accepted', 'a draw')
    const after = S(env)
    if (after.round.turnSeq !== before.round.turnSeq) continue
    if (computeDominoTurnOptions(after.round).kind !== 'draw') {
      // Допустима изтеглена плочка: започва пълното време за поставяне — дължимото действие е с нов срок, затова таймерът е прережден (един таймер на мач).
      if (rearmedChecked >= 2) continue
      rearmedChecked += 1
      ok(onlyTimer(env) !== timer, 'a playable tile re-arms the timer')
      eq(env.rt.getStats().timersArmed, stats.timersArmed + 1, 'exactly one new timer')
      eq((after.timing as Loose).deadlineAt, after.updatedAt + 15_000, 'the full placement time starts at the draw')
      ok(onlyTimer(env).at === (after.timing as Loose).deadlineAt, 'the timer is at the new deadline')
      eq(gameTimers(env).length, 1, 'still one timer per match')
      continue
    }
    if (drawChecked >= 3) continue
    drawChecked += 1
    ok(onlyTimer(env) === timer, 'the same timer object after a draw')
    eq(env.rt.getStats().timersArmed, stats.timersArmed, 'no timer was armed')
    eq(env.rt.getStats().timersKept, stats.timersKept + 1)
    eq((after.timing as Loose).deadlineAt, (before.timing as Loose).deadlineAt, 'the deadline did not move')
    // Отказана команда: без промяна на срока и таймера.
    const revision = info(env).revision
    for (const command of [{ type: 'place', matchId: 'm1', playerId: cur(env), roundNo: 1, turnSeq: 999, step: 0, tile: 1 }, { nonsense: true }, { type: 'leave', matchId: 'm1', playerId: 'zed' }]) {
      ok(submit(env, 'm1', String(command.playerId ?? cur(env)), command).status === 'rejected', 'refused')
    }
    ok(onlyTimer(env) === timer && timer.at === (after.timing as Loose).deadlineAt, 'a refused command does not restart or recreate the timer')
    eq(info(env).revision, revision, 'a refused command does not increase the revision')
    eq(env.rt.getStats().timersArmed, stats.timersArmed)
  }
  eq(drawChecked, 3, 'draw scenarios found (the draw continues)')
  eq(rearmedChecked, 2, 'draw scenarios found (a playable tile)')
  // Връщане на ДРУГ участник (не е неговият ход): дължимото действие е същото → таймерът остава.
  let resumeChecked = 0
  for (let seed = 1; seed <= 40 && resumeChecked < 3; seed += 1) {
    const env = setup({ seed })
    start(env, 'm1', 4)
    endDeal(env)
    const first = cur(env)
    toDue(env) // първият играч изпуска срока → ботът поема
    if (S(env).phase !== 'round-active' || S(env).control[first] !== 'bot' || cur(env) === first || S(env).control[cur(env)] !== 'human') continue
    const timer = onlyTimer(env)
    const armed = env.rt.getStats().timersArmed
    eq(submit(env, 'm1', first, resumeCmd(env, 'm1', first)).status, 'accepted')
    eq(S(env).control[first], 'human')
    ok(onlyTimer(env) === timer, 'resume of another seat keeps the timer')
    eq(env.rt.getStats().timersArmed, armed)
    resumeChecked += 1
  }
  eq(resumeChecked, 3)
  // Цял мач с тайм-аути: винаги точно един игрови таймер, след края — нито един.
  for (const n of [2, 4]) {
    const env = setup({ seed: 300 + n })
    start(env, 'm1', n, { targetScore: 20 })
    let steps = 0
    while (S(env).phase !== 'finished' && steps < 3000) {
      steps += 1
      const state = S(env)
      if (state.timing!.kind === 'turn' && state.control[cur(env)] === 'human' && steps % 7 !== 0) humanMove(env)
      else toDue(env)
      if (S(env).phase !== 'finished') {
        eq(env.rt.getStats().activeGameTimers, 1)
        eq(gameTimers(env).length, 1, 'one active game timer per match')
      }
    }
    eq(S(env).phase, 'finished')
    eq(env.rt.getStats().activeGameTimers, 0, 'no game timer after the end')
    eq(gameTimers(env).length, 0)
    eq(info(env).timer, null)
  }
})

// ── [4] Остарял callback ────────────────────────────────────────────────────

check('[4] остарял callback след отмяна: без промяна на състоянието, без случайност и стратегия, без нов и без отменен актуален таймер', () => {
  const env = setup()
  start(env)
  endDeal(env)
  const timeout = onlyTimer(env)
  eq(humanMove(env).status, 'accepted')
  ok(timeout.cancelled, 'the timeout was cancelled by the human move')
  const current = onlyTimer(env)
  const snapshot = (): Loose => ({ ...snapshotOf(env), random: env.random.calls, seed: env.seedSource.calls, seat: env.seatRandom.calls, strategy: env.strategyCalls.count, timers: gameTimers(env).map((timer) => timer.id), armed: env.rt.getStats().timersArmed, notes: env.notes.length })
  const before = snapshot()
  env.scheduler.fire(timeout)
  eq(snapshot(), before, 'the stale callback changed nothing')
  ok(!current.cancelled && onlyTimer(env) === current, 'the current timer is untouched')
  eq(env.rt.getStats().staleCallbacks, 1)
  // Остарял bot-act (връщане преди действието на бота): стратегията не се извиква.
  const env2 = setup({ seed: 3 })
  start(env2)
  endDeal(env2)
  const first = cur(env2)
  toDue(env2)
  ok(driveUntil(env2, 'm1', () => cur(env2) === first && S(env2).timing!.kind === 'turn' && (S(env2).timing as Loose).botActionAt !== null, 50), 'a bot turn')
  const botAct = onlyTimer(env2)
  eq(info(env2).timer.kind, 'bot-act')
  eq(submit(env2, 'm1', first, resumeCmd(env2, 'm1', first)).status, 'accepted')
  ok(botAct.cancelled)
  const strategy = env2.strategyCalls.count
  const before2 = { ...snapshotOf(env2), random: env2.random.calls }
  env2.scheduler.fire(botAct)
  eq({ ...snapshotOf(env2), random: env2.random.calls }, before2)
  eq(env2.strategyCalls.count, strategy, 'the stale bot-act did not run the strategy')
  eq(info(env2).timer.kind, 'turn-timeout')
})

// ── [5] Преждевременен callback ─────────────────────────────────────────────

check('[5] преждевременен callback: без преход, нов таймер за остатъка, дължимото действие се изпълнява точно веднъж', () => {
  const env = setup()
  start(env)
  endDeal(env)
  const timeout = onlyTimer(env)
  const deadline = timeout.at
  env.clock.value = deadline - 100
  env.scheduler.fire(timeout)
  eq(env.rt.getStats().prematureCallbacks, 1)
  eq(info(env).revision, 2, 'no transition before the deadline')
  const again = onlyTimer(env)
  ok(again !== timeout && again.at === deadline && again.delay === 100, 'a new timer for the remaining 100 ms')
  const player = cur(env)
  env.scheduler.advanceTo(deadline)
  eq(info(env).revision, 3, 'the timeout ran exactly once')
  eq(S(env).control[player], 'bot')
  eq(env.notes.filter((note) => (note as Loose).action === 'turn-timeout').length, 1)
})

// ── [6] Закъснял callback ───────────────────────────────────────────────────

check('[6] закъснял callback: реалното текущо време; човешки ход след срока е отказан, преди timeout да е изпълнен', () => {
  const env = setup({ seed: 5 })
  start(env)
  endDeal(env)
  const player = cur(env)
  const deadline = info(env).timer.dueAt
  const timeout = onlyTimer(env)
  env.clock.value = deadline + 10 // event loop закъснява: таймерът още не е изпълнен
  const command = cmdFor(env, 'm1', player)
  eq(submit(env, 'm1', player, command), { status: 'rejected', reason: 'turn-expired' }, 'a human move after the deadline is refused')
  ok(onlyTimer(env) === timeout, 'the refusal does not touch the timer')
  env.scheduler.turn()
  eq(S(env).control[player], 'bot')
  eq(S(env).updatedAt, deadline + 10, 'the late timeout runs with the real current time')
  // Закъснял bot-act.
  ok(driveUntil(env, 'm1', () => cur(env) === player && (S(env).timing as Loose)?.botActionAt != null, 50), 'the bot turn')
  const botActionAt = info(env).timer.dueAt
  env.clock.value = botActionAt + 5000
  env.scheduler.turn()
  eq(S(env).updatedAt, botActionAt + 5000)
  const timing = S(env).timing as Loose
  if (timing !== null && timing.kind === 'turn' && S(env).control[cur(env)] === 'human') eq(timing.deadlineAt, botActionAt + 5000 + 15_000, 'the next human turn counts from the late transition')
})

// ── [7] Системният часовник ─────────────────────────────────────────────────

check('[7] промяна на системния часовник: runtime не връща времето назад; продукционният часовник не зависи от корекции', () => {
  const env = setup()
  start(env)
  endDeal(env)
  env.clock.value += 500
  eq(humanMove(env).status, 'accepted')
  const t1 = S(env).updatedAt
  env.clock.value = t1 - 5000
  eq(humanMove(env).status, 'accepted')
  eq(S(env).updatedAt, t1, 'the clock moved back: the trusted time stays at the last value')
  eq(env.rt.getStats().clockRegressions, 1, 'the clock moved back once')
  for (const broken of [Number.NaN, Infinity, -1, 2 ** 51]) {
    env.clock.value = broken
    const revision = info(env).revision
    const regressions = env.rt.getStats().clockRegressions
    eq(humanMove(env).status, 'accepted', `a broken clock reading (${broken}) is not fatal: the trusted time stays valid`)
    eq(S(env).updatedAt, t1, 'the transition uses the last trusted time')
    eq(info(env).revision, revision + 1, 'exactly one transition')
    eq(env.rt.getStats().clockRegressions, regressions + 1, 'the broken reading is counted')
  }
  // Изтекъл срок не става отново валиден при връщане на часовника.
  const env2 = setup({ seed: 9 })
  start(env2)
  endDeal(env2)
  const player = cur(env2)
  const deadline = info(env2).timer.dueAt
  const command = cmdFor(env2, 'm1', player)
  env2.clock.value = deadline + 1
  eq(submit(env2, 'm1', player, command), { status: 'rejected', reason: 'turn-expired' })
  env2.clock.value = deadline - 1000
  eq(submit(env2, 'm1', player, command), { status: 'rejected', reason: 'turn-expired' }, 'the expired deadline stays expired after a clock correction')
  eq(applyDominoClientCommand(S(env2), command, { actorId: player, now: deadline - 1000 }).status, 'accepted', 'without the runtime guard the engine would accept it')
  // Продукционният монотонен часовник: котва от стенния часовник + монотонен брояч.
  let wall = 5_000_000
  let mono = 100
  const clock = createDominoMonotonicClock({ wallNow: () => wall, monotonicNow: () => mono })
  eq(clock.now(), 5_000_000)
  mono = 350.7
  eq(clock.now(), 5_000_250)
  wall = 0
  eq(clock.now(), 5_000_250, 'a wall clock correction backwards does not move the time')
  wall = 9_000_000_000_000
  eq(clock.now(), 5_000_250, 'nor forwards')
  mono = 1350.2
  eq(clock.now(), 5_001_250)
  const real = createDominoMonotonicClock()
  const a = real.now()
  const b = real.now()
  ok(b >= a && Math.abs(a - Date.now()) < 1000, 'the real clock is absolute and does not go back')
})

// ── [8] Монотонност между отказани команди ──────────────────────────────────

check('[8] монотонност между отказани команди: отказ при now = срока, следваща команда с по-ранно време не става допустима', () => {
  const env = setup({ seed: 11 })
  start(env)
  endDeal(env)
  const player = cur(env)
  const deadline = info(env).timer.dueAt
  const command = cmdFor(env, 'm1', player)
  env.clock.value = deadline // „15000“
  eq(submit(env, 'm1', player, command), { status: 'rejected', reason: 'turn-expired' })
  env.clock.value = deadline - 1 // „14999“
  eq(submit(env, 'm1', player, command), { status: 'rejected', reason: 'turn-expired' })
  eq(applyDominoClientCommand(S(env), command, { actorId: player, now: deadline - 1 }).status, 'accepted', 'the engine alone cannot detect it (updatedAt is older)')
  eq(info(env).revision, 2)
  // Отказаното време важи и за следващия срок: timeout с по-ранен часовник се изпълнява с времето на отказа.
  env.scheduler.fire(onlyTimer(env)) // таймерът на Node.js (монотонен) изтича, въпреки че стенният часовник е върнат
  eq(S(env).updatedAt, deadline, 'the timeout runs with the time of the refusal, not earlier')
})

// ── [9] Едновременни човешки команди ────────────────────────────────────────

check('[9] едновременни човешки команди: от две команди за един ход се приема точно първата (двата реда); чужд ред; повторение', () => {
  let scenarios = 0
  for (let seed = 1; seed <= 60 && scenarios < 4; seed += 1) {
    const results: Loose[] = []
    let skipped = false
    for (const order of [0, 1]) {
      const env = setup({ seed })
      start(env)
      endDeal(env)
      // Първият ход на рунд 1 е задължителната плочка: търси се по-късен ход с поне два позволени хода.
      driveUntil(env, 'm1', () => S(env).round.chain.tiles.length > 0 && S(env).control[cur(env)] === 'human' && roundView(env, 'm1', cur(env)).own!.actions.moves.length >= 2, 6)
      const player = cur(env)
      const view = roundView(env, 'm1', player)
      const moves = view.own!.actions.moves
      if (moves.length < 2) {
        skipped = true
        break
      }
      const asDecision = (move: Loose): Loose => (move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end })
      const commands = [commandOfDecision(view, asDecision(moves[0]), 'm1'), commandOfDecision(view, asDecision(moves[1]), 'm1')]
      const [first, second] = order === 0 ? commands : [commands[1]!, commands[0]!]
      const pre = S(env)
      const revision = info(env).revision
      const other = S(env).playerOrder.find((id) => id !== player)!
      eq(submit(env, 'm1', other, { ...first!, playerId: other }).status, 'rejected', 'another seat cannot act on this turn')
      eq(submit(env, 'm1', player, first).status, 'accepted')
      const second1 = submit(env, 'm1', player, second)
      ok(second1.status === 'rejected' && ['stale-command', 'duplicate-command'].includes(second1.reason), `the second command of the same turn is refused (${second1.reason})`)
      const repeat = submit(env, 'm1', player, first)
      ok(repeat.status === 'rejected', 'a repeated command is refused')
      const expected = applyDominoClientCommand(pre, first, { actorId: player, now: S(env).updatedAt })
      eq(expected.status, 'accepted')
      eq(S(env), (expected as Loose).state, 'the state is exactly the first command applied once')
      eq(info(env).revision, revision + 1, 'one revision for the accepted command')
      results.push(S(env))
    }
    if (skipped) continue
    ok(JSON.stringify(results[0]) !== JSON.stringify(results[1]), 'the two orders lead to different (each consistent) states')
    scenarios += 1
  }
  eq(scenarios, 4)
})

// ── [10] Човешки ход срещу timeout ──────────────────────────────────────────

check('[10] човешки ход срещу timeout (двата реда): точно едно от двете; ревизии, таймери и събития', () => {
  // (а) Ходът е преди срока; остарелият timeout не прави нищо.
  const a = setup({ seed: 21 })
  start(a)
  endDeal(a)
  const playerA = cur(a)
  const timeoutA = onlyTimer(a)
  a.clock.value = timeoutA.at - 1
  eq(humanMove(a).status, 'accepted')
  eq(info(a).revision, 3)
  ok(timeoutA.cancelled)
  a.scheduler.fire(timeoutA)
  eq(info(a).revision, 3)
  eq(S(a).control[playerA], 'human', 'the player keeps the seat')
  eq(gameTimers(a).length, 1)
  ok(a.notes.every((note) => (note as Loose).action !== 'turn-timeout'))
  // (б) Срокът е изпълнен първи; ходът на човека вече е отказан.
  const b = setup({ seed: 21 })
  start(b)
  endDeal(b)
  const playerB = cur(b)
  const command = cmdFor(b, 'm1', playerB)
  toDue(b)
  eq(info(b).revision, 3)
  eq(S(b).control[playerB], 'bot')
  const reason = submit(b, 'm1', playerB, command).reason
  ok(['bot-controlled', 'stale-command', 'not-your-turn'].includes(reason), `the late human move is refused (${reason})`)
  eq(info(b).revision, 3)
  const events = b.rt.getDelivery('m1', null)!.events.map((event) => event.type)
  ok(events.includes('turn-expired') && events.includes('control-changed'), 'the timeout events are in the public delivery')
  eq(gameTimers(b).length, 1)
})

// ── [11] Връщане срещу bot-act ──────────────────────────────────────────────

function toBotTurn(env: Env, players = 2): string | null {
  start(env, 'm1', players)
  endDeal(env)
  const first = cur(env)
  toDue(env)
  return driveUntil(env, 'm1', () => S(env).phase === 'round-active' && cur(env) === first && (S(env).timing as Loose).botActionAt !== null, 60) ? first : null
}

check('[11] връщане срещу bot-act (двата реда): без двоен ход, без нов срок, остарелият bot-act е без ефект', () => {
  let scenarios = 0
  for (let seed = 1; seed <= 40 && scenarios < 3; seed += 1) {
    const a = setup({ seed })
    const playerA = toBotTurn(a)
    if (playerA === null) continue
    // (а) Връщане преди действието на бота.
    const deadline = (S(a).timing as Loose).deadlineAt
    const botAct = onlyTimer(a)
    const strategy = a.strategyCalls.count
    const revision = info(a).revision
    eq(submit(a, 'm1', playerA, resumeCmd(a, 'm1', playerA)).status, 'accepted')
    eq(info(a).revision, revision + 1)
    eq(S(a).control[playerA], 'human')
    eq((S(a).timing as Loose).deadlineAt, deadline, 'no new human deadline')
    eq((S(a).timing as Loose).botActionAt, null)
    eq(info(a).timer, { kind: 'turn-timeout', dueAt: deadline })
    a.scheduler.fire(botAct)
    eq(a.strategyCalls.count, strategy, 'the bot did not act')
    eq(info(a).revision, revision + 1)
    eq(humanMove(a, 'm1', playerA).status, 'accepted', 'the human plays the turn')
    // (б) Действието на бота е първо; връщането е след него.
    const b = setup({ seed })
    const playerB = toBotTurn(b)!
    const revisionB = info(b).revision
    toDue(b)
    ok(b.strategyCalls.count > 0)
    eq(info(b).revision, revisionB + 1, 'one atomic bot turn = one revision')
    ok(cur(b) !== playerB || S(b).phase !== 'round-active', 'the bot turn was completed')
    const timer = S(b).phase === 'finished' ? null : onlyTimer(b)
    const result = submit(b, 'm1', playerB, resumeCmd(b, 'm1', playerB))
    if (S(b).phase === 'finished') eq(result.reason, 'match-finished')
    else {
      eq(result.status, 'accepted')
      eq(S(b).control[playerB], 'human')
      if (cur(b) !== playerB) ok(onlyTimer(b) === timer, 'resume outside the own turn keeps the timer')
    }
    scenarios += 1
  }
  eq(scenarios, 3)
})

// ── [12] Напускане срещу timeout и bot-act ──────────────────────────────────

check('[12] напускане срещу timeout и срещу bot-act (двата реда): ботът действа точно веднъж; таймерът не се пресъздава без нужда', () => {
  // Напускане срещу timeout.
  const a = setup({ seed: 31 })
  start(a, 'm1', 4)
  endDeal(a)
  const leaverA = cur(a)
  const timeoutA = onlyTimer(a)
  a.clock.value = timeoutA.at - 1
  eq(submit(a, 'm1', leaverA, leaveCmd('m1', leaverA)).status, 'accepted')
  eq([S(a).statuses[leaverA], S(a).control[leaverA]], ['leaving', 'bot'])
  ok(timeoutA.cancelled)
  eq(info(a).timer.kind, 'bot-act')
  a.scheduler.fire(timeoutA)
  eq(info(a).timer.kind, 'bot-act', 'the stale timeout did nothing')
  const strategyA = a.strategyCalls.count
  toDue(a)
  ok(a.strategyCalls.count > strategyA && cur(a) !== leaverA, 'the bot completed the turn of the leaver once')
  const b = setup({ seed: 31 })
  start(b, 'm1', 4)
  endDeal(b)
  const leaverB = cur(b)
  toDue(b)
  eq(S(b).control[leaverB], 'bot')
  const strategyB = b.strategyCalls.count
  const timerB = onlyTimer(b)
  eq(submit(b, 'm1', leaverB, leaveCmd('m1', leaverB)).status, 'accepted')
  eq(S(b).statuses[leaverB], 'leaving')
  eq(b.strategyCalls.count, strategyB, 'leaving after the timeout does not make the bot act again')
  ok(onlyTimer(b) === timerB, 'the due action of another seat is unchanged')
  // Напускане срещу bot-act.
  let checked = 0
  for (let seed = 1; seed <= 40 && checked < 2; seed += 1) {
    const c = setup({ seed })
    const player = toBotTurn(c, 4)
    if (player === null) continue
    const botAct = onlyTimer(c)
    const kept = c.rt.getStats().timersKept
    eq(submit(c, 'm1', player, leaveCmd('m1', player)).status, 'accepted')
    ok(onlyTimer(c) === botAct, 'leaving of a replaced player keeps the bot deadline and the timer')
    eq(c.rt.getStats().timersKept, kept + 1)
    const strategy = c.strategyCalls.count
    toDue(c)
    ok(c.strategyCalls.count > strategy, 'the bot acted at its deadline')
    const d = setup({ seed })
    const playerD = toBotTurn(d, 4)!
    toDue(d)
    const strategyD = d.strategyCalls.count
    const revision = info(d).revision
    eq(submit(d, 'm1', playerD, leaveCmd('m1', playerD)).status, 'accepted')
    eq(info(d).revision, revision + 1)
    eq(d.strategyCalls.count, strategyD)
    checked += 1
  }
  eq(checked, 2)
})

// ── [13] Напускане срещу финализиране ───────────────────────────────────────

check('[13] напускане срещу финализиране (двата реда): точно един победител и едно финализиране', () => {
  // (а) Напускането приключва мача (последен останал).
  const a = setup({ seed: 41 })
  start(a)
  endDeal(a)
  const [first, second] = S(a).playerOrder as [string, string]
  const timer = onlyTimer(a)
  eq(submit(a, 'm1', second, leaveCmd('m1', second)).status, 'accepted')
  eq(S(a).phase, 'finished')
  eq(a.rt.getMatchResult('m1'), { winnerId: first, reason: 'last-remaining', winnerControlledByBot: false })
  ok(timer.cancelled && info(a).timer === null)
  a.scheduler.fire(timer)
  eq(a.notes.filter((note) => note.kind === 'match-finished').length, 1)
  eq(submit(a, 'm1', first, { type: 'place', matchId: 'm1', playerId: first, roundNo: 1, turnSeq: 1, step: 0, tile: 0 }).reason, 'match-finished')
  eq(submit(a, 'm1', first, leaveCmd('m1', first)).reason, 'match-finished')
  // (б) Мачът приключва с ход (цел 1), напускането е след това.
  let checked = 0
  for (let seed = 1; seed <= 30 && checked < 3; seed += 1) {
    const b = setup({ seed })
    start(b, 'm1', 2, { targetScore: 1 })
    while (S(b).phase !== 'finished') step(b)
    const result = b.rt.getMatchResult('m1')!
    if (result.reason !== 'target') continue
    const loser = S(b).playerOrder.find((id) => id !== result.winnerId)!
    const revision = info(b).revision
    eq(submit(b, 'm1', loser, leaveCmd('m1', loser)).reason, 'match-finished')
    eq(info(b).revision, revision)
    eq(b.rt.getMatchResult('m1'), result)
    eq(b.notes.filter((note) => note.kind === 'match-finished').length, 1)
    checked += 1
  }
  eq(checked, 3)
})

// ── [14] Отложено връщане срещу финализиране ────────────────────────────────

check('[14] отложено връщане срещу финализиране (двата реда): ботът довършва хода, победата е чрез бот, резултатът не се променя', () => {
  let found = 0
  for (let seed = 1; seed <= 400 && found < 2; seed += 1) {
    const probe = setup({ seed })
    start(probe, 'm1', 2, { targetScore: 1 })
    endDeal(probe)
    const player = cur(probe)
    toDue(probe)
    const condition = (env: Env): boolean => {
      const state = S(env)
      if (state.phase !== 'round-active' || cur(env) !== player || (state.timing as Loose)?.botActionAt == null) return false
      const hand = state.round.hands[player]!
      return hand.length === 1 && listLegalDominoMoves(hand, state.round.chain).length > 0
    }
    if (!driveUntil(probe, 'm1', () => condition(probe) || S(probe).phase !== 'round-active' || S(probe).roundNo > 1, 200) || !condition(probe)) continue
    // (а) Закъснял bot-act; връщането идва след човешкия срок → отложено; ботът печели при довършването.
    const a = setup({ seed })
    start(a, 'm1', 2, { targetScore: 1 })
    endDeal(a)
    toDue(a)
    ok(driveUntil(a, 'm1', () => condition(a), 200), 'the same scenario')
    const deadline = (S(a).timing as Loose).deadlineAt
    const botAct = onlyTimer(a)
    a.clock.value = deadline + 5
    eq(submit(a, 'm1', player, resumeCmd(a, 'm1', player)).status, 'accepted')
    eq((S(a).timing as Loose).resumeRequestedAt, deadline + 5)
    eq(S(a).control[player], 'bot', 'the deferred resume keeps the bot')
    ok(onlyTimer(a) === botAct, 'the bot deadline is unchanged (the timer is kept)')
    eq(a.rt.getDelivery('m1', null)!.events.map((event) => event.type), ['resume-deferred'])
    a.scheduler.turn()
    eq(S(a).phase, 'finished')
    eq(a.rt.getMatchResult('m1'), { winnerId: player, reason: 'target', winnerControlledByBot: true })
    eq(S(a).control[player], 'bot', 'the control stays as at the finalization')
    eq(a.notes.filter((note) => note.kind === 'match-finished').length, 1)
    eq(submit(a, 'm1', player, resumeCmd(a, 'm1', player)).reason, 'match-finished')
    // (б) bot-act е първи (навреме), връщането — след края.
    const b = setup({ seed })
    start(b, 'm1', 2, { targetScore: 1 })
    endDeal(b)
    toDue(b)
    ok(driveUntil(b, 'm1', () => condition(b), 200))
    toDue(b)
    eq(b.rt.getMatchResult('m1'), { winnerId: player, reason: 'target', winnerControlledByBot: true })
    const revision = info(b).revision
    eq(submit(b, 'm1', player, resumeCmd(b, 'm1', player)).reason, 'match-finished')
    eq(info(b).revision, revision)
    eq(b.rt.getMatchResult('m1')!.winnerControlledByBot, true, 'not recomputed after the end')
    found += 1
  }
  eq(found, 2, 'deferred-resume finalization scenarios found')
})

// ── [15] Повторен старт на рунд ─────────────────────────────────────────────

check('[15] повторен старт на рунд: start-next-round по таймера точно веднъж; остарелият callback и клиентският опит са без ефект', () => {
  const env = setup({ seed: 51 })
  start(env, 'm1', 2, { targetScore: 1000 })
  ok(driveUntil(env, 'm1', () => S(env).phase === 'round-pause'), 'the pause')
  const pause = onlyTimer(env)
  eq(info(env).timer.kind, 'start-next-round')
  eq(pause.at, (S(env).timing as Loose).endsAt)
  const command = getDominoNextDueAction(S(env))!.command
  eq(submit(env, 'm1', S(env).playerOrder[0]!, command), { status: 'rejected', reason: 'malformed-command' }, 'a client cannot start the next round')
  const draws = env.random.calls
  env.scheduler.advanceTo(pause.at - 1)
  eq(S(env).roundNo, 1)
  env.scheduler.advanceTo(pause.at)
  eq([S(env).roundNo, S(env).phase, S(env).timing!.kind], [2, 'round-active', 'deal'])
  ok(env.random.calls > draws, 'the new deal used the random source once')
  const after = { ...snapshotOf(env), draws: env.random.calls }
  env.scheduler.fire(pause)
  eq({ ...snapshotOf(env), draws: env.random.calls }, after, 'the stale start-next-round changed nothing and drew nothing')
  eq(env.notes.filter((note) => (note as Loose).action === 'start-next-round').length, 1)
})

// ── [16] Точно едно финализиране ────────────────────────────────────────────

check('[16] точно едно финализиране и неизменяем краен резултат (30 мача с timeout, бот, напускане)', () => {
  const reasons = new Set<string>()
  for (let seed = 1; seed <= 30; seed += 1) {
    const env = setup({ seed: 600 + seed })
    const players = seed % 2 === 0 ? 4 : 2
    start(env, 'm1', players, { targetScore: 15 })
    let steps = 0
    while (S(env).phase !== 'finished' && steps < 4000) {
      steps += 1
      const state = S(env)
      if (steps % 97 === 0) {
        const active = state.playerOrder.filter((id) => state.statuses[id] === 'active')
        submit(env, 'm1', active[0]!, leaveCmd('m1', active[0]!))
      } else if (steps % 3 === 0 && state.playerOrder.some((id) => state.statuses[id] === 'active' && state.control[id] === 'bot')) {
        const back = state.playerOrder.find((id) => state.statuses[id] === 'active' && state.control[id] === 'bot')!
        submit(env, 'm1', back, resumeCmd(env, 'm1', back))
      } else if (state.timing!.kind === 'turn' && state.control[cur(env)] === 'human' && steps % 5 !== 0) humanMove(env)
      else toDue(env)
    }
    eq(S(env).phase, 'finished')
    const finished = env.notes.filter((note) => note.kind === 'match-finished') as Loose[]
    eq(finished.length, 1, 'exactly one finish notification')
    const result = env.rt.getMatchResult('m1')!
    eq(finished[0].result, result)
    eq(S(env).result, { ...result })
    reasons.add(`${result.reason}:${result.winnerControlledByBot}`)
    ok(Object.isFrozen(result), 'the result is frozen')
    assert.throws(() => { (result as Loose).winnerControlledByBot = !result.winnerControlledByBot })
    assertions += 1
    eq(env.rt.getMatchResult('m1'), result)
    const publicEvents = env.rt.getDelivery('m1', null)!.events.filter((event) => event.type === 'match-finished')
    eq(publicEvents.length, 1, 'the final event of the finishing transition')
    for (const player of S(env).playerOrder) {
      for (const command of [leaveCmd('m1', player), resumeCmd(env, 'm1', player), { type: 'place', matchId: 'm1', playerId: player, roundNo: 1, turnSeq: 1, step: 0, tile: 0 }]) eq(submit(env, 'm1', player, command).reason, 'match-finished')
    }
    env.scheduler.advanceBy(120_000)
    eq(info(env).timer, null)
    eq(env.notes.filter((note) => note.kind === 'match-finished').length, 1)
    eq(env.rt.getMatchResult('m1'), result)
  }
  ok(reasons.size >= 2, `several kinds of results: ${[...reasons].join(', ')}`)
})

// ── [17] Подправени команди и идентичности ──────────────────────────────────

check('[17] подправени команди и идентичности: actorId от сесията, matchId, системни команди, полета за време/стратегия/управление, враждебни обекти', () => {
  const env = setup({ seed: 61 })
  start(env, 'm1')
  start(env, 'm2')
  endDeal(env, 'm1')
  const player = cur(env, 'm1')
  const other = S(env, 'm1').playerOrder.find((id) => id !== player)!
  const good = cmdFor(env, 'm1', player)
  const revision = info(env, 'm1').revision
  const revision2 = info(env, 'm2').revision
  const refused = (matchId: unknown, actor: unknown, command: unknown): string => {
    const result = env.rt.submitClientCommand(matchId, actor, command)
    env.scheduler.runImmediates()
    eq(result.status, 'rejected')
    eq(Object.keys(result).sort(), ['reason', 'status'], 'only the reason, no message, error or state')
    return (result as Loose).reason
  }
  eq(refused('m1', other, good), 'actor-mismatch', 'the payload playerId is not an identity')
  eq(refused('m2', player, good), 'wrong-match', 'a command for m1 routed to m2')
  eq(refused('m1', player, { ...good, matchId: 'm2' }), 'wrong-match')
  eq(refused('nope', player, good), 'unknown-match')
  for (const actor of ['', ' ', 'x'.repeat(129), 7, null, undefined, {}, ['ann']]) eq(refused('m1', actor, good), 'invalid-request')
  for (const matchId of ['', 5, null, {}]) eq(refused(matchId, player, good), 'invalid-request')
  for (const extra of [{ now: 1 }, { botStrategy: 'x' }, { random: 1 }, { seedSource: 1 }, { control: 'human' }, { controlEpoch: 0 }, { revision: 99 }, { trusted: true }]) eq(refused('m1', player, { ...good, ...extra }), 'malformed-command')
  for (const command of [getDominoNextDueAction(S(env, 'm1'))!.command, { type: 'bot-act', matchId: 'm1' }, { type: 'deal-end', matchId: 'm1', roundNo: 1 }, { type: 'start-next-round', matchId: 'm1', roundNo: 1, turnSeq: 1 }]) eq(refused('m1', player, command), 'malformed-command')
  const throwing = new Proxy({}, { get: () => { throw new Error('boom') }, ownKeys: () => { throw new Error('boom') } })
  for (const command of [null, 5, 'place', [], throwing, Object.create(good), JSON.stringify(good)]) eq(refused('m1', player, command), 'malformed-command')
  eq(info(env, 'm1').revision, revision, 'nothing changed')
  eq(info(env, 'm2').revision, revision2)
  eq(submit(env, 'm1', player, good).status, 'accepted', 'the honest command still works')
  // Командата не може да избере стратегия или време: изкуствени полета в leave/resume също са отказани.
  eq(refused('m1', other, { ...leaveCmd('m1', other), now: 0 }), 'malformed-command')
  eq(refused('m1', other, { ...resumeCmd(env, 'm1', other), botStrategy: 'smart' }), 'malformed-command')
  // Продукционният runtime не изнася вътрешни функции.
  eq(Object.keys(runtimeApi).sort(), ['DOMINO_RUNTIME_DEFAULT_LIMITS', 'DOMINO_RUNTIME_LIMIT_BOUNDS', 'DominoRuntimeError', 'createDominoMonotonicClock', 'createDominoRuntime'])
  const product = createDominoRuntime({ onNotification: () => undefined })
  for (const name of ['transact', 'onTimer', 'matches', 'state', 'clock', 'scheduler', 'random', 'botStrategy']) ok(!(name in product), `no ${name} on the runtime object`)
  product.stop()
})

// ── [18] Грешки в получателя и стратегията ──────────────────────────────────

check('[18] грешки в получателя на уведомленията и в стратегията: преходът остава приет, не се повтаря, таймерът е планиран', () => {
  let calls = 0
  const env = setup({ seed: 71, listener: () => { calls += 1; throw new Error('listener failure') } })
  start(env)
  endDeal(env)
  eq(info(env).revision, 2)
  eq(humanMove(env).status, 'accepted')
  eq(info(env).revision, 3, 'the revision grew once')
  eq(gameTimers(env).length, 1)
  eq(env.rt.getStats().notificationErrors, calls)
  eq(env.rt.getStats().notifications, calls)
  // Резултатът при неуспешно предаване не се освобождава автоматично.
  submit(env, 'm1', cur(env), leaveCmd('m1', cur(env)))
  eq(S(env).phase, 'finished')
  eq(info(env).releaseScheduled, false, 'an undelivered result is kept')
  env.scheduler.advanceBy(RETENTION * 2)
  const kept = env.rt.getMatchResult('m1')
  ok(kept !== null)
  // Непотвърден резултат не се освобождава и изрично; само след потвърждение.
  eq(env.rt.releaseMatch('m1'), false, 'an unconfirmed result cannot be released')
  ok(env.rt.getMatchResult('m1') === kept && info(env).resultDelivery === 'failed', 'the result is unchanged and still undelivered')
  const finished = env.notes.find((note) => note.kind === 'match-finished') as Loose
  eq(env.rt.acknowledgeMatchResult('m1', finished.instance, finished.revision), { status: 'confirmed' })
  ok(env.rt.releaseMatch('m1'), 'released after the acknowledgement')
  // Стратегия, която хвърля: резервният ход на двигателя; мачът продължава.
  const faulty = setup({ seed: 72, botStrategy: () => { throw new Error('strategy failure') } })
  start(faulty)
  endDeal(faulty)
  const player = cur(faulty)
  toDue(faulty)
  eq(S(faulty).control[player], 'bot')
  eq(info(faulty).lifecycle, 'active')
  ok(faulty.strategyCalls.count > 0)
})

// ── [19] Повторно влизане ───────────────────────────────────────────────────

check('[19] повторно влизане: listener и стратегия не могат да влязат в обработката; таймер, задействан по време на уведомяване, се отлага', () => {
  const seen: Loose[] = []
  let mode: 'submit' | 'start' | 'advance' | 'off' = 'off'
  const env = setup({
    seed: 81,
    listener: (notification, self) => {
      if (notification.kind !== 'match-updated' || mode === 'off') return
      const current = mode
      mode = 'off'
      if (current === 'submit') seen.push(self.rt.submitClientCommand('m1', cur(self), cmdFor(self, 'm1', cur(self))))
      if (current === 'start') seen.push(self.rt.startMatch({ matchId: 'mX', playerIds: ['ann', 'bob'] }))
      if (current === 'advance') {
        const delivery = self.rt.getDelivery('m1', null)
        seen.push(delivery !== null ? 'read-ok' : 'read-failed')
        // Callback на игровия таймер, задействан по време на уведомяването (моделира извикване от listener-а).
        self.clock.value += 60_000
        self.scheduler.fire(gameTimers(self)[0]!)
        seen.push(self.rt.getStats().deferredCallbacks)
      }
    },
  })
  start(env)
  endDeal(env)
  mode = 'submit'
  eq(humanMove(env).status, 'accepted')
  eq(seen.shift(), { status: 'rejected', reason: 'runtime-busy' })
  mode = 'start'
  eq(humanMove(env).status, 'accepted')
  eq(seen.shift(), { status: 'rejected', reason: 'runtime-busy' })
  ok(env.rt.getMatchInfo('mX') === null)
  const revision = info(env).revision
  mode = 'advance'
  eq(humanMove(env).status, 'accepted')
  eq(seen.shift(), 'read-ok', 'reading the delivery from a listener is allowed')
  ok((seen.shift() as number) >= 1, 'the timer fired during the notification was deferred')
  eq(info(env).revision, revision + 1, 'the deferred timer has not run inside the notification')
  env.scheduler.advanceBy(0)
  ok(info(env).revision >= revision + 2, 'the deferred action ran afterwards')
  eq(gameTimers(env).length, S(env).phase === 'finished' ? 0 : 1)
  ok(env.rt.getStats().busyRejections >= 2)
  // Стратегия, която вика runtime.
  let inner: Loose = null
  const holder: { env?: Env } = {}
  const strat = setup({ seed: 82, botStrategy: (view) => { inner ??= holder.env!.rt.submitClientCommand('m1', 'ann', { type: 'leave', matchId: 'm1', playerId: 'ann' }); return chooseDominoBotDecision(view) } })
  holder.env = strat
  start(strat)
  endDeal(strat)
  toDue(strat)
  eq(inner, { status: 'rejected', reason: 'runtime-busy' })
  eq(S(strat).statuses.ann, 'active')
})

// ── [20] Претоварване ───────────────────────────────────────────────────────

check('[20] претоварване: бюджет на мач и общ бюджет за цикъл; системните срокове не се губят и не гладуват; без busy loop', () => {
  const env = setup({ seed: 91, limits: { maxClientCommandsPerMatchPerTurn: 4, maxClientCommandsPerActorPerTurn: 10, maxClientCommandsPerTurn: 10, maxSystemActionsPerTurn: 5 } })
  for (const id of ['m1', 'm2', 'm3', 'm4']) start(env, id)
  for (const id of ['m1', 'm2', 'm3', 'm4']) endDeal(env, id)
  const garbage = (id: string): Obj => ({ type: 'place', matchId: id, playerId: 'ann', roundNo: 1, turnSeq: 99, step: 0, tile: 3 })
  // Един цикъл (без setImmediate): m1 изчерпва своите 4; m2 — 4; m3 — оставащите 2 от общите 10; m4 — нищо.
  const counts: Record<string, Record<string, number>> = {}
  for (const id of ['m1', 'm2', 'm3', 'm4']) {
    counts[id] = {}
    for (let index = 0; index < 20; index += 1) {
      const result: Loose = env.rt.submitClientCommand(id, 'ann', garbage(id))
      const key = result.reason === 'overloaded' ? 'overloaded' : 'processed'
      counts[id]![key] = (counts[id]![key] ?? 0) + 1
    }
  }
  eq(counts, { m1: { processed: 4, overloaded: 16 }, m2: { processed: 4, overloaded: 16 }, m3: { processed: 2, overloaded: 18 }, m4: { overloaded: 20 } })
  eq(env.rt.getStats().maxTurnClientLoad, 10)
  // Новият цикъл подновява бюджета; честните команди минават.
  env.scheduler.runImmediates()
  eq(env.rt.submitClientCommand('m4', cur(env, 'm4'), cmdFor(env, 'm4', cur(env, 'm4'))).status, 'accepted')
  // Наводнение от команди не спира системния срок на същия мач.
  const deadline = info(env, 'm1').timer.dueAt
  const flooded = cur(env, 'm1')
  for (let turn = 0; turn < 50; turn += 1) {
    for (let index = 0; index < 30; index += 1) env.rt.submitClientCommand('m1', 'ann', garbage('m1'))
    env.scheduler.advanceBy(Math.ceil((deadline - env.clock.value) / (50 - turn)))
  }
  env.scheduler.advanceTo(deadline)
  eq(S(env, 'm1').control[flooded], 'bot', 'the timeout ran despite the flood')
  // Едновременно изтичащи срокове: 20 мача, бюджет 5 системни действия за цикъл → отлагане, без загуба, без двойно изпълнение.
  const peak = setup({ seed: 92, limits: { maxSystemActionsPerTurn: 5 } })
  const ids = Array.from({ length: 20 }, (_, index) => `p${index}`)
  for (const id of ids) start(peak, id, 4)
  const dueAt = info(peak, 'p0').timer.dueAt
  ok(ids.every((id) => info(peak, id).timer.dueAt === dueAt), 'all deadlines expire together')
  peak.clock.value = dueAt
  const firstTurn = peak.scheduler.turn()
  eq(firstTurn, 20, 'all 20 callbacks fired in one loop cycle')
  eq(ids.filter((id) => info(peak, id).revision === 2).length, 5, 'only the system budget ran in that cycle')
  eq(peak.rt.getStats().deferredCallbacks, 15)
  const turns = peak.scheduler.advanceTo(dueAt)
  ok(turns <= 4, `the rest ran in the next cycles (${turns})`)
  eq(ids.map((id) => info(peak, id).revision), ids.map(() => 2), 'every deal-end ran exactly once')
  eq(peak.rt.getStats().maxTurnSystemLoad, 5)
  eq(peak.rt.getStats().activeGameTimers, 20)
  eq(gameTimers(peak).length, 20, 'one timer per match after the deferrals')
})

// ── [21] Независимост и fail-closed ─────────────────────────────────────────

check('[21] независимост между мачовете: товар и повреда в един мач не засягат другите; fail-closed за засегнатия', () => {
  const env = setup({ seed: 101 })
  start(env, 'm1', 2, { targetScore: 1000 })
  start(env, 'm2', 2, { targetScore: 1000 })
  start(env, 'm3', 4, { targetScore: 1000 })
  for (const id of ['m1', 'm2', 'm3']) endDeal(env, id)
  // m2 стига до паузата; m1 и m3 са в ход.
  ok(driveUntil(env, 'm2', () => S(env, 'm2').phase === 'round-pause'), 'm2 in the pause')
  const before = { m1: snapshotOf(env, 'm1'), m3: snapshotOf(env, 'm3') }
  const dueBefore = { m1: info(env, 'm1').timer.dueAt as number, m3: info(env, 'm3').timer.dueAt as number }
  // Източникът на разбъркването връща невалидна стойност при следващото теглене → двигателят хвърля при start-next-round на m2.
  env.random.failNext = true
  const pauseEnd = info(env, 'm2').timer.dueAt
  env.clock.value = pauseEnd
  env.scheduler.turn()
  eq(info(env, 'm2').lifecycle, 'faulted')
  eq(info(env, 'm2').faultCode, 'invalid-input')
  eq(info(env, 'm2').timer, null, 'the faulted match has no timer')
  eq(env.notes.filter((note) => note.kind === 'match-faulted').map((note) => note.matchId), ['m2'])
  eq(S(env, 'm2').phase, 'round-pause', 'the last valid state is kept (no cancellation, no compensation)')
  eq(env.rt.submitClientCommand('m2', 'ann', leaveCmd('m2', 'ann')), { status: 'rejected', reason: 'match-unavailable' })
  eq(env.rt.getDelivery('m2', null), null)
  eq(env.rt.releaseMatch('m2'), true, 'a faulted match is released explicitly (Stage 4: quarantine)')
  // Останалите мачове: в цикъла на повредата е изпълнен най-много собственият им изтекъл срок (точно един преход), иначе — без промяна.
  for (const id of ['m1', 'm3'] as const) {
    eq(info(env, id).lifecycle, 'active')
    if (dueBefore[id] > pauseEnd) {
      eq(snapshotOf(env, id), before[id], `${id}: unchanged by the fault of m2`)
      eq(info(env, id).timer.dueAt, dueBefore[id], `${id}: its deadline is kept`)
    } else eq(info(env, id).revision, before[id].revision + 1, `${id}: only its own expired deadline ran`)
    ok(info(env, id).timer !== null, `${id}: still has a deadline`)
  }
  for (let index = 0; index < 30; index += 1) {
    for (const id of ['m1', 'm3']) if (S(env, id).phase !== 'finished') step(env, id)
  }
  eq([info(env, 'm1').lifecycle, info(env, 'm3').lifecycle], ['active', 'active'])
  eq(env.rt.getStats().faults, 1)
  // Командите на един мач не променят друг (без движение на часовника — сроковете на m3 не могат да изтекат междувременно).
  const snapshot3 = snapshotOf(env, 'm3')
  for (let index = 0; index < 10; index += 1) {
    const state = S(env, 'm1')
    if (state.phase !== 'round-active' || state.timing?.kind !== 'turn' || state.control[state.round.currentPlayerId!] !== 'human') break
    eq(humanMove(env, 'm1').status, 'accepted')
  }
  const leaver = S(env, 'm1').playerOrder.find((id) => S(env, 'm1').statuses[id] === 'active')!
  const revision1 = info(env, 'm1').revision
  eq(submit(env, 'm1', leaver, leaveCmd('m1', leaver)).status, 'accepted')
  eq(info(env, 'm1').revision, revision1 + 1)
  eq(snapshotOf(env, 'm3'), snapshot3, 'the commands of m1 do not touch m3')
})

// ── [22] Защитени изгледи ───────────────────────────────────────────────────

check('[22] защитени изгледи: кеш само за ревизията, един общ изглед за наблюдателите (R5), без скрити данни, неизменяеми', () => {
  const env = setup({ seed: 111 })
  start(env, 'm1', 4)
  endDeal(env)
  const built = env.rt.getStats().viewsBuilt
  const player = cur(env)
  const own1 = env.rt.getDelivery('m1', player)!
  const own2 = env.rt.getDelivery('m1', player)!
  ok(own1 === own2, 'several connections of one profile share the same view')
  eq(env.rt.getStats().viewsBuilt, built + 1, 'the participant view was built once')
  // R5: 50 наблюдатели → един и същ обект, без изграждане (публичният изглед е подготвен при прехода).
  const observers = Array.from({ length: 50 }, (_, index) => env.rt.getDelivery('m1', `watcher-${index}`)!)
  ok(observers.every((delivery) => delivery === observers[0]), 'one public view for all observers')
  ok(env.rt.getDelivery('m1', null) === observers[0] && env.rt.getDelivery('m1', 42) === observers[0] && env.rt.getDelivery('m1', '__proto__') === observers[0])
  eq(env.rt.getStats().viewsBuilt, built + 1, 'no view was built for the observers')
  eq(observers[0]!.view, createDominoMatchView(S(env), null))
  eq(observers[0]!.audience, 'public')
  eq(own1.view, createDominoMatchView(S(env), player))
  eq([own1.revision, own1.prevRevision], [2, 1])
  ok(info(env).cachedDeliveries <= 5, 'the cache is bounded by the participants + 1')
  // Неизменяемост.
  ok(Object.isFrozen(own1) && Object.isFrozen(own1.view) && Object.isFrozen(own1.view.round) && Object.isFrozen(own1.events))
  assert.throws(() => { (observers[0]!.view as Loose).phase = 'finished' })
  assert.throws(() => { (own1.view.round.own!.hand as Loose).push(1) })
  assertions += 2
  eq(env.rt.getDelivery('m1', 'watcher-x')!.view.phase, 'round-active')
  // Нова ревизия → нови обекти; старите остават непроменени.
  const oldPublic = observers[0]!
  const oldJson = JSON.stringify(oldPublic)
  eq(humanMove(env).status, 'accepted')
  const fresh = env.rt.getDelivery('m1', null)!
  ok(fresh !== oldPublic && fresh.revision === 3 && fresh.prevRevision === 2)
  eq(JSON.stringify(oldPublic), oldJson)
  // Напуснал участник получава общия публичен изглед.
  const leaver = S(env).playerOrder.find((id) => id !== cur(env))!
  eq(submit(env, 'm1', leaver, leaveCmd('m1', leaver)).status, 'accepted')
  const publicNow = env.rt.getDelivery('m1', null)!
  ok(env.rt.getDelivery('m1', leaver) === publicNow, 'the departed participant shares the public view')
  eq(createDominoMatchView(S(env), leaver), createDominoMatchView(S(env), null), 'and it is identical to the engine view of the departed')
  // Без скрити данни.
  const state = S(env)
  const publicJson = JSON.stringify(publicNow)
  for (const hidden of ['botSeed', state.botSeed, 'botActionAt', 'resumeRequestedAt', 'updatedAt', 'hands', 'boneyard', 'lastAccepted', 'mandatoryTile', 'starterId']) ok(!publicJson.includes(`"${hidden}"`) && !publicJson.includes(hidden === state.botSeed ? hidden : '\u0000'), `no ${hidden} in the public delivery`)
  for (const slot of state.round.boneyard) ok(!publicJson.includes(slot.slotId), 'no boneyard slot id in the public delivery')
  for (const participant of state.playerOrder.filter((id) => state.statuses[id] === 'active')) {
    const delivery = env.rt.getDelivery('m1', participant)!
    eq(delivery.view.round.own!.hand, state.round.hands[participant], 'the own hand only')
    const json = JSON.stringify(delivery)
    ok(!json.includes(state.botSeed) && !json.includes('"hands"'), 'no hidden fields')
  }
  for (const note of env.notes) ok(!JSON.stringify(note).includes(state.botSeed) && !('state' in note), 'notifications carry no state')
  // Тегленето на чужд играч не издава плочката.
  let drawSeen = false
  for (let index = 0; index < 400 && !drawSeen && S(env).phase !== 'finished'; index += 1) {
    step(env)
    const events = env.rt.getDelivery('m1', null)!.events
    for (const event of events) if (event.type === 'tile-drawn') { drawSeen = true; ok(!('tile' in event) && !('slotId' in event), 'an observer sees no drawn tile') }
  }
})

// ── [23] Освобождаване ──────────────────────────────────────────────────────

check('[23] освобождаване: активен мач не се освобождава; приключил — изрично или след задържането; ресурсите се връщат', () => {
  const env = setup({ seed: 121 })
  start(env, 'm1')
  start(env, 'm2')
  endDeal(env, 'm1')
  eq(env.rt.releaseMatch('m1'), false, 'an active match is not released')
  eq(env.rt.releaseMatch('zzz'), false)
  submit(env, 'm1', cur(env, 'm1'), leaveCmd('m1', cur(env, 'm1')))
  eq(info(env, 'm1').lifecycle, 'finished')
  eq(info(env, 'm1').releaseScheduled, true, 'the delivered result schedules the release')
  const result = env.rt.getMatchResult('m1')
  eq(env.rt.releaseMatch('m1'), true)
  eq([env.rt.getMatchInfo('m1'), env.rt.getMatchResult('m1'), env.rt.getDelivery('m1', null)], [null, null, null])
  ok(result !== null && Object.isFrozen(result), 'the handed-over result stays valid for the integration')
  eq(env.rt.getStats().releaseTimers, 0, 'the release timer was cancelled')
  // Автоматично освобождаване след задържането.
  endDeal(env, 'm2')
  submit(env, 'm2', cur(env, 'm2'), leaveCmd('m2', cur(env, 'm2')))
  env.scheduler.advanceBy(RETENTION - 1)
  ok(env.rt.getMatchInfo('m2') !== null)
  env.scheduler.advanceBy(1)
  eq(env.rt.getMatchInfo('m2'), null, 'released after the retention')
  eq(env.rt.getStats().releaseTimers, 0)
  eq(env.rt.getStats().released, 2)
  eq([env.rt.getStats().matches, env.rt.getStats().activeGameTimers, env.scheduler.pending().length], [0, 0, 0], 'no resource is left')
  eq(env.rt.startMatch({ matchId: 'm1', playerIds: ['cid', 'dan'] }).status, 'started', 'a released id is free (uniqueness across releases is the integration’s job)')
})

// ── [24] Спиране ────────────────────────────────────────────────────────────

check('[24] безопасно спиране: всички таймери отменени, нови команди отказани, закъснели callback-и без ефект, резултатите запазени', () => {
  const env = setup({ seed: 131 })
  start(env, 'm1')
  start(env, 'm2', 4)
  start(env, 'm3')
  endDeal(env, 'm1')
  submit(env, 'm3', S(env, 'm3').playerOrder[0]!, leaveCmd('m3', S(env, 'm3').playerOrder[0]!))
  const result = env.rt.getMatchResult('m3')
  const timers = env.scheduler.pending()
  eq(timers.length, 3, 'two game timers and one release timer')
  const lateCommand = cmdFor(env, 'm1', cur(env, 'm1'))
  env.rt.stop()
  env.rt.stop()
  ok(env.rt.stopped)
  eq(env.scheduler.pending().length, 0, 'no timer left')
  eq(env.scheduler.pendingImmediates(), 0)
  eq([env.rt.getStats().activeGameTimers, env.rt.getStats().releaseTimers], [0, 0])
  const states = ['m1', 'm2', 'm3'].map((id) => S(env, id))
  for (const timer of timers) env.scheduler.fire(timer)
  eq(['m1', 'm2', 'm3'].map((id) => S(env, id)), states, 'late callbacks changed nothing')
  eq(env.rt.submitClientCommand('m1', cur(env, 'm1'), lateCommand), { status: 'rejected', reason: 'runtime-stopped' })
  eq(env.rt.startMatch({ matchId: 'm9', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'runtime-stopped' })
  eq(env.rt.getDelivery('m1', null), null)
  eq(env.rt.getMatchResult('m3'), result, 'the fixed result is kept for the hand-over')
  ok(env.rt.releaseMatch('m1') && env.rt.releaseMatch('m2') && env.rt.releaseMatch('m3'), 'after the stop every match can be released')
  eq(env.rt.getStats().matches, 0)
})

// ── [25] Случайни конкурентни сценарии срещу оракул ─────────────────────────

check('[25] случайни конкурентни сценарии (60 мача) срещу независим оракул: всеки приет преход е точно двигателят, приложен веднъж в същия ред', () => {
  const seed = 777
  const oracleRandom = seeded(seed)
  const oracleSeed = seeded(seed + 1_000_003)
  const oracleSeat = seeded(seed + 2_000_003)
  const oracle = new Map<string, DominoMatchState>()
  const revisions = new Map<string, number>()
  const configs = new Map<string, Obj>()
  const finishes = new Map<string, number>()
  let lastClient: { actor: string; command: unknown } | null = null
  let compared = 0
  // Малък системен бюджет: отлагането на сроковете минава през оракула (никога загуба или двойно изпълнение).
  const env = setup({
    seed,
    limits: { maxSystemActionsPerTurn: 2 },
    listener: (note, self) => {
      if (note.kind === 'match-started') {
        const config = configs.get(note.matchId)!
        const seats = shuffleWithDominoRandom(config.playerIds as string[], oracleSeat)
        eq([...note.seats], seats, 'the oracle seats')
        const state = self.rt.getMatchStateCopy(note.matchId)!
        oracle.set(note.matchId, startDominoMatch({ matchId: note.matchId, playerIds: seats, now: state.updatedAt, random: oracleRandom, seedSource: oracleSeed, targetScore: config.targetScore as number }))
        eq(state, oracle.get(note.matchId))
        revisions.set(note.matchId, 1)
      } else if (note.kind === 'match-updated') {
        const previous = oracle.get(note.matchId)!
        const actual = self.rt.getMatchStateCopy(note.matchId)!
        const now = actual.updatedAt
        let expected
        if (note.trigger === 'client') expected = applyDominoClientCommand(previous, lastClient!.command, { actorId: lastClient!.actor, now })
        else {
          const due = getDominoNextDueAction(previous)!
          eq(due.kind, note.action, 'the due action of the oracle')
          ok(now >= due.dueAt, 'never before the due time')
          expected = applyDominoSystemCommand(previous, due.command, { now, random: oracleRandom })
        }
        eq(expected.status, 'accepted')
        eq(actual, (expected as Loose).state, 'the runtime state equals the oracle')
        eq(note.prevRevision, revisions.get(note.matchId))
        eq(note.revision, note.prevRevision + 1)
        revisions.set(note.matchId, note.revision)
        oracle.set(note.matchId, (expected as Loose).state)
        compared += 1
      } else if (note.kind === 'match-finished') finishes.set(note.matchId, (finishes.get(note.matchId) ?? 0) + 1)
      else assert.fail(`unexpected ${note.kind}`)
    },
  })
  const rng = seeded(seed + 5)
  const pick = <T>(items: readonly T[]): T => items[rng.nextInt(items.length)]!
  let started = 0
  const active = (): string[] => [...oracle.keys()].filter((id) => env.rt.getMatchInfo(id)?.lifecycle === 'active')
  const accepted = { client: 0, refused: 0 }
  for (let iteration = 0; iteration < 40_000 && (started < 60 || active().length > 0); iteration += 1) {
    if (started < 60 && active().length < 8) {
      const id = `s${started}`
      const players = rng.nextInt(2) === 0 ? 2 : 4
      configs.set(id, { playerIds: idsFor(players), targetScore: 10 + rng.nextInt(30) })
      eq(env.rt.startMatch({ matchId: id, playerIds: idsFor(players), targetScore: configs.get(id)!.targetScore }).status, 'started')
      started += 1
      continue
    }
    const ids = active()
    if (ids.length === 0) continue
    const id = pick(ids)
    const state = S(env, id)
    const roll = rng.nextInt(100)
    let actor: string
    let command: unknown
    if (roll < 45 && state.timing!.kind === 'turn' && state.control[cur(env, id)] === 'human') {
      actor = cur(env, id)
      command = cmdFor(env, id, actor)
    } else if (roll < 55) {
      actor = pick(state.playerOrder)
      command = pick([{ type: 'place', matchId: id, playerId: actor, roundNo: state.roundNo, turnSeq: state.turnSeq + rng.nextInt(3) - 1, step: 0, tile: rng.nextInt(28) }, { type: 'draw', matchId: id, playerId: actor, roundNo: state.roundNo, turnSeq: state.turnSeq, step: 0, slotId: '0000000000000000' }, { junk: 1 }, leaveCmd(pick(ids), actor)])
    } else if (roll < 62) {
      const candidates = state.playerOrder.filter((player) => state.statuses[player] === 'active' && state.control[player] === 'bot')
      if (candidates.length === 0) continue
      actor = pick(candidates)
      command = resumeCmd(env, id, actor)
    } else if (roll < 64) {
      const candidates = state.playerOrder.filter((player) => state.statuses[player] === 'active')
      actor = pick(candidates)
      command = leaveCmd(id, actor)
    } else if (roll < 85) {
      env.scheduler.advanceBy(rng.nextInt(4000))
      continue
    } else {
      toDue(env, id)
      continue
    }
    lastClient = { actor, command }
    const result = submit(env, id, actor, command)
    if (result.status === 'accepted') accepted.client += 1
    else accepted.refused += 1
    // Инварианти на runtime след всяка стъпка.
    const stats = env.rt.getStats()
    eq(stats.activeGameTimers, stats.activeMatches, 'one game timer per active match')
    eq(gameTimers(env).length, stats.activeGameTimers)
    for (const matchId of active()) eq(info(env, matchId).revision, revisions.get(matchId))
    for (const matchId of [...oracle.keys()]) if (env.rt.getMatchInfo(matchId)?.lifecycle === 'finished' && rng.nextInt(4) === 0) env.rt.releaseMatch(matchId)
  }
  eq(started, 60)
  eq(active().length, 0, 'every match finished')
  eq([...finishes.values()].every((count) => count === 1) && finishes.size === 60, true, 'exactly one finalization per match')
  ok(env.rt.getStats().deferredCallbacks > 0, 'deferred system actions were exercised against the oracle')
  ok(compared > 2000 && accepted.client > 200 && accepted.refused > 200, `coverage: ${compared} transitions, ${JSON.stringify(accepted)}`)
  console.log(`        ${compared} прехода срещу оракула; клиентски: ${accepted.client} приети, ${accepted.refused} отказани; отложени срокове: ${env.rt.getStats().deferredCallbacks}`)
})

// ── [26] Реални таймери ─────────────────────────────────────────────────────

const countTimeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await sleep(20)
  }
  assertions += 1
}

check('[26] реални таймери на Node.js (продукционният runtime): раздаване, timeout, bot-act, следващ рунд; без останали таймери', async () => {
  const baseline = countTimeouts()
  const lateness: number[] = []
  const lastDue = new Map<string, number>()
  const actions: Array<{ id: string; action: string; at: number }> = []
  let rt: DominoRuntime
  const track = (note: DominoRuntimeNotification): void => {
    if (note.kind === 'match-updated' && note.trigger === 'system') {
      lateness.push(rt.getMatchStateCopy(note.matchId)!.updatedAt - lastDue.get(note.matchId)!)
      actions.push({ id: note.matchId, action: note.action, at: Date.now() })
    }
    const timer = rt.getMatchInfo(note.matchId)?.timer
    if (timer) lastDue.set(note.matchId, timer.dueAt)
  }
  rt = createDominoRuntime({ onNotification: track })
  const move = (id: string): Loose => {
    const state = rt.getMatchStateCopy(id)!
    const player = state.round.currentPlayerId!
    const view = rt.getDelivery(id, player)!.view.round as unknown as DominoRoundView
    return rt.submitClientCommand(id, player, commandOfDecision(view, chooseDominoFallbackBotDecision(view), id))
  }
  const st = (id: string): DominoMatchState => rt.getMatchStateCopy(id)!
  const t0 = Date.now()
  eq(rt.startMatch({ matchId: 'r1', playerIds: ['ann', 'bob'], turnSeconds: 5, targetScore: 1000 }).status, 'started')
  eq(rt.startMatch({ matchId: 'r2', playerIds: idsFor(4), turnSeconds: 5, targetScore: 1000 }).status, 'started')
  eq(rt.getStats().activeGameTimers, 2)
  // Раздаването приключва по реален таймер (~1 s).
  await waitFor(() => rt.getMatchInfo('r1')!.revision >= 2 && rt.getMatchInfo('r2')!.revision >= 2, 3000, 'deal-end')
  ok(Date.now() - t0 >= 950, 'not before the deal interval')
  // r1: хората играят бързо до паузата; следващият рунд започва по реален таймер (продуктовата пауза 7,64 s + раздаване 1,6 s).
  while (st('r1').phase === 'round-active') {
    const result = move('r1')
    eq(result.status, 'accepted')
    await sleep(0)
  }
  eq(st('r1').phase, 'round-pause')
  await waitFor(() => st('r1').roundNo === 2 && st('r1').timing!.kind === 'turn', 13_000, 'start-next-round and deal-end')
  // Реален timeout (5 s): ботът поема и довършва хода.
  const sleeper = st('r1').round.currentPlayerId!
  await waitFor(() => st('r1').control[sleeper] === 'bot', 7000, 'turn-timeout')
  // Реален bot-act (1–2 s) на следващия ход на заместения.
  await waitFor(() => {
    const state = st('r1')
    if (state.phase === 'round-active' && state.timing!.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') move('r1')
    return actions.some((entry) => entry.id === 'r1' && entry.action === 'bot-act')
  }, 15_000, 'bot-act')
  // r2: никой не играе — timeout и bot-act по реални таймери.
  await waitFor(() => actions.filter((entry) => entry.id === 'r2' && entry.action === 'turn-timeout').length >= 1 && actions.some((entry) => entry.id === 'r2' && entry.action === 'bot-act'), 12_000, 'r2 timeouts and bot turns')
  eq(rt.getStats().activeGameTimers, 2, 'still exactly one timer per active match')
  // Край: последен останал; таймерът на мача изчезва.
  const leaver = st('r1').playerOrder[1]!
  eq(rt.submitClientCommand('r1', leaver, { type: 'leave', matchId: 'r1', playerId: leaver }).status, 'accepted')
  eq(st('r1').phase, 'finished')
  eq(rt.getMatchInfo('r1')!.timer, null)
  eq(rt.getStats().activeGameTimers, 1)
  ok(lateness.every((value) => value >= 0), 'no system action ran before its deadline')
  const sorted = [...lateness].sort((a, b) => a - b)
  console.log(`        реални системни действия: ${lateness.length}; закъснение спрямо срока p50 ${sorted[Math.floor(sorted.length / 2)]} ms, max ${sorted.at(-1)} ms`)
  ok(sorted.at(-1)! < 500, 'the timers are on time on an idle machine')
  rt.stop()
  await sleep(30)
  eq(rt.getStats().activeGameTimers + rt.getStats().releaseTimers, 0)
  eq(countTimeouts(), baseline, 'no Node.js timer of the runtime is left')
})

// ── [27] Изолация и документация ────────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

check('[27] изолация: runtime ползва само двигателя; не е регистриран в сървъра; без тестови помощници; документацията описва Етап 3Ж', () => {
  const runtimeDir = resolve(__dirname, '../src/games/domino/runtime')
  eq(readdirSync(runtimeDir).sort(), ['dominoRuntime.ts', 'dominoRuntimeCore.ts', 'dominoRuntimeTime.ts', 'index.ts'])
  // Етап 4А добавя отделната папка persistence (проверява се от check:domino-persistence-stage4a), Етап 4Б — папката store (check:domino-store-stage4b).
  eq(readdirSync(resolve(__dirname, '../src/games/domino')).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  for (const file of readdirSync(runtimeDir)) {
    const source = readFileSync(join(runtimeDir, file), 'utf8')
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier === '../engine/index.js' || specifier === '../persistence/index.js' || specifier === 'node:perf_hooks' || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: only the engine, node:perf_hooks and local imports (${imports.join(', ')})`)
    const code = stripComments(source)
    ok(!/\b(setInterval|Math\.random|process\.env|console\.|WebSocket|sqlite|require\()/.test(code), `${file}: no interval, Math.random, environment, logging, socket or database`)
    ok(!/chooseDominoBotDecision|scoreDominoBotMoves|dominoTest|createSeeded/.test(code), `${file}: no strategy internals and no test helpers`)
    ok(!/(Belot|Svara|Ludo|belot|svara|ludo)/.test(code), `${file}: no other game`)
  }
  // Таймерите на Node.js са само в обвивката на scheduler-а; ядрото няма собствен часовник.
  // Етап 4В: единственото изключение е работният часовник по подразбиране `(): number => performance.now()` — реално време за измерване на трайните записи (мек бюджет), НЕ игрово време.
  ok(!/(?<![.\w#])(setTimeout|setImmediate|setInterval)\s*\(|Date\.now|performance\./.test(stripComments(readFileSync(join(runtimeDir, 'dominoRuntimeCore.ts'), 'utf8')).replace('((): number => performance.now())', '')), 'the core uses only the injected clock and scheduler')
  // Нищо извън Домино не импортира runtime (не е регистриран в сървъра); вътрешният вход се ползва само от продукционния вход.
  const srcDir = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  const sources = walk(srcDir).filter((file) => file.endsWith('.ts'))
  ok(sources.length > 300)
  for (const file of sources) {
    const code = stripComments(readFileSync(file, 'utf8'))
    const relative = file.slice(srcDir.length + 1).replace(/\\/g, '/')
    if (!relative.startsWith('games/domino/')) // От 5В лобито на масата е свързано със сървъра (integration, protocol, tables); runtime, двигателят и store остават несвързани.
    ok(!/games\/domino\/(engine|runtime|persistence|store|recovery|shutdown)\b|domino\/runtime|createDominoRuntime/.test(code), `${relative}: does not wire the domino runtime`)
    if (relative !== 'games/domino/runtime/dominoRuntime.ts' && relative !== 'games/domino/runtime/dominoRuntimeCore.ts') ok(!/createDominoRuntimeWithDependencies/.test(code), `${relative}: does not use the internal runtime entry`)
  }
  const engineIndex = readFileSync(resolve(__dirname, '../src/games/domino/engine/index.ts'), 'utf8')
  ok(engineIndex.includes('Етап 3Е'), 'the engine index comment mentions Stage 3E')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-engine-stage3g'], 'tsx scripts/checkDominoEngineStage3G.ts')
  eq(packageJson.scripts['bench:domino-runtime'], 'tsx scripts/benchDominoRuntime.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 3Ж', 'check:domino-engine-stage3g', 'bench:domino-runtime', 'dominoRuntimeCore.ts', 'createDominoRuntime', 'getDominoNextDueAction', 'критична секция', 'runtime-busy', 'overloaded', 'maxSystemActionsPerTurn', 'монотонен', 'R5', 'releaseMatch', 'fail-closed', 'Предпоставки за Етап 4']) {
    ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
  }
  ok(!/след всеки приет преход — `getDominoBotTurn\(state\)`/.test(doc), 'the outdated runtime requirement about getDominoBotTurn is corrected')
})

// ── Изпълнение ──────────────────────────────────────────────────────────────

// По избор: само някои проверки при разработка (напр. DOMINO_3G_ONLY=8,9). Без променливата се изпълняват всички.
const only = (process.env.DOMINO_3G_ONLY ?? '').split(',').filter((value) => value !== '')
for (const { label, fn } of checks) {
  if (only.length > 0 && !only.some((number) => label.startsWith(`[${number}]`))) continue
  const checkStartedAt = Date.now()
  const elapsed = (): string => ((Date.now() - checkStartedAt) / 1000).toFixed(1)
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${elapsed()} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label} (${elapsed()} s): ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  }
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 3Zh (check:domino-engine-stage3g): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

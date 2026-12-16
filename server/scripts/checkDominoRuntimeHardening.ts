/**
 * checkDominoRuntimeHardening — техническа стабилизация на runtime на Домино (след одита на Етап 3Ж).
 *
 * Регресионни проверки за установените дефекти D1–D5 и за R1:
 *   [1]  D3: flood от външен профил (не-участник) — не изразходва бюджета на мача и общия бюджет (сценарии а, б, в от одита)
 *   [2]  D3: flood от легитимен участник — бюджет на подател; останалите участници на мача минават; напуснал участник не изразходва бюджета
 *   [3]  D3: няколко връзки и мачове на един профил — общ бюджет по доверения actorId; структурата на податели е ограничена и се изчиства
 *   [4]  D3: независимост на останалите мачове при flood
 *   [5]  D1: изключение при планиране на следващия срок — приетият преход остава, fail-closed за мача, уведомление, runtime не е блокиран
 *   [6]  D1: изключение при старт, при преждевременен callback и при планиране на опашката; защитен callback на таймера
 *   [7]  D2: изключение при lifecycle освобождаване — резултатът остава, флагът на критичната секция се освобождава, изрично освобождаване
 *   [8]  D2: грешки на clearTimer / setImmediate — без блокиране и без busy loop
 *   [9]  D4/D5: синхронен получател, който хвърля — резултатът е задържан като 'failed'; без автоматично изтриване
 *   [10] D5: асинхронен получател, който отказва — без unhandledRejection; асинхронен получател, който не завършва; thenable с хвърлящ then
 *   [11] Потвърждение: закъсняло успешно, повторено, старо (освободен мач, повторно използван matchId, друга ревизия); 10-минутното освобождаване
 *   [12] Stop при чакащи потвърждения: резултатите остават, потвърждение след спиране, без остатъчни таймери
 *   [13] Капацитет: 'retention-exceeded', 'capacity-exceeded', изместване само на потвърдени; започнали мачове приключват над границата
 *   [14] Запазване на непредадените резултати (7 дни, пълен капацитет) и липса на двойно финализиране
 *   [15] R1: просрочените срокове по реда на изтичане; всеки срок се отлага най-много веднъж; без дублиране, загуба и busy loop; ограничена опашка
 *   [16] R1 + отмяна: срок в опашката, отменен от клиентски ход, освобождаване, повреда и спиране — опашката остава съгласувана
 *   [17] Продукционен вход: задължителен получател; реални таймери на Node.js при продължително претоварване (подреден ред, без останали таймери)
 *   [18] Изолация и документация
 *   [19] B: releaseMatch не освобождава непотвърден резултат (pending, failed, незавършен Promise, спрян runtime); повреден мач без резултат
 *   [20] A: трайно отказващ setImmediate — резервно setTimer(0); 2000 срока по 64 на цикъл; 5000 команди на подател по 4; възстановяване
 *   [21] A: отказ и на резервния механизъм — бюджетите не отпадат (fail-closed), сроковете се пазят; без вътрешен повод — явен fail-closed
 *   [22] C: договорът на получателя — всички видове синхронни и асинхронни грешки, чужди thenable-и; без unhandledRejection
 *   [23] resume при bot-act, който чака в опашката (същото решение като двигателя; без изпълнение на отменения bot-act)
 *   [24] 2000 едновременно дължими срока с границите по подразбиране; без загубени резултати и останали таймери
 *
 * Пускане: npm run check:domino-runtime-hardening (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyDominoClientCommand, chooseDominoFallbackBotDecision, getDominoNextDueAction, type DominoMatchState, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeLimits, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { DOMINO_RUNTIME_DEFAULT_LIMITS, DominoRuntimeError, createDominoMonotonicClock, createDominoRuntime } from '../src/games/domino/runtime/index.js'
import { createNodeDominoScheduler } from '../src/games/domino/runtime/dominoRuntimeTime.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка ───────────────────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0
const checks: Array<{ label: string; fn: () => void | Promise<void> }> = []
const check = (label: string, fn: () => void | Promise<void>): void => {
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Obj = Record<string, unknown>
const START = 1_000_000
const RETENTION = DOMINO_RUNTIME_DEFAULT_LIMITS.finishedRetentionMs
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Scheduler с инжектирани грешки (setTimer по условие, clearTimer, setImmediate). */
class FaultyScheduler extends FakeScheduler {
  failSetTimer: ((delayMs: number) => boolean) | null = null
  failClearTimer = false
  failSetImmediate = false
  override setTimer(callback: () => void, delayMs: number): unknown {
    if (this.failSetTimer?.(delayMs) === true) throw new Error('setTimer failure')
    return super.setTimer(callback, delayMs)
  }
  override clearTimer(handle: unknown): void {
    if (this.failClearTimer) throw new Error('clearTimer failure')
    super.clearTimer(handle)
  }
  override setImmediate(callback: () => void): unknown {
    if (this.failSetImmediate) throw new Error('setImmediate failure')
    return super.setImmediate(callback)
  }
}

type Env = { rt: DominoRuntime; clock: FakeClock; scheduler: FaultyScheduler; notes: DominoRuntimeNotification[] }
type SetupOptions = {
  seed?: number
  limits?: Partial<DominoRuntimeLimits>
  /** Собственият получател на теста; по подразбиране — записва и потвърждава. `null` — без получател (само във вътрешния вход). */
  listener?: ((notification: DominoRuntimeNotification, env: Env) => unknown) | null
  acknowledge?: boolean
}

function setup(options: SetupOptions = {}): Env {
  const seed = options.seed ?? 1
  const clock = new FakeClock(START)
  const scheduler = new FaultyScheduler(clock)
  const env = { clock, scheduler, notes: [] as DominoRuntimeNotification[] } as Env
  const custom = options.listener
  const listener = custom === null
    ? undefined
    : (notification: DominoRuntimeNotification): unknown => {
        env.notes.push(notification)
        const outcome = custom === undefined ? undefined : custom(notification, env)
        if (notification.kind === 'match-finished' && (options.acknowledge ?? custom === undefined)) env.rt.acknowledgeMatchResult(notification.matchId, notification.instance, notification.revision)
        return outcome
      }
  env.rt = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: createSeededDominoRandomSourceForTests(seed), seedSource: createSeededDominoRandomSourceForTests(seed + 7), seatRandom: createSeededDominoRandomSourceForTests(seed + 13) },
    { ...(options.limits === undefined ? {} : { limits: options.limits }), ...(listener === undefined ? {} : { onNotification: listener }) },
  )
  return env
}

const S = (env: Env, id = 'm1'): DominoMatchState => env.rt.getMatchStateCopy(id)!
const info = (env: Env, id = 'm1'): Loose => env.rt.getMatchInfo(id)
const cur = (env: Env, id = 'm1'): string => S(env, id).round.currentPlayerId!
function start(env: Env, id: string, players: readonly string[] = ['ann', 'bob'], extra: Obj = {}): void {
  eq(env.rt.startMatch({ matchId: id, playerIds: players, ...extra }).status, 'started', `start ${id}`)
}
function cmdFor(env: Env, id: string, player = cur(env, id)): Obj {
  const view = env.rt.getDelivery(id, player)!.view.round as unknown as DominoRoundView
  return commandOfDecision(view, chooseDominoFallbackBotDecision(view), id)
}
const leaveCmd = (id: string, player: string): Obj => ({ type: 'leave', matchId: id, playerId: player })
const junk = (id: string, player: string, index = 0): Obj => ({ type: 'place', matchId: id, playerId: player, roundNo: 1, turnSeq: 999, step: index, tile: 3 })
/** Края на раздаването на всички мачове, стартирали в START. */
const endDeals = (env: Env): void => {
  env.scheduler.advanceTo(START + 1000)
}
/** Един нов цикъл на event loop (подновяване на бюджетите). */
const nextCycle = (env: Env): void => {
  env.scheduler.runImmediates()
}
const finish = (env: Env, id: string): Loose => {
  const leaver = S(env, id).playerOrder[0]!
  const result = env.rt.submitClientCommand(id, leaver, leaveCmd(id, leaver))
  eq(result.status, 'accepted', `${id}: the leave finishes the match`)
  eq(info(env, id).lifecycle, 'finished')
  return env.notes.filter((note) => note.kind === 'match-finished' && note.matchId === id).at(-1)
}
const notesOf = (env: Env, kind: DominoRuntimeNotification['kind'], id?: string): Loose[] => env.notes.filter((note) => note.kind === kind && (id === undefined || note.matchId === id))
const gameTimerCount = (env: Env): number => env.scheduler.pending().filter((timer) => timer.delay !== RETENTION).length

// ── [1] D3: външен профил ───────────────────────────────────────────────────

check('[1] D3: flood от външен профил — не изразходва бюджета на мача и общия бюджет (сценарии а, б, в от одита)', () => {
  const env = setup()
  for (let index = 0; index < 18; index += 1) start(env, `m${index}`)
  endDeals(env)
  // (а) 16 команди от eve в m0 → честният ход в m0 в същия цикъл минава.
  for (let index = 0; index < 16; index += 1) eq(env.rt.submitClientCommand('m0', 'eve', junk('m0', 'eve', index)), { status: 'rejected', reason: 'not-participant' })
  eq(env.rt.submitClientCommand('m0', cur(env, 'm0'), cmdFor(env, 'm0')).status, 'accepted', '(a) the honest move in m0')
  nextCycle(env)
  // (б) 16 × 16 команди от eve → честният ход в m17 минава.
  for (let match = 0; match < 16; match += 1) for (let index = 0; index < 16; index += 1) env.rt.submitClientCommand(`m${match}`, 'eve', junk(`m${match}`, 'eve', index))
  eq(env.rt.submitClientCommand('m17', cur(env, 'm17'), cmdFor(env, 'm17')).status, 'accepted', '(b) the honest move in another match')
  const stats = env.rt.getStats()
  eq(stats.maxTurnClientLoad, 1, 'the non-participant used no budget at all')
  eq(stats.overloadRejections, 0)
  ok(stats.nonParticipantRejections >= 16 + 256)
  nextCycle(env)
  // (в) непрекъснат flood преди всеки честен опит: нито един честен опит не е отказан, играчът не губи мястото си.
  const player = cur(env, 'm1')
  let attempts = 0
  for (let cycle = 0; cycle < 100; cycle += 1) {
    for (let index = 0; index < 16; index += 1) env.rt.submitClientCommand('m1', 'eve', junk('m1', 'eve', index))
    const state = S(env, 'm1')
    if (state.phase === 'round-active' && state.timing?.kind === 'turn' && state.round.currentPlayerId === player) {
      attempts += 1
      eq(env.rt.submitClientCommand('m1', player, cmdFor(env, 'm1', player)).status, 'accepted', '(c) the honest attempt is never refused')
    }
    nextCycle(env)
    env.scheduler.advanceBy(200)
  }
  ok(attempts > 0)
  eq(S(env, 'm1').control[player], 'human', '(c) the honest player keeps the seat')
  // Отказът не зависи от формата на командата и не пипа нищо.
  const revision = info(env, 'm2').revision
  for (const command of [null, 5, { type: 'leave', matchId: 'm2', playerId: 'eve' }, cmdFor(env, 'm2')]) eq(env.rt.submitClientCommand('m2', 'eve', command), { status: 'rejected', reason: 'not-participant' })
  eq(info(env, 'm2').revision, revision)
})

// ── [2] D3: легитимен участник ──────────────────────────────────────────────

check('[2] D3: flood от легитимен участник — бюджет на подател (4 за цикъл), другите участници минават, напуснал участник не изразходва бюджета', () => {
  const env = setup({ seed: 4 })
  start(env, 'q', ['ann', 'bob', 'cid', 'dan'])
  endDeals(env)
  const current = cur(env, 'q')
  const others = S(env, 'q').playerOrder.filter((id) => id !== current)
  const flooder = others[0]!
  const results: string[] = []
  for (let index = 0; index < 40; index += 1) results.push((env.rt.submitClientCommand('q', flooder, junk('q', flooder, index)) as Loose).reason)
  eq(results.filter((reason) => reason !== 'overloaded').length, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'only the actor budget was processed')
  eq(env.rt.getStats().actorOverloadRejections, 40 - DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn)
  // Всички останали участници (включително този на ход) имат своя дял в бюджета на мача.
  for (const other of others.slice(1)) for (let index = 0; index < 4; index += 1) ok((env.rt.submitClientCommand('q', other, junk('q', other, index)) as Loose).reason !== 'overloaded', `${other}: its own share`)
  eq(env.rt.submitClientCommand('q', current, cmdFor(env, 'q', current)).status, 'accepted', 'the player on turn still moves in the same cycle')
  eq(env.rt.getStats().maxTurnClientLoad, 4 * DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn - 3, 'four shares fit in the per-match budget of 16')
  nextCycle(env)
  // Напуснал участник: 'player-left' преди бюджета, без разход.
  eq(env.rt.submitClientCommand('q', flooder, leaveCmd('q', flooder)).status, 'accepted')
  nextCycle(env)
  for (let index = 0; index < 50; index += 1) eq(env.rt.submitClientCommand('q', flooder, junk('q', flooder, index)), { status: 'rejected', reason: 'player-left' })
  eq(env.rt.submitClientCommand('q', flooder, leaveCmd('q', flooder)), { status: 'rejected', reason: 'player-left' })
  const next = cur(env, 'q')
  if (S(env, 'q').control[next] === 'human') eq(env.rt.submitClientCommand('q', next, cmdFor(env, 'q', next)).status, 'accepted', 'the remaining players are not affected')
  eq(env.rt.getStats().maxTurnClientLoad, 13, 'the departed flooder used nothing in the later cycles')
})

// ── [3] D3: един профил, няколко връзки и мачове ────────────────────────────

check('[3] D3: няколко връзки и мачове на един профил — общ бюджет по actorId; структурата на податели е ограничена и се изчиства всеки цикъл', () => {
  const env = setup({ seed: 6 })
  for (let index = 0; index < 17; index += 1) start(env, `n${index}`, index < 16 ? ['zed', `p${index}`] : ['ann', 'bob'])
  endDeals(env)
  // zed изпраща от „много връзки“ (същият доверен actorId) към 16 мача: общо най-много 4 за цикъл.
  let processed = 0
  for (let match = 0; match < 16; match += 1) {
    for (let index = 0; index < 16; index += 1) if ((env.rt.submitClientCommand(`n${match}`, 'zed', junk(`n${match}`, 'zed', index)) as Loose).reason !== 'overloaded') processed += 1
  }
  eq(processed, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'one profile, many connections and matches: one budget')
  eq(env.rt.submitClientCommand('n16', cur(env, 'n16'), cmdFor(env, 'n16')).status, 'accepted', 'an honest move in another match')
  for (let match = 0; match < 16; match += 1) {
    const opponent = `p${match}`
    if (cur(env, `n${match}`) === opponent) eq(env.rt.submitClientCommand(`n${match}`, opponent, cmdFor(env, `n${match}`, opponent)).status, 'accepted', `n${match}: the opponent moves`)
  }
  nextCycle(env)
  // Новият цикъл подновява бюджета на подателя.
  let again = 0
  for (let index = 0; index < 10; index += 1) if ((env.rt.submitClientCommand('n0', 'zed', junk('n0', 'zed', index)) as Loose).reason !== 'overloaded') again += 1
  eq(again, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn)
  nextCycle(env)
  // Ограничена структура: 600 различни податели-участници в един цикъл → най-много maxClientCommandsPerTurn преброени (останалите — 'overloaded').
  const big = setup({ seed: 7, limits: { maxMatches: 400 } })
  for (let index = 0; index < 300; index += 1) start(big, `b${index}`, [`a${index}`, `c${index}`])
  endDeals(big)
  let counted = 0
  let overloaded = 0
  for (let index = 0; index < 300; index += 1) {
    for (const actor of [`a${index}`, `c${index}`]) {
      const reason = (big.rt.submitClientCommand(`b${index}`, actor, junk(`b${index}`, actor)) as Loose).reason
      if (reason === 'overloaded') overloaded += 1
      else counted += 1
    }
  }
  eq(counted, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerTurn, 'at most the total budget is counted per cycle')
  eq(overloaded, 600 - DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerTurn)
  nextCycle(big)
  eq(big.scheduler.pendingImmediates(), 0, 'the budget reset ran; nothing else is pending')
  // Конфигурация: бюджетът на подател не може да надвишава общия.
  assert.throws(() => setup({ limits: { maxClientCommandsPerActorPerTurn: 300, maxClientCommandsPerTurn: 200 } }), (error: unknown) => error instanceof DominoRuntimeError)
  assertions += 1
})

// ── [4] D3: независимост ────────────────────────────────────────────────────

check('[4] D3: независимост — flood в един мач не променя ревизията и сроковете на другите; системните срокове продължават', () => {
  const env = setup({ seed: 8 })
  start(env, 'a')
  start(env, 'b')
  endDeals(env)
  const before = { revision: info(env, 'b').revision, timer: info(env, 'b').timer, state: S(env, 'b') }
  for (let cycle = 0; cycle < 20; cycle += 1) {
    for (const actor of ['ann', 'bob', 'eve', 'mallory']) for (let index = 0; index < 30; index += 1) env.rt.submitClientCommand('a', actor, junk('a', actor, index))
    nextCycle(env)
  }
  eq({ revision: info(env, 'b').revision, timer: info(env, 'b').timer, state: S(env, 'b') }, before, 'b is untouched')
  const deadline = info(env, 'b').timer.dueAt
  const sleeper = cur(env, 'b')
  env.scheduler.advanceTo(deadline)
  eq(S(env, 'b').control[sleeper], 'bot', 'the timeout of b ran on time')
})

// ── [5] D1: грешка при планиране след приет преход ──────────────────────────

check('[5] D1: грешка при планиране на следващия срок — преходът остава приет (без повторение и връщане), мачът е fail-closed и обявен, runtime продължава', () => {
  const env = setup({ seed: 10 })
  start(env, 'm1')
  start(env, 'm2', ['cid', 'dan'])
  endDeals(env)
  const player = cur(env, 'm1')
  const command = cmdFor(env, 'm1', player)
  env.scheduler.failSetTimer = () => true
  const result = env.rt.submitClientCommand('m1', player, command)
  env.scheduler.failSetTimer = null
  eq(result, { status: 'accepted', matchId: 'm1', revision: 3 }, 'the committed transition is reported as accepted')
  eq([info(env, 'm1').lifecycle, info(env, 'm1').revision, info(env, 'm1').faultCode, info(env, 'm1').timer], ['faulted', 3, 'scheduler-failure', null])
  eq(S(env, 'm1').turnSeq, 2, 'the new state is kept (no rollback)')
  eq(notesOf(env, 'match-faulted').map((note) => [note.matchId, note.instance, note.revision, note.faultCode]), [['m1', 1, 3, 'scheduler-failure']])
  eq(notesOf(env, 'match-updated', 'm1').at(-1).revision, 3, 'the transition itself was notified first')
  eq(env.rt.submitClientCommand('m1', player, command), { status: 'rejected', reason: 'match-unavailable' }, 'no repetition')
  eq(env.rt.getStats().schedulerErrors, 1)
  // Не е останал активен мач без срок; другите мачове и новите стартове работят.
  for (const id of ['m2']) ok(info(env, id).timer !== null)
  eq(env.rt.submitClientCommand('m2', cur(env, 'm2'), cmdFor(env, 'm2')).status, 'accepted')
  eq(env.rt.startMatch({ matchId: 'm3', playerIds: ['ann', 'bob'] }).status, 'started')
  eq(env.rt.releaseMatch('m1'), true, 'the faulted match can be released explicitly')
  // Системен преход: грешка при планиране след deal-end (в callback на таймер) — не стига до event loop.
  const sys = setup({ seed: 11 })
  start(sys, 's1')
  start(sys, 's2', ['cid', 'dan'])
  sys.scheduler.failSetTimer = (delay) => delay > 0
  sys.clock.value = START + 1000
  sys.scheduler.turn()
  sys.scheduler.failSetTimer = null
  eq([info(sys, 's1').lifecycle, info(sys, 's1').revision, info(sys, 's1').faultCode], ['faulted', 2, 'scheduler-failure'])
  eq([info(sys, 's2').lifecycle, info(sys, 's2').faultCode], ['faulted', 'scheduler-failure'], 'each affected match is fail-closed on its own')
  eq(sys.rt.startMatch({ matchId: 's3', playerIds: ['ann', 'bob'] }).status, 'started', 'the runtime is not blocked')
  eq(sys.rt.getStats().activeMatches, 1)
  for (const id of ['s1', 's2']) ok(sys.rt.getMatchInfo(id)!.lifecycle !== 'active' || sys.rt.getMatchInfo(id)!.timer !== null, 'no active match without a deadline')
})

// ── [6] D1: старт, преждевременен callback, опашка ──────────────────────────

check('[6] D1: грешка при старт, при преждевременен callback и при планиране на опашката — без регистриран мач без срок; callback-ът не хвърля', () => {
  const env = setup({ seed: 12 })
  env.scheduler.failSetTimer = () => true
  eq(env.rt.startMatch({ matchId: 'm1', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'runtime-error' })
  env.scheduler.failSetTimer = null
  eq([env.rt.getMatchInfo('m1'), env.rt.getStats().matches, env.notes.length], [null, 0, 0], 'nothing is registered and nothing is notified')
  start(env, 'm1')
  // Преждевременен callback (таймерът е задействан по-рано от срока) + scheduler, който отказва новия таймер.
  const timer = env.scheduler.pending()[0]!
  env.scheduler.failSetTimer = () => true
  env.scheduler.fire(timer)
  env.scheduler.failSetTimer = null
  eq([info(env).lifecycle, info(env).faultCode, info(env).revision], ['faulted', 'scheduler-failure', 1], 'premature + scheduler failure → fail-closed, no transition')
  // Опашката: общият таймер (setTimer(0)) отказва → резервно setImmediate; чакащите срокове се изпълняват точно веднъж, без повреда.
  const queue = setup({ seed: 13, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['q1', 'q2', 'q3']) start(queue, id)
  queue.clock.value = START + 1000
  queue.scheduler.failSetTimer = (delay) => delay === 0
  queue.scheduler.turn()
  for (let index = 0; index < 5; index += 1) queue.scheduler.runImmediates()
  queue.scheduler.failSetTimer = null
  eq(['q1', 'q2', 'q3'].map((id) => [info(queue, id).lifecycle, info(queue, id).revision]), [['active', 2], ['active', 2], ['active', 2]], 'the fallback drained the queue')
  eq([queue.rt.getStats().overdueQueue, gameTimerCount(queue), queue.rt.getStats().maxTurnSystemLoad], [0, 3, 1])
  ok(queue.rt.getStats().schedulerErrors >= 1)
  // Callback на таймера при неочаквана грешка (часовник, който хвърля) не стига до event loop.
  const clockFail = setup({ seed: 14 })
  start(clockFail, 'c1')
  const original = clockFail.clock.now.bind(clockFail.clock)
  clockFail.clock.now = () => {
    throw new Error('clock failure')
  }
  clockFail.clock.value = START + 1000
  clockFail.scheduler.turn()
  clockFail.clock.now = original
  eq(info(clockFail, 'c1').lifecycle, 'active', 'a broken clock reading falls back to the last trusted time')
  eq(clockFail.rt.getStats().clockRegressions, 1)
  ok(info(clockFail, 'c1').timer !== null)
})

// ── [7] D2: lifecycle освобождаване ─────────────────────────────────────────

check('[7] D2: грешка при lifecycle освобождаване — резултатът остава, критичната секция е освободена, изрично освобождаване', () => {
  const env = setup({ seed: 20 })
  start(env, 'm1')
  start(env, 'm2', ['cid', 'dan'])
  endDeals(env)
  env.scheduler.failSetTimer = (delay) => delay === RETENTION
  const note = finish(env, 'm1')
  env.scheduler.failSetTimer = null
  eq([info(env, 'm1').resultDelivery, info(env, 'm1').releaseScheduled], ['confirmed', false], 'confirmed, but the release timer failed')
  ok(env.rt.getMatchResult('m1') === note.result, 'the result is kept')
  eq(env.rt.submitClientCommand('m2', cur(env, 'm2'), cmdFor(env, 'm2')).status, 'accepted', 'the runtime is not busy')
  eq(env.rt.startMatch({ matchId: 'm3', playerIds: ['ann', 'bob'] }).status, 'started')
  let loop = 'none'
  try {
    env.scheduler.advanceTo(env.clock.value + 60_000, 5000)
  } catch (error) {
    loop = (error as Error).message
  }
  eq(loop, 'none', 'no busy loop')
  eq(env.rt.getStats().deferredCallbacks, 0)
  ok(env.rt.getMatchResult('m1') !== null, 'still kept (no automatic release without a timer)')
  eq(env.rt.releaseMatch('m1'), true, 'controlled explicit release')
  eq(env.rt.getStats().schedulerErrors, 1)
  // Грешка в listener-а на 'match-finished' + грешка в scheduler-а едновременно: флагът пак е освободен.
  const both = setup({ seed: 21, listener: (n) => { if (n.kind === 'match-finished') throw new Error('listener') }, acknowledge: false })
  start(both, 'x1')
  start(both, 'x2', ['cid', 'dan'])
  endDeals(both)
  both.scheduler.failSetTimer = () => true
  finish(both, 'x1')
  both.scheduler.failSetTimer = null
  eq(both.rt.submitClientCommand('x2', cur(both, 'x2'), cmdFor(both, 'x2')).status, 'accepted')
})

// ── [8] D2: clearTimer / setImmediate ───────────────────────────────────────

check('[8] D2: грешки на clearTimer и setImmediate — без блокиране, без busy loop, без загуба на срок', () => {
  const env = setup({ seed: 22 })
  start(env, 'm1')
  start(env, 'm2', ['cid', 'dan'])
  endDeals(env)
  // clearTimer хвърля: ходът мести срока (старият таймер се отменя) — грешката е безвредна, старият callback е остарял.
  const oldTimer = env.scheduler.pending().find((timer) => info(env, 'm1').timer.dueAt === timer.at)!
  env.scheduler.failClearTimer = true
  eq(env.rt.submitClientCommand('m1', cur(env, 'm1'), cmdFor(env, 'm1')).status, 'accepted')
  env.scheduler.failClearTimer = false
  const revision = info(env, 'm1').revision
  env.scheduler.fire(oldTimer)
  eq(info(env, 'm1').revision, revision, 'the not-cleared old timer is stale')
  ok(env.rt.getStats().staleCallbacks >= 1)
  // setImmediate хвърля: подновяването на бюджета минава през резервното setTimer(0) — ограничението остава в сила.
  nextCycle(env)
  env.scheduler.failSetImmediate = true
  let processed = 0
  for (let index = 0; index < 600; index += 1) if ((env.rt.submitClientCommand('m2', 'cid', junk('m2', 'cid', index)) as Loose).reason !== 'overloaded') processed += 1
  eq(processed, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'the budget stays in force (fallback reset)')
  env.scheduler.turn() // резервното подновяване (setTimer(0))
  let next = 0
  for (let index = 0; index < 10; index += 1) if ((env.rt.submitClientCommand('m2', 'cid', junk('m2', 'cid', index)) as Loose).reason !== 'overloaded') next += 1
  eq(next, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'the next cycle has a fresh budget')
  env.scheduler.failSetImmediate = false
  ok(env.rt.getStats().schedulerErrors >= 2)
  env.scheduler.turn() // чакащото резервно подновяване (setTimer(0)); следващото вече е чрез setImmediate
  nextCycle(env)
  let limited = 0
  for (let index = 0; index < 10; index += 1) if ((env.rt.submitClientCommand('m2', 'cid', junk('m2', 'cid', index)) as Loose).reason !== 'overloaded') limited += 1
  eq(limited, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'the budget works again once the scheduler recovers')
  // Системните срокове продължават: m2 изтича по таймер.
  const sleeper = cur(env, 'm2')
  env.scheduler.advanceTo(info(env, 'm2').timer.dueAt)
  eq(S(env, 'm2').control[sleeper], 'bot')
})

// ── [9] D4/D5: синхронен получател, който хвърля ────────────────────────────

check('[9] D4/D5: синхронен получател, който хвърля — резултатът е задържан като failed; без автоматично изтриване; потвърждение по-късно', () => {
  const env = setup({ seed: 30, listener: () => { throw new Error('integration down') } })
  start(env, 'm1')
  endDeals(env)
  finish(env, 'm1')
  eq([info(env).resultDelivery, info(env).releaseScheduled, info(env).finishNotified], ['failed', false, true])
  eq(env.rt.listUndeliveredResults(), [{ matchId: 'm1', instance: 1, revision: info(env).revision, delivery: 'failed' }])
  env.scheduler.advanceBy(7 * 24 * 3600_000)
  ok(env.rt.getMatchResult('m1') !== null, 'kept for a week')
  eq([env.rt.getStats().finishedUndelivered, env.rt.getStats().retainedMatches], [1, 1])
  // Интеграцията се възстановява и потвърждава: едва тогава се освобождава след задържането.
  eq(env.rt.acknowledgeMatchResult('m1', 1, info(env).revision), { status: 'confirmed' })
  eq(env.rt.listUndeliveredResults(), [])
  env.scheduler.advanceBy(RETENTION)
  eq(env.rt.getMatchInfo('m1'), null)
  // Runtime без получател (само вътрешният вход): резултатът чака потвърждение.
  const silent = setup({ seed: 31, listener: null })
  start(silent, 's')
  endDeals(silent)
  eq(silent.rt.submitClientCommand('s', 'ann', leaveCmd('s', 'ann')).status, 'accepted')
  eq(info(silent, 's').resultDelivery, 'pending')
  silent.scheduler.advanceBy(RETENTION * 10)
  ok(silent.rt.getMatchResult('s') !== null)
})

// ── [10] D5: асинхронен получател ───────────────────────────────────────────

check('[10] D5: асинхронен получател — отказ без unhandledRejection; незавършен Promise; thenable с хвърлящ then; успех без потвърждение', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const rejecting = setup({ seed: 40, listener: async (note) => { if (note.kind === 'match-finished') throw new Error('persist failed') } })
    start(rejecting, 'r')
    endDeals(rejecting)
    finish(rejecting, 'r')
    eq(info(rejecting, 'r').resultDelivery, 'pending', 'the rejection has not arrived yet')
    await sleep(20)
    eq(unhandled.length, 0, 'no unhandledRejection')
    eq([info(rejecting, 'r').resultDelivery, rejecting.rt.getStats().asyncNotificationErrors], ['failed', 1])
    rejecting.scheduler.advanceBy(RETENTION * 3)
    ok(rejecting.rt.getMatchResult('r') !== null, 'the result is kept')
    // Незавършен Promise: резултатът чака.
    const hanging = setup({ seed: 41, listener: () => new Promise(() => undefined) })
    start(hanging, 'h')
    endDeals(hanging)
    finish(hanging, 'h')
    await sleep(10)
    eq([info(hanging, 'h').resultDelivery, info(hanging, 'h').releaseScheduled], ['pending', false])
    hanging.scheduler.advanceBy(RETENTION * 3)
    ok(hanging.rt.getMatchResult('h') !== null)
    // Изпълнен Promise НЕ е потвърждение.
    const resolving = setup({ seed: 42, listener: async () => 'stored' })
    start(resolving, 'v')
    endDeals(resolving)
    finish(resolving, 'v')
    await sleep(10)
    eq(info(resolving, 'v').resultDelivery, 'pending', 'a resolved promise is not an acknowledgement')
    // Thenable, чийто `then` хвърля; обект с хвърлящ getter за `then`.
    const weird = setup({ seed: 43, listener: (note) => (note.kind === 'match-finished' ? { then: () => { throw new Error('then') } } : Object.defineProperty({}, 'then', { get: () => { throw new Error('getter') } })) })
    start(weird, 'w')
    endDeals(weird)
    finish(weird, 'w')
    eq(info(weird, 'w').resultDelivery, 'failed')
    ok(weird.rt.getStats().notificationErrors >= 3, 'every broken thenable is counted')
    eq(weird.rt.startMatch({ matchId: 'w2', playerIds: ['ann', 'bob'] }).status, 'started', 'the runtime is not blocked')
    // Късен отказ след изрично потвърждение не връща потвърждението назад.
    let rejectLater: (reason: unknown) => void = () => undefined
    const late = setup({ seed: 44, listener: (note) => (note.kind === 'match-finished' ? new Promise((_, reject) => { rejectLater = reject }) : undefined) })
    start(late, 'l')
    endDeals(late)
    const note = finish(late, 'l')
    eq(late.rt.acknowledgeMatchResult('l', note.instance, note.revision), { status: 'confirmed' })
    rejectLater(new Error('late'))
    await sleep(10)
    eq(info(late, 'l').resultDelivery, 'confirmed')
    eq(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// ── [11] Потвърждение ───────────────────────────────────────────────────────

check('[11] потвърждение: закъсняло, повторено, старо (освободен мач, повторно използван matchId, друга ревизия, невалидно); 10-минутно освобождаване', () => {
  const env = setup({ seed: 50, listener: () => undefined, acknowledge: false })
  start(env, 'm1')
  endDeals(env)
  const note = finish(env, 'm1')
  eq(note.instance, 1)
  eq(info(env).resultDelivery, 'pending')
  env.scheduler.advanceBy(3600_000)
  ok(env.rt.getMatchResult('m1') !== null, 'kept until acknowledged')
  for (const args of [[5, 1, note.revision], ['m1', '1', note.revision], ['m1', 1, null], ['m1', 1.5, note.revision], ['', 1, 1]] as Loose[]) eq((env.rt as Loose).acknowledgeMatchResult(...args), { status: 'rejected', reason: 'invalid-request' })
  eq(env.rt.acknowledgeMatchResult('m1', 1, note.revision - 1), { status: 'rejected', reason: 'stale-acknowledgement' }, 'another revision')
  eq(env.rt.acknowledgeMatchResult('m1', 2, note.revision), { status: 'rejected', reason: 'stale-acknowledgement' }, 'another instance')
  eq(env.rt.acknowledgeMatchResult('nope', 1, 1), { status: 'rejected', reason: 'unknown-match' })
  // Закъсняло успешно потвърждение: от този момент — 10 минути.
  eq(env.rt.acknowledgeMatchResult('m1', 1, note.revision), { status: 'confirmed' })
  eq(info(env).releaseScheduled, true)
  eq(env.rt.acknowledgeMatchResult('m1', 1, note.revision), { status: 'already-confirmed' }, 'repeated')
  eq(env.rt.getStats().releaseTimers, 1, 'no second release timer')
  env.scheduler.advanceBy(RETENTION - 1)
  ok(env.rt.getMatchInfo('m1') !== null)
  env.scheduler.advanceBy(1)
  eq(env.rt.getMatchInfo('m1'), null, 'released 10 minutes after the acknowledgement')
  eq(env.rt.acknowledgeMatchResult('m1', 1, note.revision), { status: 'rejected', reason: 'unknown-match' }, 'an old acknowledgement for a released match')
  // Повторно използван matchId: старото потвърждение не засяга новия мач (друг instance), дори при съвпадаща ревизия.
  start(env, 'm1', ['cid', 'dan'])
  env.scheduler.advanceBy(1000)
  eq(info(env).instance, 2)
  const reused = finish(env, 'm1')
  eq(reused.revision, note.revision, 'the same revision number in the reused id')
  eq(env.rt.acknowledgeMatchResult('m1', 1, note.revision), { status: 'rejected', reason: 'stale-acknowledgement' })
  eq(info(env).resultDelivery, 'pending', 'the new match is not released by the old acknowledgement')
  // Активен и повреден мач нямат резултат за потвърждение.
  start(env, 'a1')
  eq(env.rt.acknowledgeMatchResult('a1', info(env, 'a1').instance, 1), { status: 'rejected', reason: 'not-finished' })
  ok(env.rt.getStats().rejectedAcknowledgements >= 10)
  eq(env.rt.getStats().duplicateAcknowledgements, 1)
})

// ── [12] Stop ───────────────────────────────────────────────────────────────

check('[12] stop при чакащи потвърждения: резултатите остават, потвърждение след спиране без таймер, без остатъчни таймери и опашка', () => {
  const env = setup({ seed: 60, listener: () => undefined, acknowledge: false, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['m1', 'm2', 'm3', 'm4']) start(env, id)
  endDeals(env)
  env.scheduler.turn() // нищо; опашката може да е непразна
  const n1 = finish(env, 'm1')
  const n2 = finish(env, 'm2')
  eq(env.rt.acknowledgeMatchResult('m2', n2.instance, n2.revision), { status: 'confirmed' })
  // m3 и m4: срокове в опашката при бюджет 1.
  env.clock.value = Math.max(info(env, 'm3').timer.dueAt, info(env, 'm4').timer.dueAt)
  env.scheduler.turn()
  ok(env.rt.getStats().overdueQueue >= 1, 'a deadline waits in the queue')
  env.rt.stop()
  eq([env.scheduler.pending().length, env.scheduler.pendingImmediates()], [0, 0], 'no timer, no immediate')
  eq([env.rt.getStats().activeGameTimers, env.rt.getStats().releaseTimers, env.rt.getStats().overdueQueue], [0, 0, 0])
  eq(env.rt.listUndeliveredResults().map((entry) => entry.matchId), ['m1'])
  ok(env.rt.getMatchResult('m1') === n1.result && env.rt.getMatchResult('m2') === n2.result, 'the fixed results are kept for the hand-over')
  eq(env.rt.acknowledgeMatchResult('m1', n1.instance, n1.revision), { status: 'confirmed' }, 'an acknowledgement after the stop is recorded')
  eq([info(env, 'm1').releaseScheduled, env.scheduler.pending().length], [false, 0], 'but no timer is armed after the stop')
  for (const id of ['m1', 'm2', 'm3', 'm4']) ok(env.rt.releaseMatch(id))
  eq(env.rt.getStats().matches, 0)
})

// ── [13] Капацитет ──────────────────────────────────────────────────────────

check('[13] капацитет: retention-exceeded, capacity-exceeded, изместване само на потвърдени; започналите мачове приключват над границата', () => {
  const env = setup({ seed: 70, limits: { maxMatches: 6, maxRetainedMatches: 2 }, listener: () => undefined, acknowledge: false })
  for (const id of ['a', 'b', 'c', 'd']) start(env, id)
  endDeals(env)
  finish(env, 'a')
  finish(env, 'b')
  eq(env.rt.startMatch({ matchId: 'e', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'retention-exceeded' }, 'too many undelivered results: no new starts')
  // Започналите мачове приключват нормално, макар задържаните да надхвърлят границата.
  finish(env, 'c')
  eq(env.rt.getStats().retainedMatches, 3)
  ok(env.rt.getMatchResult('c') !== null)
  eq(env.rt.getStats().retentionRejections, 1)
  // Потвърждението освобождава мястото в задържаните (но мачът остава до освобождаването).
  for (const id of ['a', 'b', 'c']) {
    const note = notesOf(env, 'match-finished', id)[0]
    eq(env.rt.acknowledgeMatchResult(id, note.instance, note.revision).status, 'confirmed')
  }
  eq([env.rt.getStats().retainedMatches, env.rt.getStats().finishedConfirmed], [0, 3])
  start(env, 'e')
  start(env, 'f')
  eq(env.rt.getStats().matches, 6)
  // Пълна памет: най-рано потвърденият приключил мач се измества; задържани и активни — никога.
  start(env, 'g')
  eq([env.rt.getMatchInfo('a'), env.rt.getStats().evictions], [null, 1], 'the oldest confirmed result was evicted')
  start(env, 'h')
  start(env, 'i')
  eq(env.rt.getStats().finishedConfirmed, 0)
  eq(env.rt.startMatch({ matchId: 'j', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'capacity-exceeded' }, 'only active matches: no eviction')
  eq(env.rt.getStats().activeMatches, 6)
  // Повредените се броят като задържани.
  const faults = setup({ seed: 71, limits: { maxRetainedMatches: 1 } })
  start(faults, 'x')
  faults.scheduler.failSetTimer = () => true
  faults.clock.value = START + 1000
  faults.scheduler.turn()
  faults.scheduler.failSetTimer = null
  eq(info(faults, 'x').lifecycle, 'faulted')
  eq(faults.rt.startMatch({ matchId: 'y', playerIds: ['ann', 'bob'] }), { status: 'rejected', reason: 'retention-exceeded' })
  ok(faults.rt.releaseMatch('x'))
  eq(faults.rt.startMatch({ matchId: 'y', playerIds: ['ann', 'bob'] }).status, 'started', 'after the explicit release')
})

// ── [14] Запазване и едно финализиране ──────────────────────────────────────

check('[14] запазване на непредадените резултати и липса на двойно финализиране', () => {
  const env = setup({ seed: 80, limits: { maxMatches: 3 }, listener: () => undefined, acknowledge: false })
  for (const id of ['a', 'b', 'c']) start(env, id)
  endDeals(env)
  const notes = ['a', 'b', 'c'].map((id) => finish(env, id))
  const results = ['a', 'b', 'c'].map((id) => env.rt.getMatchResult(id))
  for (let attempt = 0; attempt < 5; attempt += 1) eq(env.rt.startMatch({ matchId: `n${attempt}`, playerIds: ['ann', 'bob'] }).status, 'rejected')
  env.scheduler.advanceBy(7 * 24 * 3600_000)
  eq(['a', 'b', 'c'].map((id) => env.rt.getMatchResult(id)), results, 'the undelivered results are never evicted or released automatically')
  // Повторено предаване: същият замразен резултат; повторни потвърждения; командите след края — отказани; без второ уведомление.
  for (let retry = 0; retry < 3; retry += 1) {
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      ok(env.rt.getMatchResult(id) === results[index], 'the same result object')
      env.rt.acknowledgeMatchResult(id, notes[index].instance, notes[index].revision)
      for (const actor of ['ann', 'bob']) eq(env.rt.submitClientCommand(id, actor, leaveCmd(id, actor)).status, 'rejected')
    }
  }
  eq(notesOf(env, 'match-finished').length, 3, 'exactly one finish notification per match')
  ok(results.every((result) => Object.isFrozen(result)))
  eq(env.rt.getStats().duplicateAcknowledgements, 6)
})

// ── [15] R1: подредена опашка ───────────────────────────────────────────────

check('[15] R1: просрочените срокове по реда на изтичане; отлагане най-много веднъж; без дублиране, загуба, busy loop и нови таймери на мач', () => {
  const budget = 5
  const env = setup({ seed: 90, limits: { maxSystemActionsPerTurn: budget, maxMatches: 200 } })
  // 100 мача със срокове, изтичащи през 1 ms (стартирани разпределено) — всички изтичат в един цикъл след голямо закъснение на event loop.
  const ids = Array.from({ length: 100 }, (_, index) => `p${index}`)
  for (const id of ids) {
    start(env, id)
    env.clock.value += 1
  }
  const dueOf = new Map(ids.map((id) => [id, info(env, id).timer.dueAt as number]))
  const order: string[] = []
  env.notes.length = 0
  const armedBefore = env.rt.getStats().timersArmed
  env.clock.value = START + 1000 + 200
  const firstTurn = env.scheduler.turn()
  eq(firstTurn, 100, 'all callbacks fired in one cycle (shuffled firing order is irrelevant)')
  eq(env.rt.getStats().overdueQueue, 100 - budget)
  eq(env.rt.getStats().maxOverdueQueue, 100 - budget)
  const turns = env.scheduler.advanceTo(env.clock.value)
  for (const note of env.notes) if (note.kind === 'match-updated' && note.action === 'deal-end') order.push(note.matchId)
  eq(order.length, 100, 'every deadline ran')
  eq(new Set(order).size, 100, 'exactly once')
  const dues = order.map((id) => dueOf.get(id)!)
  eq(dues, [...dues].sort((a, b) => a - b), 'in the order of the deadlines (the oldest first)')
  eq(env.rt.getStats().deferredCallbacks, 100 - budget, 'each deadline was deferred at most once')
  eq(turns, Math.ceil((100 - budget) / budget), 'one drain per cycle, no busy loop')
  eq(env.rt.getStats().maxTurnSystemLoad, budget)
  eq(env.rt.getStats().timersArmed - armedBefore, 100, 'exactly one new timer per match (its next deadline); no re-armed timer per deferral (the queue uses one shared drain timer)')
  eq([env.rt.getStats().overdueQueue, env.rt.getStats().activeGameTimers, gameTimerCount(env)], [0, 100, 100])
  // При равни срокове — по реда на постъпване (FIFO): 30 мача с един и същ срок.
  const same = setup({ seed: 91, limits: { maxSystemActionsPerTurn: 2 } })
  const sameIds = Array.from({ length: 30 }, (_, index) => `s${index}`)
  for (const id of sameIds) start(same, id)
  same.notes.length = 0
  same.clock.value = START + 1000
  same.scheduler.advanceTo(START + 1000)
  eq(same.notes.filter((note) => note.kind === 'match-updated').map((note) => note.matchId), sameIds, 'equal deadlines: first in, first out')
  // Отложен срок не изпреварва по-ранен: нов изтичащ срок при непразна опашка също влиза в нея.
  ok(same.rt.getStats().deferredCallbacks === 28)
})

// ── [16] R1: съгласуваност на опашката ──────────────────────────────────────

check('[16] R1 + отмяна: срок в опашката, отменен от ход, освобождаване, повреда и спиране — опашката остава съгласувана', () => {
  const env = setup({ seed: 95, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['a', 'b', 'c', 'd']) start(env, id)
  endDeals(env)
  // Всички на ход; сроковете за timeout изтичат заедно; бюджет 1 → три в опашката.
  const deadline = Math.max(...['a', 'b', 'c', 'd'].map((id) => info(env, id).timer.dueAt as number))
  env.clock.value = deadline
  const players = Object.fromEntries(['a', 'b', 'c', 'd'].map((id) => [id, cur(env, id)]))
  env.scheduler.turn()
  const queued = ['a', 'b', 'c', 'd'].filter((id) => info(env, id).timerQueued)
  eq(queued.length, 3)
  eq(env.rt.getStats().overdueQueue, 3)
  // Изтекъл човешки ход е отказан (срокът е изтекъл), но напускане на мач в опашката маха срока му от опашката.
  const [q1, q2, q3] = queued as [string, string, string]
  eq(env.rt.submitClientCommand(q1, players[q1]!, leaveCmd(q1, players[q1]!)).status, 'accepted')
  eq(info(env, q1).lifecycle, 'finished')
  eq(env.rt.getStats().overdueQueue, 2, 'the finished match left the queue')
  eq(env.rt.releaseMatch(q2), false, 'an active match with a queued deadline is not released')
  env.scheduler.advanceTo(env.clock.value)
  eq([q2, q3].map((id) => S(env, id).control[players[id]!]), ['bot', 'bot'], 'the queued timeouts ran exactly once')
  eq([env.rt.getStats().overdueQueue, gameTimerCount(env)], [0, 3])
  // Стоп при непразна опашка.
  const stop = setup({ seed: 96, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['x', 'y', 'z']) start(stop, id)
  stop.clock.value = START + 1000
  stop.scheduler.turn()
  eq(stop.rt.getStats().overdueQueue, 2)
  stop.rt.stop()
  eq([stop.rt.getStats().overdueQueue, stop.scheduler.pending().length, stop.scheduler.pendingImmediates()], [0, 0, 0])
  for (const id of ['x', 'y', 'z']) eq(stop.rt.getMatchInfo(id)!.timer, null)
  for (const id of ['x', 'y', 'z']) ok(stop.rt.releaseMatch(id), 'after the stop every match (also one that was queued) is released')
  eq([stop.rt.getStats().matches, stop.rt.getStats().activeMatches], [0, 0])
  // Повреда на мач, чийто срок чака в опашката: срокът напуска опашката, другите продължават.
  const fault = setup({ seed: 97, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['f1', 'f2', 'f3']) start(fault, id)
  fault.clock.value = START + 1000
  fault.scheduler.failSetTimer = (delay) => delay > 0 // f1 се изпълнява, но следващият му срок не може да бъде планиран → fail-closed
  fault.scheduler.turn()
  fault.scheduler.failSetTimer = null
  eq([info(fault, 'f1').lifecycle, fault.rt.getStats().overdueQueue], ['faulted', 2])
  fault.scheduler.advanceTo(fault.clock.value)
  eq(['f2', 'f3'].map((id) => [info(fault, id).lifecycle, info(fault, id).revision]), [['active', 2], ['active', 2]], 'the queued deadlines of the other matches ran')
  eq(fault.rt.getStats().overdueQueue, 0)
})

// ── [17] Продукционен вход и реални таймери ─────────────────────────────────

const countTimeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

check('[17] продукционен вход: задължителен получател; реални таймери при продължително претоварване — ред на сроковете, без загуба, без останали таймери', async () => {
  for (const options of [undefined, {}, { limits: {} }, { onNotification: null }, { onNotification: 'x' }]) {
    assert.throws(() => createDominoRuntime(options as Loose), (error: unknown) => error instanceof DominoRuntimeError && error.code === 'invalid-config')
    assertions += 1
  }
  const baseline = countTimeouts()
  // Вътрешният вход с реалните таймери на Node.js и бюджет 1: 300 мача, стартирани през ~1 ms → сроковете изтичат по-бързо от бюджета.
  const processed: Array<{ due: number; at: number }> = []
  const due = new Map<string, number>()
  let rt: DominoRuntime
  rt = createDominoRuntimeWithDependencies({ clock: createDominoMonotonicClock(), scheduler: createNodeDominoScheduler() }, {
    limits: { maxSystemActionsPerTurn: 1 },
    onNotification: (note) => {
      if (note.kind === 'match-started') due.set(note.matchId, rt.getMatchInfo(note.matchId)!.timer!.dueAt)
      if (note.kind === 'match-updated' && note.action === 'deal-end') processed.push({ due: due.get(note.matchId)!, at: rt.getMatchStateCopy(note.matchId)!.updatedAt })
    },
  })
  const MATCHES = 300
  for (let index = 0; index < MATCHES; index += 1) {
    eq(rt.startMatch({ matchId: `r${index}`, playerIds: ['ann', 'bob'] }).status, 'started')
    await sleep(1)
  }
  const deadline = Date.now() + 30_000
  while (processed.length < MATCHES && Date.now() < deadline) await sleep(25)
  eq(processed.length, MATCHES, 'every deadline ran')
  let inversions = 0
  for (let index = 1; index < processed.length; index += 1) if (processed[index]!.due < processed[index - 1]!.due) inversions += 1
  eq(inversions, 0, 'the deadlines ran in their order (no later deadline overtook an earlier one)')
  const stats = rt.getStats()
  eq(stats.deferredCallbacks <= MATCHES, true, `each deadline deferred at most once (${stats.deferredCallbacks})`)
  const lateness = processed.map((entry) => entry.at - entry.due).sort((a, b) => a - b)
  console.log(`        реални таймери, бюджет 1, ${MATCHES} мача: отложени ${stats.deferredCallbacks}, макс. опашка ${stats.maxOverdueQueue}, закъснение p50 ${lateness[Math.floor(lateness.length / 2)]} ms, max ${lateness.at(-1)} ms`)
  rt.stop()
  await sleep(30)
  eq([rt.getStats().activeGameTimers, rt.getStats().releaseTimers, rt.getStats().overdueQueue], [0, 0, 0])
  eq(countTimeouts(), baseline, 'no Node.js timer of the runtime is left')
  // Продукционният вход с получател: старт, края, потвърждение, освобождаване, спиране.
  const notes: DominoRuntimeNotification[] = []
  const product = createDominoRuntime({ onNotification: (note) => { notes.push(note) } })
  eq(product.startMatch({ matchId: 'p1', playerIds: ['ann', 'bob'] }).status, 'started')
  eq(product.submitClientCommand('p1', 'ann', leaveCmd('p1', 'ann')).status, 'accepted')
  const finished = notes.find((note) => note.kind === 'match-finished') as Loose
  eq(product.acknowledgeMatchResult('p1', finished.instance, finished.revision), { status: 'confirmed' })
  ok(product.releaseMatch('p1'))
  product.stop()
  await sleep(10)
  eq(countTimeouts(), baseline)
})

// ── [18] Изолация и документация ────────────────────────────────────────────

check('[18] изолация и документация: стабилизацията е описана; продуктовият код не ползва тестови помощници', () => {
  const core = readFileSync(resolve(__dirname, '../src/games/domino/runtime/dominoRuntimeCore.ts'), 'utf8')
  ok(!/dominoTest|createSeeded|console\.|process\.on/.test(core), 'the core has no test helpers, logging or process handlers')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['check:domino-runtime-hardening', 'acknowledgeMatchResult', 'maxClientCommandsPerActorPerTurn', 'maxRetainedMatches', 'retention-exceeded', 'not-participant', 'scheduler-failure', 'опашка на просрочените срокове', 'GC', 'releaseRefusals', 'listenerContractErrors', '26.12']) ok(doc.includes(phrase), `docs: missing "${phrase}"`)
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-runtime-hardening'], 'tsx scripts/checkDominoRuntimeHardening.ts')
  // getDominoNextDueAction остава единственият източник на сроковете (runtime не изчислява срокове сам).
  ok(core.includes('getDominoNextDueAction(') && typeof getDominoNextDueAction === 'function')
})

// ── [19] B: releaseMatch и непотвърденият резултат ─────────────────────────

check('[19] B: releaseMatch не освобождава непотвърден резултат (pending, failed, незавършен Promise, спрян runtime); само след потвърждение', async () => {
  const variants: Array<[string, (note: DominoRuntimeNotification) => unknown]> = [
    ['pending', () => undefined],
    ['failed', (note) => { if (note.kind === 'match-finished') throw new Error('down') }],
    ['hanging', () => new Promise(() => undefined)],
  ]
  for (const [label, listener] of variants) {
    const env = setup({ seed: 200, listener, acknowledge: false })
    start(env, 'm1')
    start(env, 'm2', ['cid', 'dan'])
    endDeals(env)
    const note = finish(env, 'm1')
    await sleep(5)
    const before = { info: info(env, 'm1'), result: env.rt.getMatchResult('m1'), stats: env.rt.getStats(), list: env.rt.listUndeliveredResults() }
    eq(before.info.resultDelivery, label === 'failed' ? 'failed' : 'pending', label)
    eq(env.rt.releaseMatch('m1'), false, `${label}: an unconfirmed result is not released`)
    const after = { info: info(env, 'm1'), result: env.rt.getMatchResult('m1'), stats: env.rt.getStats(), list: env.rt.listUndeliveredResults() }
    ok(after.result === before.result, `${label}: the same result`)
    eq([after.info.revision, after.info.lifecycle, after.info.resultDelivery], [before.info.revision, 'finished', before.info.resultDelivery])
    eq([after.stats.matches, after.stats.finishedUndelivered, after.stats.retainedMatches, after.stats.released], [before.stats.matches, before.stats.finishedUndelivered, before.stats.retainedMatches, before.stats.released], `${label}: the counters are unchanged`)
    eq(after.stats.releaseRefusals, before.stats.releaseRefusals + 1)
    eq(after.list.map((entry) => entry.matchId), ['m1'], `${label}: still listed as undelivered`)
    ok(env.rt.getDelivery('m1', null) !== null, `${label}: the match stays accessible`)
    // Спрян runtime: пак отказ; потвърждение след спирането → освобождаване.
    env.rt.stop()
    eq(env.rt.releaseMatch('m1'), false, `${label}: refused also after the stop`)
    ok(env.rt.getMatchResult('m1') === before.result)
    eq(env.rt.releaseMatch('m2'), true, 'after the stop an active match (no result) is released')
    eq(env.rt.acknowledgeMatchResult('m1', note.instance, note.revision), { status: 'confirmed' })
    eq(env.rt.releaseMatch('m1'), true, `${label}: released after the acknowledgement`)
    eq([env.rt.getStats().matches, env.rt.getStats().retainedMatches, env.rt.listUndeliveredResults().length], [0, 0, 0])
  }
  // Потвърден резултат: изрично освобождаване на работещ runtime.
  const confirmed = setup({ seed: 201 })
  start(confirmed, 'c')
  endDeals(confirmed)
  finish(confirmed, 'c')
  eq(info(confirmed, 'c').resultDelivery, 'confirmed')
  eq(confirmed.rt.releaseMatch('c'), true)
  // Повреден мач без краен резултат: отделната политика (изрично освобождаване).
  const faulted = setup({ seed: 202 })
  start(faulted, 'f')
  faulted.scheduler.failSetTimer = () => true
  faulted.clock.value = START + 1000
  faulted.scheduler.turn()
  faulted.scheduler.failSetTimer = null
  eq([info(faulted, 'f').lifecycle, info(faulted, 'f').result], ['faulted', null], 'a faulted match never holds a final result')
  eq(faulted.rt.releaseMatch('f'), true)
  // Повреда настъпва само в активен мач: приключил мач с непотвърден резултат не може да стане „повреден“ и да заобиколи защитата.
  const late = setup({ seed: 203, listener: () => undefined, acknowledge: false })
  start(late, 'l')
  endDeals(late)
  const lateNote = finish(late, 'l')
  late.scheduler.failSetTimer = () => true
  late.scheduler.failClearTimer = true
  late.scheduler.advanceBy(RETENTION * 3)
  late.scheduler.failSetTimer = null
  late.scheduler.failClearTimer = false
  eq([info(late, 'l').lifecycle, info(late, 'l').resultDelivery, late.rt.releaseMatch('l')], ['finished', 'pending', false])
  ok(late.rt.getMatchResult('l') === lateNote.result)
})

// ── [20] A: трайно отказващ setImmediate ───────────────────────────────────

check('[20] A: трайно отказващ setImmediate — резервно setTimer(0); 2000 срока по 64 на цикъл и 5000 команди на подател по 4 на цикъл', () => {
  const env = setup({ seed: 210 })
  for (let index = 0; index < 2000; index += 1) start(env, `s${index}`, [`s${index}-a`, `s${index}-b`])
  env.scheduler.failSetImmediate = true
  env.clock.value = START + 1000
  let cycles = 0
  let maxPerCycle = 0
  let previous = 0
  while (cycles < 100) {
    env.scheduler.turn()
    cycles += 1
    const accepted = env.rt.getStats().systemAccepted
    maxPerCycle = Math.max(maxPerCycle, accepted - previous)
    previous = accepted
    if (env.rt.getStats().overdueQueue === 0 && accepted >= 2000) break
  }
  eq(env.rt.getStats().systemAccepted, 2000, 'every deadline ran')
  ok(Array.from({ length: 2000 }, (_, index) => info(env, `s${index}`).revision).every((revision) => revision === 2), 'exactly once')
  eq([maxPerCycle, env.rt.getStats().maxTurnSystemLoad], [64, 64], 'the system budget stays in force')
  eq(env.rt.getStats().deferredCallbacks, 2000 - 64)
  eq(cycles, 1 + Math.ceil((2000 - 64) / 64), 'one drain per cycle, no busy loop')
  // 5000 команди на един подател в един цикъл.
  let processed = 0
  for (let index = 0; index < 5000; index += 1) if ((env.rt.submitClientCommand('s0', 's0-a', junk('s0', 's0-a', index)) as Loose).reason !== 'overloaded') processed += 1
  eq(processed, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'the actor budget stays in force')
  // Общ бюджет: 600 различни податели-участници в един цикъл.
  env.scheduler.turn()
  let total = 0
  for (let index = 0; index < 300; index += 1) for (const actor of [`s${index}-a`, `s${index}-b`]) if ((env.rt.submitClientCommand(`s${index}`, actor, junk(`s${index}`, actor)) as Loose).reason !== 'overloaded') total += 1
  eq(total, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerTurn, 'the total budget stays in force')
  // Възстановяване.
  env.scheduler.failSetImmediate = false
  env.scheduler.turn()
  env.rt.submitClientCommand('s0', 's0-a', junk('s0', 's0-a'))
  nextCycle(env)
  let recovered = 0
  for (let index = 0; index < 10; index += 1) if ((env.rt.submitClientCommand('s0', 's0-a', junk('s0', 's0-a', index)) as Loose).reason !== 'overloaded') recovered += 1
  eq(recovered, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn)
  env.rt.stop()
  eq([env.scheduler.pending().length, env.scheduler.pendingImmediates(), env.rt.getStats().activeGameTimers], [0, 0, 0], 'no timer left')
})

// ── [21] A: отказ и на резервния механизъм ─────────────────────────────────

check('[21] A: отказ и на setImmediate, и на setTimer(0) — бюджетите не отпадат (fail-closed), сроковете се пазят, възстановяване без загуба и дублиране', () => {
  const env = setup({ seed: 220, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['a', 'b', 'c']) start(env, id)
  env.clock.value += 500
  start(env, 'd') // по-късен срок: зареден Node таймер — вътрешен повод за нов опит
  env.scheduler.failSetImmediate = true
  env.scheduler.failSetTimer = (delay) => delay === 0
  env.clock.value = START + 1000
  env.scheduler.turn()
  eq(['a', 'b', 'c'].map((id) => info(env, id).revision), [2, 1, 1], 'one action (budget 1)')
  eq(['b', 'c'].map((id) => [info(env, id).lifecycle, info(env, id).timerQueued]), [['active', true], ['active', true]], 'the waiting deadlines are kept in the queue')
  // Бюджетите остават изчерпани (няма подновяване) — fail-closed, не неограничени.
  for (let cycle = 0; cycle < 5; cycle += 1) {
    env.scheduler.turn()
    nextCycle(env)
  }
  eq(['b', 'c'].map((id) => info(env, id).revision), [1, 1], 'no system action beyond the budget while nothing can refresh it')
  let processed = 0
  for (let index = 0; index < 50; index += 1) {
    if ((env.rt.submitClientCommand('a', 'ann', junk('a', 'ann', index)) as Loose).reason !== 'overloaded') processed += 1
    if (index % 10 === 0) env.scheduler.turn()
  }
  eq(processed, DOMINO_RUNTIME_DEFAULT_LIMITS.maxClientCommandsPerActorPerTurn, 'the actor budget is not refreshed while the scheduler is down: overloaded')
  eq(env.rt.submitClientCommand('a', 'bob', junk('a', 'bob')).status, 'rejected', 'never runtime-busy')
  ok(env.rt.getStats().busyRejections === 0)
  // Възстановяване: следващата активност планира подновяването и опашката; всеки срок — точно веднъж.
  env.scheduler.failSetImmediate = false
  env.scheduler.failSetTimer = null
  env.rt.submitClientCommand('a', 'bob', junk('a', 'bob'))
  env.scheduler.advanceTo(env.clock.value)
  for (let index = 0; index < 5; index += 1) env.scheduler.turn()
  eq(['a', 'b', 'c'].map((id) => [info(env, id).lifecycle, info(env, id).revision]), [['active', 2], ['active', 2], ['active', 2]], 'recovered: every queued deadline ran exactly once')
  eq(env.rt.getStats().overdueQueue, 0)
  // Без вътрешен повод (никакъв зареден таймер): изпълнението не може да бъде гарантирано → явен fail-closed на чакащите мачове.
  const none = setup({ seed: 221, limits: { maxSystemActionsPerTurn: 1 } })
  for (const id of ['x', 'y']) start(none, id)
  none.scheduler.failSetImmediate = true
  none.scheduler.failSetTimer = () => true
  none.clock.value = START + 1000
  none.scheduler.turn()
  none.scheduler.failSetImmediate = false
  none.scheduler.failSetTimer = null
  eq(['x', 'y'].map((id) => [info(none, id).lifecycle, info(none, id).faultCode]), [['faulted', 'scheduler-failure'], ['faulted', 'scheduler-failure']])
  eq([none.rt.getStats().overdueQueue, none.rt.getStats().activeGameTimers], [0, 0])
  eq(none.rt.startMatch({ matchId: 'z', playerIds: ['ann', 'bob'] }).status, 'started', 'the runtime is usable again')
})

// ── [22] C: договорът на получателя ────────────────────────────────────────

check('[22] C: получатели — синхронно изключение, отхвърлен Promise, async, thenable с хвърлящ then, then с отхвърлен Promise (сценарият от одита), подклас на Promise; късна грешка след потвърждение', async () => {
  const unhandled: unknown[] = []
  const uncaught: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  const onUncaught = (error: unknown): void => { uncaught.push(error) }
  process.on('unhandledRejection', onUnhandled)
  process.on('uncaughtExceptionMonitor', onUncaught)
  try {
    let thenCalls = 0
    class EvilPromise<T> extends Promise<T> {
      override then<A = T, B = never>(): Promise<A | B> {
        thenCalls += 1
        return Promise.reject(new Error('evil then')) as Promise<A | B>
      }
    }
    const cases: Array<[string, (note: DominoRuntimeNotification) => unknown, string]> = [
      ['sync throw', (note) => { if (note.kind === 'match-finished') throw new Error('sync') }, 'failed'],
      ['rejected promise', (note) => (note.kind === 'match-finished' ? Promise.reject(new Error('rejected')) : undefined), 'failed'],
      ['async throw', async (note) => { if (note.kind === 'match-finished') throw new Error('async') }, 'failed'],
      ['async ok', async () => 'stored', 'pending'],
      ['thenable, throwing then', (note) => (note.kind === 'match-finished' ? { then: () => { thenCalls += 1; throw new Error('then') } } : undefined), 'failed'],
      ['thenable, then returns a rejected promise (audit)', (note) => (note.kind === 'match-finished' ? { then: () => { thenCalls += 1; return Promise.reject(new Error('derived')) } } : undefined), 'failed'],
      ['throwing then getter', (note) => (note.kind === 'match-finished' ? Object.defineProperty({}, 'then', { get: () => { throw new Error('getter') } }) : undefined), 'failed'],
      ['promise subclass with an evil then', (note) => (note.kind === 'match-finished' ? new EvilPromise((_, reject) => reject(new Error('evil'))) : undefined), 'failed'],
      ['plain value', () => 42, 'pending'],
    ]
    for (const [label, listener, expected] of cases) {
      const env = setup({ seed: 230, listener, acknowledge: false })
      start(env, 'm')
      endDeals(env)
      finish(env, 'm')
      await sleep(10)
      eq(info(env, 'm').resultDelivery, expected, label)
      ok(env.rt.getMatchResult('m') !== null, `${label}: the result is kept`)
      eq(env.rt.startMatch({ matchId: 'n', playerIds: ['ann', 'bob'] }).status, 'started', `${label}: the runtime is not blocked`)
    }
    eq(thenCalls, 0, 'a foreign or overridden then is never called')
    // Късна грешка след потвърждение (синхронно потвърждение в получателя, после отказ на Promise и синхронно изключение).
    let rejectLater: (reason: unknown) => void = () => undefined
    const late = setup({
      seed: 231,
      acknowledge: false,
      listener: (note, self) => {
        if (note.kind !== 'match-finished') return undefined
        self.rt.acknowledgeMatchResult(note.matchId, note.instance, note.revision)
        return new Promise((_, reject) => { rejectLater = reject })
      },
    })
    start(late, 'l')
    endDeals(late)
    finish(late, 'l')
    rejectLater(new Error('late'))
    await sleep(10)
    eq([info(late, 'l').resultDelivery, info(late, 'l').releaseScheduled], ['confirmed', true], 'a late error never cancels a confirmed result')
    const thrower = setup({ seed: 232, acknowledge: false, listener: (note, self) => { if (note.kind === 'match-finished') { self.rt.acknowledgeMatchResult(note.matchId, note.instance, note.revision); throw new Error('after ack') } } })
    start(thrower, 't')
    endDeals(thrower)
    finish(thrower, 't')
    eq(info(thrower, 't').resultDelivery, 'confirmed')
    await sleep(20)
    eq([unhandled.length, uncaught.length], [0, 0], 'no unhandledRejection and no uncaught exception')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    process.off('uncaughtExceptionMonitor', onUncaught)
  }
})

// ── [23] Resume при чакащ bot-act ───────────────────────────────────────────

check('[23] resume при bot-act, който чака в опашката: същото решение като двигателя, срокът напуска опашката, bot-act не се изпълнява', () => {
  for (const lateBy of [0, 50, 5000]) {
    const env = setup({ seed: 4, limits: { maxSystemActionsPerTurn: 1 } })
    for (const id of ['x', 'y']) start(env, id, [`${id}a`, `${id}b`])
    endDeals(env)
    env.scheduler.advanceTo(Math.max(info(env, 'x').timer.dueAt, info(env, 'y').timer.dueAt))
    for (const id of ['x', 'y']) {
      const player = cur(env, id)
      if (S(env, id).control[player] === 'human') env.rt.submitClientCommand(id, player, cmdFor(env, id, player))
    }
    nextCycle(env)
    eq(['x', 'y'].map((id) => info(env, id).timer.kind), ['bot-act', 'bot-act'])
    env.clock.value = Math.max(info(env, 'x').timer.dueAt, info(env, 'y').timer.dueAt) + lateBy
    env.scheduler.turn()
    const queued = ['x', 'y'].find((id) => info(env, id).timerQueued)!
    ok(queued !== undefined, 'one bot-act waits in the queue')
    const state = S(env, queued)
    const seat = state.round.currentPlayerId!
    const command = { type: 'resume', matchId: queued, playerId: seat, controlEpoch: state.controlEpoch[seat] }
    const direct = applyDominoClientCommand(state, command, { actorId: seat, now: env.clock.value })
    const result = env.rt.submitClientCommand(queued, seat, command)
    eq(result.status, direct.status, `lateBy ${lateBy}: the runtime decides like the engine`)
    if (direct.status === 'accepted') eq(S(env, queued), direct.state)
    eq([info(env, queued).timerQueued, env.rt.getStats().overdueQueue], [false, 0], 'the queued deadline left the queue')
    const revision = info(env, queued).revision
    env.scheduler.advanceTo(env.clock.value)
    eq(info(env, queued).revision, revision, 'the cancelled bot-act never runs')
    eq(env.notes.filter((note) => note.kind === 'match-updated' && note.matchId === queued && note.action === 'bot-act').length, 0)
  }
})

// ── [24] 2000 едновременни срока ────────────────────────────────────────────

check('[24] 2000 едновременно дължими срока (границите по подразбиране): точно веднъж, по реда на сроковете, без загубени резултати и останали таймери', () => {
  const env = setup({ seed: 240, listener: () => undefined, acknowledge: false })
  const n = 2000
  for (let index = 0; index < n; index += 1) {
    start(env, `p${index}`, [`p${index}-a`, `p${index}-b`])
    if (index % 100 === 99) env.clock.value += 1
  }
  const due = new Map(Array.from({ length: n }, (_, index) => [`p${index}`, info(env, `p${index}`).timer.dueAt as number]))
  env.notes.length = 0
  env.clock.value = START + 1000 + 50
  let cycles = 0
  do {
    env.scheduler.turn()
    cycles += 1
  } while (env.rt.getStats().overdueQueue > 0 && cycles < 100)
  const order = env.notes.filter((note) => note.kind === 'match-updated' && note.action === 'deal-end').map((note) => note.matchId)
  eq([order.length, new Set(order).size], [n, n], 'exactly once')
  const dues = order.map((id) => due.get(id)!)
  eq(dues, [...dues].sort((a, b) => a - b), 'the oldest deadlines first')
  eq([env.rt.getStats().deferredCallbacks, env.rt.getStats().maxOverdueQueue, env.rt.getStats().maxTurnSystemLoad, cycles], [n - 64, n - 64, 64, 1 + Math.ceil((n - 64) / 64)])
  // Всички приключват без потвърждение: нито един резултат не се губи.
  for (let index = 0; index < n; index += 1) {
    eq(env.rt.submitClientCommand(`p${index}`, `p${index}-a`, leaveCmd(`p${index}`, `p${index}-a`)).status, 'accepted')
    if (index % 200 === 199) nextCycle(env) // общият бюджет (256) за цикъл
  }
  eq([env.rt.getStats().finishedUndelivered, env.rt.listUndeliveredResults().length], [n, n], 'every result is kept')
  env.rt.stop()
  let refused = 0
  for (let index = 0; index < n; index += 1) if (!env.rt.releaseMatch(`p${index}`)) refused += 1
  eq(refused, n, 'no unconfirmed result is released, also after the stop')
  eq([env.scheduler.pending().length, env.scheduler.pendingImmediates(), env.rt.getStats().activeGameTimers, env.rt.getStats().releaseTimers], [0, 0, 0, 0], 'no timer left')
})

// ── Изпълнение ──────────────────────────────────────────────────────────────

const only = (process.env.DOMINO_HARDENING_ONLY ?? '').split(',').filter((value) => value !== '')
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
console.log(`\nDomino runtime hardening (check:domino-runtime-hardening): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

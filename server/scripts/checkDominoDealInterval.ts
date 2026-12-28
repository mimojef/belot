/**
 * checkDominoDealInterval — интервалът за раздаване на Домино (последователно раздаване „плочка по плочка“): сървърът го фиксира при старта на мача, първият ход (и таймерът му) започва в края му.
 * Чист двигател + runtime с изкуствен часовник; без мрежа и без файлове. Само целеви проверки.
 *
 *   [1]  Стойности: продуктовият интервал 1,6 s (двама) / 2,2 s (четирима); двигателят без параметър пази неутралните 1000 ms
 *   [2]  Runtime: продуктовият вход (createDominoRuntime) стартира мачовете с 1,6 s / 2,2 s; тестовият вход без политика — с неутралните 1000 ms; заявката за старт НЕ приема dealMs (непроменено)
 *   [3]  Раздаването тече точно `dealMs`: срокът на таймера, отказ на игрови команди ('deal-in-progress'), `deal-end` в края; първият ход (и таймерът му) започва В края на раздаването
 *   [4]  Всеки следващ рунд се раздава със същия интервал (и след напускане/елиминиране — интервалът остава фиксираният при старта)
 *   [5]  Старите мачове (преди промяната) пазят записаните 1000 ms
 *
 * Пускане: npm run check:domino-deal-interval (от папка server)
 */
import { strict as assert } from 'node:assert'
import {
  DOMINO_DEAL_MS_2_PLAYERS,
  DOMINO_DEAL_MS_4_PLAYERS,
  DOMINO_DEFAULT_DEAL_MS,
  DOMINO_DEFAULT_ROUND_PAUSE_MS,
  DOMINO_PRODUCT_ROUND_PAUSE_MS,
  DOMINO_MAX_DEAL_MS,
  dominoDealMsForPlayers,
  findDominoMatchViolations,
  startDominoMatch,
  type DominoMatchState,
} from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { Table, idsFor, seeded } from './dominoTestTable.js'

let passed = 0
let failed = 0
let assertions = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function ok(condition: boolean, message: string): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any

const START = 7_000_000
function setup(seed: number, withPolicy = false): { rt: DominoRuntime; clock: FakeClock; scheduler: FakeScheduler } {
  const clock = new FakeClock(START)
  const scheduler = new FakeScheduler(clock)
  const rt = createDominoRuntimeWithDependencies({ clock, scheduler, random: createSeededDominoRandomSourceForTests(seed), seedSource: createSeededDominoRandomSourceForTests(seed + 7), seatRandom: createSeededDominoRandomSourceForTests(seed + 13), ...(withPolicy ? { dealMsFor: dominoDealMsForPlayers } : {}) }, {})
  return { rt, clock, scheduler }
}
const stateOf = (rt: DominoRuntime, id = 'm1'): DominoMatchState => rt.getMatchStateCopy(id)!

check('[1] стойности: продуктовият интервал 1,6 s (двама) / 2,2 s (четирима); двигателят без параметър пази неутралните 1000 ms', () => {
  eq([DOMINO_DEAL_MS_2_PLAYERS, DOMINO_DEAL_MS_4_PLAYERS], [1600, 2200], 'the constants')
  eq([dominoDealMsForPlayers(2), dominoDealMsForPlayers(4)], [1600, 2200], 'by player count')
  eq(DOMINO_DEFAULT_DEAL_MS, 1000, 'the neutral engine default is unchanged')
  for (const n of [2, 4] as const) {
    const state = startDominoMatch({ matchId: `d${n}`, playerIds: idsFor(n), random: seeded(n), now: START })
    eq(state.config.dealMs, 1000, `${n} players: no parameter → the neutral engine default`)
  }
  ok(dominoDealMsForPlayers(4) <= DOMINO_MAX_DEAL_MS, 'within the engine limit')
})

check('[2] runtime: продуктовият вход стартира мачовете с 1,6 s / 2,2 s; тестовият вход без политика — с неутралните 1000 ms; заявката за старт не приема dealMs', () => {
  // Продуктовият вход (реален монотонен часовник): мачовете се стартират с интервала по брой играчи.
  const product = createDominoRuntime({ onNotification: () => { /* без значение */ } })
  for (const [id, ids, expected] of [['p2', ['ann', 'bob'], 1600], ['p4', ['ann', 'bob', 'cid', 'dan'], 2200]] as const) {
    eq((product.startMatch({ matchId: id, playerIds: [...ids] }) as Loose).status, 'started', `product ${id}: start`)
    const state = product.getMatchStateCopy(id)!
    eq(state.config.dealMs, expected, `product ${id}: the deal interval`)
    eq((state.timing as Loose).endsAt - (state.timing as Loose).startedAt, expected, `product ${id}: the deal timing`)
    ok(findDominoMatchViolations(state).length === 0, `product ${id}: a valid state`)
  }
  // Тестов вход без политика: неутралната стойност (старите проверки на runtime остават верни).
  const plain = setup(2)
  eq((plain.rt.startMatch({ matchId: 'm1', playerIds: ['ann', 'bob'] }) as Loose).status, 'started')
  eq(stateOf(plain.rt).config.dealMs, 1000, 'no policy: the neutral engine default')
  // Със зависимостта: същото като продукта.
  const policy = setup(3, true)
  eq((policy.rt.startMatch({ matchId: 'm1', playerIds: ['ann', 'bob', 'cid', 'dan'] }) as Loose).status, 'started')
  eq(stateOf(policy.rt).config.dealMs, 2200, 'with the policy: 4 players → 2.2 s')
  // Заявката за старт НЕ приема dealMs (границата на runtime е непроменена) — и зависимостта се валидира.
  const guard = setup(4)
  for (const request of [{ matchId: 'g', playerIds: ['ann', 'bob'], dealMs: 1600 }, { matchId: 'g', playerIds: ['ann', 'bob'], dealMs: 1 }]) eq(guard.rt.startMatch(request as Loose), { status: 'rejected', reason: 'invalid-request' } as Loose, 'dealMs is not a start-request field')
  let threw = false
  try { createDominoRuntimeWithDependencies({ clock: new FakeClock(START), scheduler: new FakeScheduler(new FakeClock(START)), dealMsFor: 1600 as unknown as (n: number) => number }, {}) } catch { threw = true }
  ok(threw, 'a non-function dealMsFor is refused as an invalid configuration')
})

check('[3] раздаването тече точно dealMs: таймер, отказ на команди, deal-end в края; първият ход (и таймерът му) започва В края на раздаването', () => {
  for (const [n, dealMs] of [[2, 1600], [4, 2200]] as const) {
    const { rt, clock, scheduler } = setup(10 + n, true)
    const ids = idsFor(n)
    eq((rt.startMatch({ matchId: 'm1', playerIds: ids, turnSeconds: 10 }) as Loose).status, 'started')
    const dealing = stateOf(rt)
    eq(dealing.timing, { kind: 'deal', roundNo: 1, startedAt: START, endsAt: START + dealMs }, `${n} players: the deal interval`)
    eq(rt.getMatchInfo('m1')!.timer, { kind: 'deal-end', dueAt: START + dealMs }, 'the runtime schedules deal-end at the end of the deal')
    const starter = dealing.round.currentPlayerId!
    const early = (rt.submitClientCommand('m1', starter, { type: 'place', matchId: 'm1', playerId: starter, roundNo: 1, turnSeq: 1, step: 0, tile: 27 }) as Loose)
    eq([early.status, early.reason], ['rejected', 'deal-in-progress'], 'no game action during the deal')
    scheduler.advanceTo(START + dealMs - 1)
    eq(stateOf(rt).timing!.kind, 'deal', 'still dealing one millisecond before the end')
    clock.value = START + dealMs
    scheduler.advanceTo(START + dealMs)
    const turn = stateOf(rt).timing as Loose
    eq([turn.kind, turn.startedAt, turn.deadlineAt], ['turn', START + dealMs, START + dealMs + 10_000], `${n} players: the first turn and its timer start exactly when the deal ends`)
  }
})

check('[4] всеки следващ рунд се раздава със същия интервал — и след напускане (интервалът остава фиксираният при старта)', () => {
  for (const [n, dealMs] of [[2, 1600], [4, 2200]] as const) {
    const table = new Table(n, 9 + n, { matchId: `rounds-${n}`, turnSeconds: 10, dealMs, targetScore: 400 })
    let rounds = 1
    let guard = 0
    if (n === 4) { table.until((s) => s.timing !== null && s.timing.kind === 'turn'); table.apply({ kind: 'leave', playerId: 'dan', at: table.state.updatedAt + 5 }) }
    while (rounds < 3 && table.state.phase !== 'finished' && guard < 6000) {
      guard += 1
      const timing = table.state.timing!
      if (timing.kind === 'deal') eq(timing.endsAt - timing.startedAt, dealMs, `${n} players, round ${table.state.roundNo}: the same interval`)
      const before = table.state.roundNo
      table.until((s) => s.roundNo !== before && s.timing !== null && s.timing.kind === 'deal', 6000)
      if (table.state.roundNo !== before) rounds += 1
    }
    ok(rounds >= 3, `${n} players: reached round 3 (${rounds})`)
    if (n === 4) eq(table.state.round.playerOrder.length, 3, 'a round after a departure is dealt to the remaining 3 players with the same fixed interval')
    const last = table.state.timing!
    eq(last.kind === 'deal' ? last.endsAt - last.startedAt : dealMs, dealMs, `${n} players: last interval`)
  }
})

check('[5] старите мачове (преди промяната) пазят записаните 1000 ms', () => {
  const table = new Table(2, 3, { matchId: 'old', turnSeconds: 10, dealMs: 1000 })
  eq(table.state.config.dealMs, 1000)
  const timing = table.state.timing as Loose
  eq(timing.endsAt - timing.startedAt, 1000, 'the old interval is kept')
  ok(findDominoMatchViolations(table.state).length === 0, 'still a valid state')
})

check('[6] пауза между рундовете: продуктовият вход 7,64 s = кацане 480 ms + звук 160 ms + надпис 2 s + таблото 5 s; без политика — неутралните 5 s; фиксирана в мача; важи за всяка пауза', () => {
  eq([DOMINO_DEFAULT_ROUND_PAUSE_MS, DOMINO_PRODUCT_ROUND_PAUSE_MS], [5000, 480 + 160 + 2000 + 5000], 'the constants')
  const product = createDominoRuntime({ onNotification: () => { /* без значение */ } })
  eq((product.startMatch({ matchId: 'pp', playerIds: ['ann', 'bob'] }) as Loose).status, 'started')
  eq(product.getMatchStateCopy('pp')!.config.roundPauseMs, DOMINO_PRODUCT_ROUND_PAUSE_MS, 'product: the round pause')
  const plain = setup(21)
  eq((plain.rt.startMatch({ matchId: 'm1', playerIds: ['ann', 'bob'] }) as Loose).status, 'started')
  eq(stateOf(plain.rt).config.roundPauseMs, 5000, 'no policy: the neutral pause')
  // зависимостта се валидира
  for (const bad of [0, -1, 1.5, 60_001, Number.NaN, '8000']) {
    let threw = false
    try { createDominoRuntimeWithDependencies({ clock: new FakeClock(START), scheduler: new FakeScheduler(new FakeClock(START)), roundPauseMs: bad as unknown as number }, {}) } catch { threw = true }
    ok(threw, `roundPauseMs ${String(bad)} is refused`)
  }
  // Продуктовата пауза в реален мач: всяка пауза е точно 7640 ms и следващият рунд започва в края ѝ; точкуването/правилата са същите (паузата не влиза в тях).
  for (const n of [2, 4] as const) {
    const table = new Table(n, 31 + n, { matchId: `pause-${n}`, turnSeconds: 10, targetScore: 400, roundPauseMs: DOMINO_PRODUCT_ROUND_PAUSE_MS })
    let pauses = 0
    for (let guard = 0; guard < 50 && pauses < 2 && table.state.phase !== 'finished'; guard += 1) {
      table.until((s) => s.phase === 'round-pause' && s.timing !== null && s.timing.kind === 'pause', 6000)
      const timing = table.state.timing as Loose
      eq(timing.endsAt - timing.startedAt, DOMINO_PRODUCT_ROUND_PAUSE_MS, `${n} players: the round pause`)
      eq(table.state.config.roundPauseMs, DOMINO_PRODUCT_ROUND_PAUSE_MS)
      pauses += 1
      table.until((s) => s.phase === 'round-active' && s.roundNo > (timing.roundNo as number), 6000)
    }
    ok(pauses >= 2, `${n} players: two pauses`)
  }
})

console.log(`\nDomino deal interval: ${passed} passed, ${failed} failed (${assertions} assertions)`)
process.exit(failed === 0 ? 0 : 1)

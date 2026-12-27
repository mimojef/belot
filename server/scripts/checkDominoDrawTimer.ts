/**
 * checkDominoDrawTimer — отделен срок от 30 секунди за ЗАДЪЛЖИТЕЛНО теглене от купчината (Домино; чист двигател + runtime с изкуствен часовник; без реално време и мрежа).
 *
 *   [1]  Срокът при начало на хода: задължително теглене → общите 30 s (при всяко от петте времена за ход на масата); иначе — времето за ход на масата
 *   [2]  Общ срок: всяка изтеглена плочка НЕ го рестартира; на срока — изтекъл; в последната милисекунда — навреме; срокът за поставяне не тече
 *   [3]  Допустима плочка → пълно време за поставяне от момента на тегленето (същият ход) — независимо от оставащото време за теглене
 *   [4]  Изтичане на срока за теглене → ботът поема и довършва хода; преди срока — 'too-early'; теглено по средата не отлага изтичането
 *   [5]  Скоростта на ботовете е непроменена (реакция 1–2 s от независим оракул) при ход, започнал с теглене и без него
 *   [6]  Изчерпана купчина: без срок за теглене (4 играча — купчина няма; 2 играча — тегленето на последната плочка без ход → автоматичен пас, нов ход с нов срок)
 *   [7]  Валидатор: повредени/остарели времена се отказват; състояние, записано преди отделния срок, остава валидно
 *   [8]  Рестарт/reconnect: JSON, компенсация на времето при престой и изглед — същият срок (не се рестартира); продължаването е еднакво
 *   [9]  Заместено място, връщане и напускане в ход със задължително теглене
 *   [10] Runtime с изкуствен часовник: таймерът се планира на 30 s, прережда се при допустима плочка и при изтичане ботът поема
 *   [11] Документация
 *
 * Пускане: npm run check:domino-draw-timer (от папка server)
 */
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_DRAW_SECONDS,
  DOMINO_TURN_SECONDS_OPTIONS,
  computeDominoTurnOptions,
  createDominoMatchView,
  createDominoRoundView,
  findDominoMatchViolations,
  getDominoNextDueAction,
  mustDominoRoundDraw,
  type DominoBotDecision,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoTurnSeconds,
} from '../src/games/domino/engine/index.js'
import { shiftDominoMatchTime } from '../src/games/domino/persistence/dominoSnapshotTime.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { chooseDominoFallbackBotDecision } from '../src/games/domino/engine/index.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'
import { Table, accepted, client, system } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DRAW_MS = 30_000 // независима константа на оракула (не се чете от кода)

let passed = 0
let failed = 0
let assertions = 0
function check(label: string, fn: () => void): void {
  const started = Date.now()
  try { fn(); passed += 1; console.log(`  PASS  ${label} (${((Date.now() - started) / 1000).toFixed(1)} s)`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function ok(condition: boolean, message: string): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }
type Loose = any // eslint-disable-line @typescript-eslint/no-explicit-any
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const rejected = (result: Loose): Loose => { if (result.status !== 'rejected') throw new Error(`expected a rejection, got ${result.status}`); return result }

// ── Помощници ─────────────────────────────────────────────────────────────────
const turnOf = (state: DominoMatchState): Loose => { if (state.timing === null || state.timing.kind !== 'turn') throw new Error('turn timing expected'); return state.timing }
const moverOf = (state: DominoMatchState): string => state.round.currentPlayerId!
const humanOnTurn = (state: DominoMatchState): boolean => state.phase === 'round-active' && state.timing?.kind === 'turn' && state.control[moverOf(state)] === 'human'
const turnStart = (state: DominoMatchState): boolean => state.timing?.kind === 'turn' && state.timing.startedAt === state.updatedAt
/** Независим оракул за дължината на срока на хода (по допустимите действия на играча). */
const oracleWindow = (state: DominoMatchState): number => (computeDominoTurnOptions(state.round).kind === 'draw' ? DRAW_MS : state.config.turnSeconds * 1000)
const drawSlots = (state: DominoMatchState): string[] => createDominoRoundView(state.round, moverOf(state)).own!.actions.draw?.slotIds ?? []
const hasMoves = (state: DominoMatchState): boolean => (createDominoRoundView(state.round, moverOf(state)).own!.actions.moves.length > 0)
const drawCommand = (state: DominoMatchState, index = 0): Loose => {
  const mover = moverOf(state)
  const ids = drawSlots(state)
  return commandOfDecision(createDominoRoundView(state.round, mover), { action: 'draw', slotId: ids[Math.min(index, ids.length - 1)]! } as DominoBotDecision, state.matchId)
}
const placeCommand = (state: DominoMatchState): Loose => {
  const mover = moverOf(state)
  const view = createDominoRoundView(state.round, mover)
  return commandOfDecision(view, chooseDominoFallbackBotDecision(view), state.matchId)
}
const drawOnce = (table: Table, at: number, index = 0): DominoMatchEvent[] => table.apply({ kind: 'human', at, decision: { action: 'draw', slotId: drawSlots(table.state)[index] ?? drawSlots(table.state)[0]! } as DominoBotDecision })

function build(n: 2 | 4, seed: number, turnSeconds: DominoTurnSeconds, pred: (state: DominoMatchState) => boolean): Table | null {
  const table = new Table(n, seed, { turnSeconds, matchId: `dt-${n}-${seed}-${turnSeconds}` })
  try { return table.until(pred) ? table : null } catch { return null }
}
function find(n: 2 | 4, turnSeconds: DominoTurnSeconds, pred: (state: DominoMatchState) => boolean, accept: (table: Table) => boolean = () => true, seeds = 600): { table: Table; seed: number } {
  for (let seed = 1; seed <= seeds; seed += 1) {
    const table = build(n, seed, turnSeconds, pred)
    if (table !== null && accept(table)) return { table, seed }
  }
  throw new Error(`no seed reaches the scenario (n=${n}, turnSeconds=${turnSeconds})`)
}
/** Колко поредни тегления (по първата позиция) са нужни от състоянието, докато играчът получи допустима плочка (върху копие със същия seed). */
function drawsNeeded(seed: number, turnSeconds: DominoTurnSeconds, pred: (state: DominoMatchState) => boolean): number {
  const probe = build(2, seed, turnSeconds, pred)
  if (probe === null) return 0
  let draws = 0
  while (mustDominoRoundDraw(probe.state.round) && drawSlots(probe.state).length > 0 && draws < 14) {
    drawOnce(probe, probe.state.updatedAt + 100)
    draws += 1
    if (probe.state.phase !== 'round-active' || moverOf(probe.state) !== moverOf(probe.state)) break
  }
  return draws
}
const humanDrawStart = (state: DominoMatchState): boolean => humanOnTurn(state) && turnStart(state) && mustDominoRoundDraw(state.round) && drawSlots(state).length >= 3
const humanPlaceStart = (state: DominoMatchState): boolean => humanOnTurn(state) && turnStart(state) && !mustDominoRoundDraw(state.round) && state.round.chain.ends !== null

// ── [1] Срокът при начало на хода ─────────────────────────────────────────────
check('[1] начало на ход: задължително теглене → 30 s общо (при всяко от петте времена за ход); иначе — времето за ход на масата', () => {
  for (const turnSeconds of DOMINO_TURN_SECONDS_OPTIONS) {
    const draw = find(2, turnSeconds, humanDrawStart).table.state
    const timing = turnOf(draw)
    eq(timing.deadlineAt - timing.startedAt, DRAW_MS, `${turnSeconds} s table: the draw window is 30 s`)
    eq(DOMINO_DRAW_SECONDS * 1000, DRAW_MS, 'the engine constant is 30 s')
    eq(getDominoNextDueAction(draw)!.dueAt, timing.deadlineAt, 'the due action is the draw deadline')
    const place = find(2, turnSeconds, humanPlaceStart).table.state
    eq(turnOf(place).deadlineAt - turnOf(place).startedAt, turnSeconds * 1000, `${turnSeconds} s table: the placement window is the table time`)
  }
  // Четирима играчи: купчина няма — никога срок за теглене.
  const four = find(4, 10, (s) => humanOnTurn(s) && turnStart(s) && s.round.chain.ends !== null).table.state
  eq(turnOf(four).deadlineAt - turnOf(four).startedAt, 10_000)
})

// ── [2] Общ срок за цялата процедура по теглене ───────────────────────────────
check('[2] общ срок: изтеглена плочка не го рестартира; на срока е изтекъл, в последната милисекунда — навреме; срокът за поставяне не тече', () => {
  let found = 0
  for (let seed = 1; seed <= 600 && found < 6; seed += 1) {
    if (drawsNeeded(seed, 10, humanDrawStart) < 3) continue
    const table = build(2, seed, 10, humanDrawStart)!
    found += 1
    const timing0 = turnOf(table.state)
    const mover = moverOf(table.state)
    // Две тегления (+1 s и +9 s: вече минало времето за поставяне на масата — 10 s): срокът е същият общ.
    drawOnce(table, timing0.startedAt + 1000)
    eq(turnOf(table.state), timing0, 'the first draw keeps the common deadline')
    ok(mustDominoRoundDraw(table.state.round), 'still drawing')
    drawOnce(table, timing0.startedAt + 12_000)
    eq(turnOf(table.state), timing0, 'a draw after the table placement time still has the draw window')
    // На срока — изтекъл; в последната милисекунда — навреме.
    ok(mustDominoRoundDraw(table.state.round), 'still drawing after two draws')
    eq(rejected(client(table.state, drawCommand(table.state), timing0.deadlineAt, mover)).reason, 'turn-expired', 'exactly at the 30 s deadline')
    eq(rejected(client(table.state, drawCommand(table.state), timing0.deadlineAt + 5000, mover)).reason, 'turn-expired', 'after the deadline')
    accepted(client(table.state, drawCommand(table.state), timing0.deadlineAt - 1, mover), 'a draw in the last millisecond')
  }
  ok(found >= 4, `${found} multi-draw situations`)
})

// ── [3] Допустима плочка → пълно време за поставяне ───────────────────────────
check('[3] допустима плочка → пълно време за поставяне от момента на тегленето (същият ход), независимо от оставащото време за теглене', () => {
  for (const turnSeconds of DOMINO_TURN_SECONDS_OPTIONS) {
    // Тегленето, което дава допустима плочка при първия опит (по първата позиция).
    let done = false
    for (let seed = 1; seed <= 600 && !done; seed += 1) {
      if (drawsNeeded(seed, turnSeconds, humanDrawStart) !== 1) continue
      const table = build(2, seed, turnSeconds, humanDrawStart)!
      const before = turnOf(table.state)
      const mover = moverOf(table.state)
      const at = before.startedAt + 27_000 // късно в 30-те секунди
      drawOnce(table, at)
      const timing = turnOf(table.state)
      eq(timing, { kind: 'turn', roundNo: before.roundNo, turnSeq: before.turnSeq, startedAt: at, deadlineAt: at + turnSeconds * 1000, botActionAt: null, resumeRequestedAt: null }, `${turnSeconds} s: the full placement time starts at the draw`)
      ok(!mustDominoRoundDraw(table.state.round) && hasMoves(table.state), 'a playable tile')
      eq(getDominoNextDueAction(table.state)!.dueAt, at + turnSeconds * 1000, 'the due action moves to the new window')
      // Новият срок е точен: навреме в последната милисекунда, изтекъл на срока.
      eq(rejected(client(table.state, placeCommand(table.state), at + turnSeconds * 1000, mover)).reason, 'turn-expired', 'exactly at the new deadline')
      // Старият срок за теглене вече не важи: ако новият е по-късен, поставянето след стария срок е навреме.
      if (at + turnSeconds * 1000 > before.deadlineAt + 1) accepted(client(table.state, placeCommand(table.state), before.deadlineAt + 1, mover), 'the old draw deadline is gone')
      else eq(rejected(client(table.state, placeCommand(table.state), at + turnSeconds * 1000 + 1, mover)).reason, 'turn-expired')
      accepted(client(table.state, placeCommand(table.state), at + turnSeconds * 1000 - 1, mover), 'the last millisecond of the new window')
      done = true
    }
    ok(done, `${turnSeconds} s: a situation was found`)
  }
  // Кратко време за ход (5 s): остатъкът от срока за теглене (27 s) не удължава поставянето.
  let short = false
  for (let seed = 1; seed <= 600 && !short; seed += 1) {
    if (drawsNeeded(seed, 5, humanDrawStart) !== 1) continue
    const table = build(2, seed, 5, humanDrawStart)!
    const start = turnOf(table.state).startedAt
    drawOnce(table, start + 3000)
    eq(turnOf(table.state).deadlineAt, start + 8000, 'the placement ends 5 s after the draw, not after the 30 s window')
    eq(rejected(client(table.state, placeCommand(table.state), start + 8000, moverOf(table.state))).reason, 'turn-expired')
    short = true
  }
  ok(short, 'the 5 s case')
})

// ── [4] Изтичане → ботът поема ─────────────────────────────────────────────────
check('[4] изтичане на срока за теглене: преди срока — too-early; на срока ботът поема и довършва хода (теглене до допустима плочка, поставяне/пас)', () => {
  let situations = 0
  for (let seed = 1; seed <= 600 && situations < 10; seed += 1) {
    const table = build(2, seed, 10, humanDrawStart)
    if (table === null) continue
    situations += 1
    const state = table.state
    const timing = turnOf(state)
    const mover = moverOf(state)
    const handBefore = state.round.hands[mover]!.length
    const due = getDominoNextDueAction(state)!
    eq([due.kind, due.dueAt], ['turn-timeout', timing.startedAt + DRAW_MS])
    eq(rejected(system(state, due.command, timing.deadlineAt - 1)).reason, 'too-early', 'before the 30 s')
    // Теглене по средата (+20 s) не отлага изтичането: то остава на 30 s от НАЧАЛОТО на хода.
    let current = state
    if (situations % 2 === 0 && drawSlots(state).length >= 2) {
      const t2 = build(2, seed, 10, humanDrawStart)!
      drawOnce(t2, timing.startedAt + 20_000)
      if (mustDominoRoundDraw(t2.state.round)) { current = t2.state; eq(getDominoNextDueAction(current)!.dueAt, timing.deadlineAt, 'a draw at +20 s does not postpone the timeout') }
    }
    const result = accepted(system(current, getDominoNextDueAction(current)!.command, timing.deadlineAt), 'the timeout')
    eq(result.state.control[mover], 'bot', 'the bot takes over the seat')
    ok(result.events.some((e: Loose) => e.type === 'turn-expired'), 'turn-expired')
    ok(result.events.some((e: Loose) => e.type === 'control-changed' && e.control === 'bot'), 'control-changed to the bot')
    ok(result.events.some((e: Loose) => e.type === 'tile-drawn'), 'the bot draws')
    ok(result.state.round.turnSeq > state.round.turnSeq || result.state.phase !== 'round-active', 'the turn is finished in the same transition')
    ok(result.state.round.hands[mover]!.length >= handBefore - 1, 'tiles were drawn and at most one placed')
    eq(findDominoMatchViolations(json(result.state)), [], 'the state after the takeover is valid')
  }
  ok(situations >= 8, `${situations} takeover situations`)
})

// ── [5] Скорост на ботовете ────────────────────────────────────────────────────
function oracleBotDelay(seed: string, roundNo: number, turnSeq: number, playerId: string): number {
  const digest = createHash('sha256').update(JSON.stringify(['domino-bot-delay', seed, roundNo, turnSeq, playerId])).digest()
  return 1000 + (digest.readUIntBE(0, 6) % 1001)
}
check('[5] скоростта на ботовете е непроменена: срокът на бота е началото + реакция 1–2 s (независим оракул) — и при ход, започнал с теглене', () => {
  let botTurns = 0
  let botDrawTurns = 0
  for (let seed = 1; seed <= 40; seed += 1) {
    const table = new Table(seed % 2 === 0 ? 4 : 2, 1000 + seed, { turnSeconds: DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!, matchId: `bots-${seed}` })
    table.leave?.('bob')
    for (let guard = 0; guard < 1500 && table.state.phase !== 'finished' && table.state.roundNo <= 2; guard += 1) {
      const state = table.state
      if (state.phase === 'round-active' && state.timing?.kind === 'turn' && state.control[moverOf(state)] === 'bot') {
        const timing = turnOf(state)
        const delay = timing.botActionAt - timing.startedAt
        if (state.statuses[moverOf(state)] === 'active') eq(delay, oracleBotDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, moverOf(state)), 'the bot reaction is unchanged')
        ok(delay >= 1000 && delay <= 2000, `reaction ${delay} ms`)
        // Срокът за теглене не влияе: при ход със задължително теглене botActionAt пак е в 1–2 s (а не в 30 s).
        if (mustDominoRoundDraw(state.round)) botDrawTurns += 1
        botTurns += 1
      }
      if (table.state.timing === null) break
      // Първото заместване — след първия таймаут (изкуствено): всеки втори мач се замества мястото на `ann`.
      if (seed % 3 === 0 && humanOnTurn(state) && state.round.chain.ends !== null && guard % 9 === 0) table.apply({ kind: 'timeout', at: Math.max(state.updatedAt, turnOf(state).deadlineAt) })
      else table.apply((await_calm(table)))
    }
  }
  ok(botTurns >= 100 && botDrawTurns >= 3, `${botTurns} bot turns, ${botDrawTurns} of them started with a draw`)
})

import { calm } from './dominoTestTable.js'
function await_calm(table: Table): ReturnType<typeof calm> { return calm(table.state, table.rng()) }

// ── [6] Изчерпана купчина ──────────────────────────────────────────────────────
check('[6] изчерпана купчина: при четирима няма срок за теглене; при двама — тегленето на последната плочка без ход води до автоматичен пас и нов ход с нов срок', () => {
  // Четирима играчи: целият мач без нито един срок за теглене.
  let fourTurns = 0
  for (let seed = 1; seed <= 12; seed += 1) {
    const table = new Table(4, 2000 + seed, { turnSeconds: DOMINO_TURN_SECONDS_OPTIONS[seed % 5]!, matchId: `four-${seed}` })
    for (let guard = 0; guard < 1500 && table.state.phase !== 'finished' && table.state.roundNo <= 2; guard += 1) {
      const state = table.state
      if (state.phase === 'round-active' && state.timing?.kind === 'turn') {
        eq(turnOf(state).deadlineAt - turnOf(state).startedAt, state.config.turnSeconds * 1000, 'no draw window with four players')
        fourTurns += 1
      }
      table.apply(calm(state, table.rng()))
    }
  }
  ok(fourTurns > 200, `${fourTurns} four-player turns`)
  // Двама играчи: намира се тегленето на последната плочка, което не дава ход.
  let exhausted = 0
  for (let seed = 1; seed <= 1500 && exhausted < 1; seed += 1) {
    const table = new Table(2, 3000 + seed, { turnSeconds: 10, matchId: `ex-${seed}` })
    for (let guard = 0; guard < 400 && table.state.phase === 'round-active'; guard += 1) {
      const before = table.state
      const events = table.apply(calm(before, table.rng()))
      const lastDrawn = events.find((e: Loose) => e.type === 'tile-drawn' && e.boneyardCount === 0) as Loose
      const passed = events.some((e: Loose) => e.type === 'turn-passed')
      if (lastDrawn !== undefined && passed && table.state.phase === 'round-active') {
        exhausted += 1
        const after = table.state
        const timing = turnOf(after)
        eq(timing.startedAt, after.updatedAt, 'the next turn starts at the moment of the automatic pass')
        eq(timing.deadlineAt - timing.startedAt, oracleWindow(after), 'the window of the next turn follows its own options (no leftover draw window)')
        ok(after.round.turnSeq > before.round.turnSeq, 'the turn moved on')
        ok(after.round.boneyard.length === 0, 'the boneyard is empty: no draw window can start again')
        break
      }
    }
  }
  ok(exhausted >= 1, 'a last-tile draw without a move was exercised')
})

// ── [7] Валидатор ──────────────────────────────────────────────────────────────
check('[7] валидатор: повредени сроковете се отказват; състояние, записано преди отделния срок, остава валидно', () => {
  const state = find(2, 10, humanDrawStart).table.state
  const mutate = (fn: (s: Loose) => void): Loose => { const copy = json(state) as Loose; fn(copy); return findDominoMatchViolations(copy) }
  const code = (violations: Loose[]): string[] => violations.map((v) => v.code)
  eq(findDominoMatchViolations(json(state)), [], 'the real draw state is valid')
  ok(code(mutate((s) => { s.timing.deadlineAt += 1 })).includes('match-timing'), 'deadline + 1 ms')
  ok(code(mutate((s) => { s.timing.deadlineAt = s.timing.startedAt + 5000 })).includes('match-timing'), 'a window that is neither 30 s nor the table time')
  ok(code(mutate((s) => { s.timing.deadlineAt = s.timing.startedAt + 29_999 })).includes('match-timing'), '29.999 s')
  eq(code(mutate((s) => { s.timing.deadlineAt = s.timing.startedAt + 10_000 })), [], 'the old format (table time in a draw state) is still accepted')
  // Състояние на поставяне с 30 s при друго време за ход — повредено.
  const place = find(2, 10, humanPlaceStart).table.state
  const bad = json(place) as Loose
  bad.timing.deadlineAt = bad.timing.startedAt + 30_000
  ok(code(findDominoMatchViolations(bad)).includes('match-timing'), 'a placement state must have the table time')
  // При време за ход 30 s двете съвпадат.
  const same = find(2, 30, humanPlaceStart).table.state
  eq(findDominoMatchViolations(json(same)), [])
})

// ── [8] Рестарт/reconnect ───────────────────────────────────────────────────────
check('[8] рестарт/reconnect: JSON, компенсация на времето при престой и изгледът дават същия срок; продължаването е еднакво', () => {
  const { table } = find(2, 10, humanDrawStart)
  const state = table.state
  const timing = turnOf(state)
  const restored = json(state)
  eq(findDominoMatchViolations(restored), [])
  eq(getDominoNextDueAction(restored)!.dueAt, timing.deadlineAt, 'the restored state has the same draw deadline')
  // Престой: всички игрови времена се изместват с една стойност — оставащото време до срока е същото.
  for (const shift of [5_000, 3_600_000, -2_000]) {
    const shifted = shiftDominoMatchTime(state, shift)
    eq(turnOf(shifted).deadlineAt - turnOf(shifted).startedAt, DRAW_MS, `shift ${shift}: still 30 s`)
    eq(turnOf(shifted).deadlineAt - shifted.updatedAt, timing.deadlineAt - state.updatedAt, `shift ${shift}: the remaining time is kept`)
    eq(findDominoMatchViolations(json(shifted)), [])
  }
  // Изглед: публичният и на участника показват един и същ срок; reconnect (нов изглед от същото състояние) не го рестартира.
  const mover = moverOf(state)
  const own = createDominoMatchView(state, mover).timing as Loose
  const pub = createDominoMatchView(state, null).timing as Loose
  eq(own, pub)
  eq([own.kind, own.startedAt, own.deadlineAt], ['human-turn', timing.startedAt, timing.deadlineAt])
  eq(createDominoMatchView(restored, mover).timing, own, 'a view after a reconnect is the same')
  // Продължаване: еднакъв резултат от оригинала и от възстановеното копие.
  const a = accepted(client(state, drawCommand(state), timing.startedAt + 4000, mover))
  const b = accepted(client(restored, drawCommand(restored), timing.startedAt + 4000, mover))
  eq(json(a.state), json(b.state), 'the same continuation')
})

// ── [9] Заместено място, връщане, напускане ────────────────────────────────────
check('[9] заместено място: срокът за теглене е 30 s, ботът действа в 1–2 s; връщане навреме запазва срока и тегленето след него е общият срок', () => {
  let situations = 0
  for (let seed = 1; seed <= 600 && situations < 6; seed += 1) {
    // Място, заместено от бота (след изтекъл срок), чийто СЛЕДВАЩ ход започва със задължително теглене.
    const table = new Table(2, 4000 + seed, { turnSeconds: 10, matchId: `rs-${seed}` })
    try {
      table.until((s) => humanOnTurn(s) && s.round.chain.ends !== null)
      const replaced = moverOf(table.state)
      table.timeout()
      if (table.state.control[replaced] !== 'bot') continue
      if (!table.until((s) => s.phase === 'round-active' && s.timing?.kind === 'turn' && turnStart(s) && moverOf(s) === replaced && s.control[replaced] === 'bot' && mustDominoRoundDraw(s.round), 400)) continue
      const state = table.state
      const timing = turnOf(state)
      eq(timing.deadlineAt - timing.startedAt, DRAW_MS, 'the human deadline of a draw turn is 30 s even for a replaced seat')
      eq(timing.botActionAt - timing.startedAt, oracleBotDelay(state.botSeed, state.round.roundNo, state.round.turnSeq, replaced), 'the bot still acts after its 1–2 s reaction')
      situations += 1
      // Връщане преди действието на бота: управлението е човешко, срокът за теглене е същият.
      const resumed = accepted(client(state, { type: 'resume', matchId: state.matchId, playerId: replaced, controlEpoch: state.controlEpoch[replaced] }, timing.startedAt + 300, replaced), 'the early resume')
      eq(resumed.state.control[replaced], 'human')
      eq(turnOf(resumed.state).deadlineAt, timing.deadlineAt, 'the same draw deadline after the resume')
      eq(turnOf(resumed.state).botActionAt, null)
      // После човекът тегли: срокът пак е общият.
      const drawn = accepted(client(resumed.state, drawCommand(resumed.state), timing.startedAt + 500, replaced), 'a draw after the resume')
      if (mustDominoRoundDraw(drawn.state.round)) eq(turnOf(drawn.state).deadlineAt, timing.deadlineAt, 'the draw deadline is kept')
      else eq(turnOf(drawn.state).deadlineAt, timing.startedAt + 500 + 10_000, 'the full placement time after a playable tile')
    } catch (error) { if (error instanceof assert.AssertionError) throw error }
  }
  ok(situations >= 3, `${situations} replaced-seat situations`)
})

// ── [10] Runtime с изкуствен часовник ──────────────────────────────────────────
check('[10] runtime: таймерът се планира на 30 s; допустима плочка го прережда на пълното време за поставяне; на 30 s ботът поема', () => {
  const START = 5_000_000
  const setup = (seed: number): { rt: DominoRuntime; clock: FakeClock; scheduler: FakeScheduler } => {
    const clock = new FakeClock(START)
    const scheduler = new FakeScheduler(clock)
    const rt = createDominoRuntimeWithDependencies({ clock, scheduler, random: createSeededDominoRandomSourceForTests(seed), seedSource: createSeededDominoRandomSourceForTests(seed + 7), seatRandom: createSeededDominoRandomSourceForTests(seed + 13) }, {})
    return { rt, clock, scheduler }
  }
  const stateOf = (rt: DominoRuntime): DominoMatchState => rt.getMatchStateCopy('m1')!
  const viewOf = (rt: DominoRuntime, player: string): Loose => rt.getDelivery('m1', player)!.view.round
  let tested = 0
  let tookOver = 0
  for (let seed = 1; seed <= 300 && tested < 6; seed += 1) {
    const { rt, clock, scheduler } = setup(seed)
    ok(rt.startMatch({ matchId: 'm1', playerIds: ['ann', 'bob'], turnSeconds: 10 }).status === 'started', 'start')
    scheduler.advanceTo(START + 1000) // край на раздаването
    // Играе се (минава се през runtime), докато играч на ход трябва да тегли.
    let found = false
    for (let step = 0; step < 60 && !found; step += 1) {
      const state = stateOf(rt)
      if (state.phase !== 'round-active') break
      const mover = moverOf(state)
      const own = viewOf(rt, mover).own
      if (own.actions.draw !== null && own.actions.draw.slotIds.length >= 2) { found = true; break }
      clock.value += 50
      scheduler.runImmediates() // нов цикъл на event loop: бюджетите на runtime се подновяват
      const result = rt.submitClientCommand('m1', mover, commandOfDecision(viewOf(rt, mover), chooseDominoFallbackBotDecision(viewOf(rt, mover)), 'm1')) as Loose
      if (result.status !== 'accepted') break
    }
    if (!found) continue
    tested += 1
    const state = stateOf(rt)
    const timing = turnOf(state)
    const mover = moverOf(state)
    eq(rt.getMatchInfo('m1')!.timer, { kind: 'turn-timeout', dueAt: timing.startedAt + DRAW_MS }, 'the runtime timer is the 30 s draw deadline')
    // Теглене: още ли трябва да тегли → таймерът остава; допустима плочка → прережда се на пълното време за поставяне.
    clock.value = timing.startedAt + 11_000 // след 10 s (времето за ход на масата) — срокът за теглене още тече
    scheduler.runImmediates()
    const first = rt.submitClientCommand('m1', mover, commandOfDecision(viewOf(rt, mover), { action: 'draw', slotId: viewOf(rt, mover).own.actions.draw.slotIds[0] } as DominoBotDecision, 'm1')) as Loose
    eq(first.status, 'accepted', `a draw after the table placement time is accepted: ${JSON.stringify(first)}`)
    const after = stateOf(rt)
    if (moverOf(after) === mover && mustDominoRoundDraw(after.round)) {
      eq(rt.getMatchInfo('m1')!.timer, { kind: 'turn-timeout', dueAt: timing.startedAt + DRAW_MS }, 'the timer is kept while the draw continues')
      // На 30 s от НАЧАЛОТО на хода ботът поема.
      scheduler.advanceTo(timing.startedAt + DRAW_MS - 1)
      eq(stateOf(rt).control[mover], 'human', 'still the human one millisecond before the draw deadline')
      scheduler.advanceTo(timing.startedAt + DRAW_MS)
      eq(stateOf(rt).control[mover], 'bot', 'the bot takes over at 30 s')
      tookOver += 1
    } else if (moverOf(after) === mover) {
      eq(rt.getMatchInfo('m1')!.timer, { kind: 'turn-timeout', dueAt: clock.value + 10_000 }, 'a playable tile re-arms the timer for the full placement time')
      scheduler.advanceTo(clock.value + 10_000 - 1)
      eq(stateOf(rt).control[mover], 'human', 'still the human one millisecond before the new deadline')
      scheduler.advanceTo(clock.value + 10_000)
      eq(stateOf(rt).control[mover], 'bot', 'the bot takes over when the placement time is over')
      tookOver += 1
    }
  }
  ok(tested >= 4 && tookOver >= 4, `${tested} runtime situations, ${tookOver} takeovers`)
})

// ── [11] Документация ───────────────────────────────────────────────────────────
check('[11] документация: отделният срок за теглене е описан', () => {
  const docs = readFileSync(resolve(join(__dirname, '..', '..', 'docs', 'domino-architecture.md')), 'utf8')
  ok(docs.includes('DOMINO_DRAW_SECONDS') && docs.includes('## 57. Отделен срок от 30 секунди за задължително теглене') && docs.includes('57.3 Съзнателно решение'), 'docs/domino-architecture.md describes the draw timer and the visible trade-off')
})

console.log(`\nDomino draw timer: ${passed} passed, ${failed} failed (${assertions} assertions)`)
process.exit(failed === 0 ? 0 : 1)

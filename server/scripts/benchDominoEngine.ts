/**
 * benchDominoEngine — локално измерване на чистия двигател на Домино (Етап 1В).
 *
 * Измерва САМО извиквания на двигателя върху предварително подготвени, повторяеми състояния (семена с фиксирана стойност).
 * Подготовката на състоянията е извън измерваното време и се отчита отделно. Проверките на тестовете (npm run check:…) са друго
 * време и не се смесват с тези числа.
 *
 * Това НЕ е доказателство за производителността на VPS: числата са от тази машина, при тази натовареност, с този Node. Те показват
 * порядъка на цената на една операция и дали има основание за оптимизация; не са праг и не са част от проверките (няма твърдения).
 * Всяко измерване е в няколко кръга; докладват се процентили по единични извиквания (медиана на кръговете), максимумът от всички кръгове
 * и разликата на p50 между кръговете (показва колко е стабилно). Цената на самия таймер се измерва и показва.
 *
 * Пускане: npm run bench:domino-engine (от папка server)
 */
import { cpus, platform, arch, totalmem } from 'node:os'
import {
  applyDominoRoundCommand,
  createDominoRound,
  createDominoRoundView,
  dealDominoFromDeck,
  dominoTileIdFromValues,
  findDominoRoundViolations,
  getDominoTurnOptions,
  projectDominoRoundEvents,
  startDominoRound,
  type DominoRoundEvent,
  type DominoRoundState,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js' // Етап 3А: тестовият източник е извън двигателя

type Obj = Record<string, unknown>
type Prepared = { state: DominoRoundState; command: Obj }

const seeded = (seed: number) => createSeededDominoRandomSourceForTests(seed)
const tid = dominoTileIdFromValues
const ALL_TILES = Array.from({ length: 28 }, (_unused, index) => index)

function makeRng(seed: number): () => number {
  let a = (seed ^ 0x9e3779b9) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function commandFor(state: DominoRoundState, rng: () => number): Obj | null {
  const options = getDominoTurnOptions(state)
  if (options.kind === 'finished') return null
  const id = { playerId: state.currentPlayerId!, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
  if (options.kind === 'root') return { type: 'place', ...id, tile: pick(options.tiles) }
  if (options.kind === 'place') {
    const move = pick(options.moves)
    return { type: 'place', ...id, tile: move.tile, end: move.end }
  }
  return { type: 'draw', ...id, slotId: pick(options.slotIds) }
}

function makeDeck(playerCount: number, handsPrefix: number[][], boneyardPrefix: number[] = []): number[] {
  const used = new Set<number>([...handsPrefix.flat(), ...boneyardPrefix])
  const rest = ALL_TILES.filter((tile) => !used.has(tile))
  const deck: number[] = []
  for (let player = 0; player < playerCount; player += 1) {
    const mine = [...(handsPrefix[player] ?? [])]
    while (mine.length < 7) mine.push(rest.shift()!)
    deck.push(...mine)
  }
  deck.push(...boneyardPrefix, ...rest)
  return deck
}

const roundFromDeck = (players: string[], deck: number[]): DominoRoundState => createDominoRound({ roundNo: 1, deal: dealDominoFromDeck(players, deck, seeded(99)), starterId: players[0]!, mandatoryTile: null })

function accept(state: DominoRoundState, command: Obj): { state: DominoRoundState; events: DominoRoundEvent[] } {
  const result = applyDominoRoundCommand(state, command)
  if (result.status !== 'accepted') throw new Error(`setup: ${result.reason}`)
  return result
}

// ── Подготовка (не се мери) ─────────────────────────────────────────────────

const prepStart = process.hrtime.bigint()
const placeCases: Prepared[] = []
const drawCases: Prepared[] = []
const allStates: DominoRoundState[] = []
const drawEvents: DominoRoundEvent[][] = []
let longest: DominoRoundState | null = null
for (let seed = 1; seed <= 400; seed += 1) {
  const players = ['ann', 'bob', 'cid', 'dan'].slice(0, 2 + (seed % 3))
  const rng = makeRng(seed)
  let state = startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'opening' }, random: seeded(seed) })
  for (let guard = 0; guard < 400 && state.status === 'playing'; guard += 1) {
    const command = commandFor(state, rng)!
    const options = getDominoTurnOptions(state)
    if (options.kind === 'place' && placeCases.length < 600) placeCases.push({ state, command })
    if (options.kind === 'draw' && drawCases.length < 600) drawCases.push({ state, command })
    allStates.push(state)
    const result = accept(state, command)
    if (command.type === 'draw') drawEvents.push(result.events)
    state = result.state
    if (longest === null || state.chain.tiles.length > longest.chain.tiles.length) longest = state
  }
}
const prepared = placeCases.filter((_entry, index) => index % 1 === 0)

// Четири вида отказ върху подготвените ходове (всеки минава през проверката на състоянието; колко далеч стига — различно).
const rejectedMalformed = prepared.map(({ state, command }) => ({ state, command: { ...command, step: -1 } }))
const rejectedNotYourTurn = prepared.map(({ state, command }) => ({ state, command: { ...command, playerId: state.playerOrder.find((id) => id !== state.currentPlayerId)! } }))
const rejectedStale = prepared.map(({ state, command }) => ({ state, command: { ...command, turnSeq: (command.turnSeq as number) - 1, step: 99 } }))
const rejectedNotInHand = prepared.map(({ state, command }) => ({ state, command: { ...command, tile: ALL_TILES.find((tile) => !state.hands[state.currentPlayerId!]!.includes(tile))!, end: undefined } }))

// Автоматични пасове: (1) 4 играчи — поставяне, след което тримата пасуват; (2) 4 играчи — последната плочка от цикъла блокира;
// (3) 2 играчи — последното теглене от купчината → два паса и блокиране.
const ZERO_TILES = [0, 1, 2, 3, 4, 5, 6].map((value) => tid(0, value))
const passCycleState = roundFromDeck(['p1', 'p2', 'p3', 'p4'], makeDeck(4, [ZERO_TILES]))
const passCycleCommand: Obj = { type: 'place', playerId: 'p1', roundNo: 1, turnSeq: 1, step: 0, tile: tid(0, 0) }
const CIRCUIT = [[0, 0], [0, 1], [1, 2], [2, 0], [0, 3], [3, 4], [4, 0], [0, 5], [5, 6], [6, 0]] as const

function circuitBeforeLast(count: number): { state: DominoRoundState; command: Obj } {
  const players = ['p1', 'p2', 'p3', 'p4'].slice(0, count)
  const hands: number[][] = players.map(() => [])
  CIRCUIT.forEach(([a, b], index) => { hands[index % count]!.push(tid(a, b)) })
  let state = roundFromDeck(players, makeDeck(count, hands))
  const identity = (): Obj => ({ playerId: state.currentPlayerId, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step })
  for (let index = 0; index < CIRCUIT.length - 1; index += 1) {
    const [a, b] = CIRCUIT[index]!
    state = accept(state, { type: 'place', ...identity(), tile: tid(a, b), ...(index === 0 ? {} : { end: 'right' }) }).state
  }
  const [a, b] = CIRCUIT[CIRCUIT.length - 1]!
  return { state, command: { type: 'place', ...identity(), tile: tid(a, b), end: 'right' } }
}

const blockedByPlace = circuitBeforeLast(4)
// 2 играчи: цикълът → играчът без ход тегли 14 пъти; измерваме последното теглене.
function twoPlayerBeforeLastDraw(): { state: DominoRoundState; command: Obj } {
  let { state } = (() => { const { state: s, command } = circuitBeforeLast(2); return accept(s, command) })()
  while (state.boneyard.length > 1) {
    state = accept(state, { type: 'draw', playerId: state.currentPlayerId, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step, slotId: state.boneyard[0]!.slotId }).state
  }
  return { state, command: { type: 'draw', playerId: state.currentPlayerId, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step, slotId: state.boneyard[0]!.slotId } }
}
const blockedByDraw = twoPlayerBeforeLastDraw()

// „Тежки“ състояния: ръка от 21 плочки и най-дългата верига от корпуса.
const bigHandState = (() => {
  const zero = [0, 1, 2, 3, 4, 5, 6].map((value) => tid(0, value))
  let state = roundFromDeck(['ann', 'bob'], makeDeck(2, [zero]))
  state = accept(state, { type: 'place', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, tile: tid(0, 0) }).state
  while (state.boneyard.length > 0) state = accept(state, { type: 'draw', playerId: state.currentPlayerId, roundNo: 1, turnSeq: state.turnSeq, step: state.step, slotId: state.boneyard[0]!.slotId }).state
  return state
})()
const prepMs = Number(process.hrtime.bigint() - prepStart) / 1e6

// ── Измерване ───────────────────────────────────────────────────────────────

type Row = { name: string; n: number; p50: number; p95: number; p99: number; max: number; mean: number; spread: string }
const rows: Row[] = []
let sink = 0

function percentile(sorted: Float64Array, fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!
}
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

/** Мери всяко извикване поотделно (наносекунди → микросекунди); калибровъчни и загряващи итерации не се броят. */
function measure(name: string, count: number, call: (index: number) => number, rounds = 5, warmup = 3000): void {
  for (let index = 0; index < warmup; index += 1) sink += call(index)
  const p50s: number[] = []
  const p95s: number[] = []
  const p99s: number[] = []
  const means: number[] = []
  let max = 0
  for (let round = 0; round < rounds; round += 1) {
    const samples = new Float64Array(count)
    for (let index = 0; index < count; index += 1) {
      const start = process.hrtime.bigint()
      sink += call(index)
      samples[index] = Number(process.hrtime.bigint() - start) / 1000
    }
    let total = 0
    for (const value of samples) total += value
    samples.sort()
    p50s.push(percentile(samples, 0.5))
    p95s.push(percentile(samples, 0.95))
    p99s.push(percentile(samples, 0.99))
    means.push(total / count)
    max = Math.max(max, samples[samples.length - 1]!)
  }
  rows.push({ name, n: count * rounds, p50: median(p50s), p95: median(p95s), p99: median(p99s), max, mean: median(means), spread: `${Math.min(...p50s).toFixed(1)}–${Math.max(...p50s).toFixed(1)}` })
}

const COUNT = 20_000
const at = <T>(items: readonly T[], index: number): T => items[index % items.length]!

// Цена на самия таймер (празно извикване).
measure('таймер (празно извикване)', COUNT, () => 0)

measure('валидно поставяне (applyDominoRoundCommand)', COUNT, (index) => { const entry = at(placeCases, index); const result = applyDominoRoundCommand(entry.state, entry.command); return result.status === 'accepted' ? 1 : 0 })
measure('валидно теглене (applyDominoRoundCommand)', COUNT, (index) => { const entry = at(drawCases, index); const result = applyDominoRoundCommand(entry.state, entry.command); return result.status === 'accepted' ? 1 : 0 })
measure('отказана: неправилно оформена', COUNT, (index) => { const entry = at(rejectedMalformed, index); return applyDominoRoundCommand(entry.state, entry.command).status === 'rejected' ? 1 : 0 })
measure('отказана: не е негов ред', COUNT, (index) => { const entry = at(rejectedNotYourTurn, index); return applyDominoRoundCommand(entry.state, entry.command).status === 'rejected' ? 1 : 0 })
measure('отказана: закъсняла', COUNT, (index) => { const entry = at(rejectedStale, index); return applyDominoRoundCommand(entry.state, entry.command).status === 'rejected' ? 1 : 0 })
measure('отказана: плочка не е в ръката', COUNT, (index) => { const entry = at(rejectedNotInHand, index); return applyDominoRoundCommand(entry.state, entry.command).status === 'rejected' ? 1 : 0 })
measure('автоматични пасове: поставяне + 3 паса (4 играчи)', COUNT, () => applyDominoRoundCommand(passCycleState, passCycleCommand).status === 'accepted' ? 1 : 0)
measure('блокиране след поставяне: 4 паса + край (4 играчи)', COUNT, () => applyDominoRoundCommand(blockedByPlace.state, blockedByPlace.command).status === 'accepted' ? 1 : 0)
measure('блокиране след теглене: теглене + 2 паса + край (2 играчи)', COUNT, () => applyDominoRoundCommand(blockedByDraw.state, blockedByDraw.command).status === 'accepted' ? 1 : 0)
measure('проверка на инвариантите (findDominoRoundViolations)', COUNT, (index) => findDominoRoundViolations(at(allStates, index)).length)
measure('проверка на инвариантите: ръка от 21 плочки', COUNT, () => findDominoRoundViolations(bigHandState).length)
measure('проверка на инвариантите: най-дългата верига от корпуса', COUNT, () => findDominoRoundViolations(longest).length)
measure('защитен изглед: играч', COUNT, (index) => { const state = at(allStates, index); return createDominoRoundView(state, state.playerOrder[index % state.playerOrder.length]!).players.length })
measure('защитен изглед: наблюдател', COUNT, (index) => createDominoRoundView(at(allStates, index), null).players.length)
measure('проекция на събития (теглене)', COUNT, (index) => projectDominoRoundEvents(at(drawEvents, index), 'ann').length)
const jsonStates = allStates.map((state) => JSON.stringify(state))
const jsonViews = allStates.map((state) => JSON.stringify(createDominoRoundView(state, state.playerOrder[0]!)))
measure('JSON.stringify на състояние', COUNT, (index) => JSON.stringify(at(allStates, index)).length)
measure('JSON.parse на състояние', COUNT, (index) => (JSON.parse(at(jsonStates, index)) as DominoRoundState).roundNo)
measure('JSON.stringify на изглед', COUNT, (index) => { const state = at(allStates, index); return JSON.stringify(createDominoRoundView(state, state.playerOrder[0]!)).length })
measure('цял случаен рунд (5 кръга по 200 рунда; µs на рунд)', 200, (index) => {
  const rng = makeRng(index + 1)
  let state = startDominoRound({ roundNo: 1, playerIds: ['ann', 'bob', 'cid', 'dan'].slice(0, 2 + (index % 3)), starter: { kind: 'opening' }, random: seeded(index + 1) })
  while (state.status === 'playing') state = accept(state, commandFor(state, rng)!).state
  return state.turnSeq
}, 5, 100)

// ── Отчет ───────────────────────────────────────────────────────────────────

const average = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length
const bytes = allStates.map((state) => JSON.stringify(state).length)
console.log('Domino engine — локално измерване (НЕ е доказателство за VPS; без прагове и без оптимизации)')
console.log(`  Node ${process.version}, ${platform()} ${arch()}, ${cpus()[0]?.model ?? '?'} ×${cpus().length}, RAM ${(totalmem() / 2 ** 30).toFixed(1)} GiB`)
console.log(`  подготовка на състоянията (извън измерването): ${prepMs.toFixed(0)} ms; състояния: ${allStates.length}, ходове за поставяне: ${placeCases.length}, за теглене: ${drawCases.length}`)
console.log(`  размер на състоянието в JSON: средно ${average(bytes).toFixed(0)} B, най-много ${Math.max(...bytes)} B; ръка от 21 плочки: ${JSON.stringify(bigHandState).length} B`)
console.log('')
console.log(`  ${'операция'.padEnd(66)} ${'n'.padStart(8)} ${'p50'.padStart(8)} ${'p95'.padStart(8)} ${'p99'.padStart(8)} ${'max'.padStart(9)} ${'средно'.padStart(8)}  p50 по кръгове (µs)`)
for (const row of rows) {
  console.log(`  ${row.name.padEnd(66)} ${String(row.n).padStart(8)} ${row.p50.toFixed(2).padStart(8)} ${row.p95.toFixed(2).padStart(8)} ${row.p99.toFixed(2).padStart(8)} ${row.max.toFixed(1).padStart(9)} ${row.mean.toFixed(2).padStart(8)}  ${row.spread}`)
}
console.log('')
console.log('  Бележки: времена в микросекунди (µs) за ЕДНО извикване; „max“ е най-лошото единично извикване от всички кръгове (включва паузи на GC/планировчика —')
console.log('  не е цена на операцията); p99/max при толкова бързи операции са шумни. Разликата на p50 между кръговете показва стабилността.')
if (sink === Number.MIN_SAFE_INTEGER) console.log(sink)

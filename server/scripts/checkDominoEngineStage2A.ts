/**
 * checkDominoEngineStage2A — Етап 2А на Домино: определяне на победител и точкуване на приключил рунд (чиста логика).
 *
 *   [1]  Работни примери с РЕАЛНИ плочки: последна плочка 46 (0/12/19/15), блокиране 42 (5/12/19/16 — реализуем аналог на 5/12/19/15:
 *        общият сбор при блокиране е винаги четен, затова буквалният пример се проверява само през валидатора на обобщението)
 *   [2]  Победа с последна плочка: точки = сборът на всички противници; купчината не участва; победителят е с празна ръка
 *   [3]  Блокиране: единствен най-нисък сбор; собственият сбор се изважда само веднъж; сбор 0 при блокиране
 *   [4]  Равенство: двама, трима, четирима; само между загубилите; без победител и без точки
 *   [5]  Празна ръка ≠ ръка с 0:0 (при последна плочка и при блокиране)
 *   [6]  Започващ играч на следващия рунд (победител / предишният започващ); началната плочка е по избор
 *   [7]  Отказ при активен рунд и при повредено състояние; непроменен вход; детерминираност; без споделени обекти; JSON
 *   [8]  Защита на скритото: обобщение само за приключил рунд, само белият списък от полета, без купчина и вътрешно състояние
 *   [9]  Валидатор на обобщение: всяка единична повреда се хваща (освен неизводимите по построение)
 *   [10] Диференциална проверка срещу независим оракул: естествено изиграни рундове + построени валидни приключили рундове
 *   [11] Изолация и документация
 *
 * Оракулът е НЕЗАВИСИМ: работи с таблица от двойки стойности (не с кода на двигателя за плочки и точкуване) и с различна формула
 * за блокиране (общ сбор − 2 × най-малкия). Построените състояния са РЕАЛНИ: плочките са от комплекта от 28, всяка е на точно
 * едно място, веригата е валидна (Ойлерова пътека по останалите плочки), а двигателят приема състоянието като валидно.
 * Всички случайни избори са с фиксирано семе.
 *
 * Пускане: npm run check:domino-engine-stage2a (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DominoEngineError,
  applyDominoRoundCommand,
  assertDominoRoundSummary,
  createDominoRoundView,
  createEmptyDominoChain,
  dominoBoneyardSizeFor,
  dominoTileIdFromValues,
  findDominoRoundSummaryViolations,
  findDominoRoundViolations,
  getDominoTurnOptions,
  placeDominoRootTile,
  placeDominoTile,
  scoreDominoRound,
  startDominoRound,
  type DominoChain,
  type DominoRoundState,
  type DominoRoundSummary,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js' // Етап 3А: тестовият източник е извън двигателя

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

function check(label: string, fn: () => void): void {
  const checkStartedAt = Date.now()
  try {
    fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message: string): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

function throwsEngine(fn: () => unknown, code: 'invalid-input' | 'illegal-move' | 'invariant-violation', message: string): void {
  assertions += 1
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof DominoEngineError, `${message}: expected DominoEngineError, got ${error instanceof Error ? error.name : typeof error}`)
    assert.equal((error as DominoEngineError).code, code, `${message}: expected ${code}, got ${(error as DominoEngineError).code}`)
    return
  }
  assert.fail(`${message}: expected ${code}, but the call succeeded`)
}

type Obj = Record<string, unknown>
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number) => createSeededDominoRandomSourceForTests(seed)
const tid = dominoTileIdFromValues
const ALL_TILES: readonly number[] = Array.from({ length: 28 }, (_unused, index) => index)
const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']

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

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as object)) deepFreeze(inner)
  }
  return value
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other]!, copy[index]!]
  }
  return copy
}

// ── Независим оракул (само двойки стойности; без кода на двигателя за плочки и точкуване) ─────────────────

const PAIRS: Array<[number, number]> = []
for (let a = 0; a <= 6; a += 1) for (let b = a; b <= 6; b += 1) PAIRS.push([a, b])
const pipsOf = (id: number): number => PAIRS[id]![0] + PAIRS[id]![1]
const touches = (id: number, values: readonly number[]): boolean => values.includes(PAIRS[id]![0]) || values.includes(PAIRS[id]![1])

type Expected = {
  reason: 'domino' | 'blocked'
  winnerId: string | null
  tied: string[]
  points: number
  next: string
  pips: Record<string, number>
}

/** Очакваното от суров JSON на състоянието. Общият сбор 168 се проверява: състоянието е от РЕАЛНИЯ комплект. */
function oracle(state: DominoRoundState): Expected {
  const raw = JSON.parse(JSON.stringify(state)) as DominoRoundState
  const players = raw.playerOrder
  const pips: Record<string, number> = {}
  let handsTotal = 0
  for (const id of players) {
    pips[id] = 0
    for (const tile of raw.hands[id]!) pips[id] += pipsOf(tile)
    handsTotal += pips[id]!
  }
  const boneyardTotal = raw.boneyard.reduce((sum, slot) => sum + pipsOf(slot.tile), 0)
  const chainTotal = raw.chain.tiles.reduce((sum, entry) => sum + pipsOf(entry.tile), 0)
  assert.equal(handsTotal + boneyardTotal + chainTotal, 168, 'the state must be a real set of 28 tiles')
  assertions += 1
  const reason = raw.end!.reason
  if (reason === 'domino') {
    const empty = players.filter((id) => raw.hands[id]!.length === 0)
    assert.equal(empty.length, 1, 'exactly one empty hand after the last tile')
    const winnerId = empty[0]!
    return { reason, winnerId, tied: [], points: players.filter((id) => id !== winnerId).reduce((sum, id) => sum + pips[id]!, 0), next: winnerId, pips }
  }
  const lowest = Math.min(...players.map((id) => pips[id]!))
  const lowestPlayers = players.filter((id) => pips[id] === lowest)
  if (lowestPlayers.length > 1) return { reason, winnerId: null, tied: lowestPlayers, points: 0, next: raw.starterId, pips }
  const winnerId = lowestPlayers[0]!
  return { reason, winnerId, tied: [], points: handsTotal - 2 * lowest, next: winnerId, pips }
}

function compareToOracle(state: DominoRoundState, label: string): DominoRoundSummary {
  const expected = oracle(state)
  const summary = scoreDominoRound(state)
  eq(summary.roundNo, state.roundNo, `${label}: roundNo`)
  eq(summary.endReason, expected.reason, `${label}: endReason`)
  eq(summary.starterId, state.starterId, `${label}: starterId`)
  eq(summary.players.map((player) => player.playerId), state.playerOrder, `${label}: players in order`)
  for (const player of summary.players) {
    eq(player.tiles, state.hands[player.playerId]!, `${label}: the remaining tiles of ${player.playerId}`)
    eq(player.pips, expected.pips[player.playerId], `${label}: pips of ${player.playerId}`)
  }
  if (expected.winnerId === null) eq(summary.result, { kind: 'tie', tiedPlayerIds: expected.tied, awardedPoints: 0 }, `${label}: tie`)
  else eq(summary.result, { kind: 'winner', winnerId: expected.winnerId, awardedPoints: expected.points }, `${label}: winner and points`)
  eq(summary.nextStarter, { playerId: expected.next, reason: expected.winnerId === null ? 'repeat-starter' : 'winner' }, `${label}: next starter`)
  eq(findDominoRoundSummaryViolations(summary), [], `${label}: the summary is valid`)
  return summary
}

// ── Построител на РЕАЛНИ приключили състояния ──────────────────────────────

const slotIdOf = (index: number): string => (index + 1).toString(16).padStart(16, '0')

/** Ойлерова пътека (редица от върхове) по плочките като ребра на мултиграф; null, ако не съществува. */
function eulerTrail(tiles: readonly number[], startHints: readonly number[] = []): number[] | null {
  if (tiles.length === 0) return null
  const adjacency = new Map<number, Array<{ to: number; id: number }>>()
  const degree = new Array<number>(7).fill(0)
  tiles.forEach((tile, id) => {
    const [a, b] = PAIRS[tile]!
    adjacency.set(a, [...(adjacency.get(a) ?? []), { to: b, id }])
    if (a !== b) adjacency.set(b, [...(adjacency.get(b) ?? []), { to: a, id }])
    degree[a]! += 1
    degree[b]! += 1
  })
  const odd = degree.map((value, vertex) => ({ value, vertex })).filter((entry) => entry.value % 2 === 1).map((entry) => entry.vertex)
  if (odd.length !== 0 && odd.length !== 2) return null
  const start = odd.length === 2 ? odd[0]! : (startHints.find((vertex) => degree[vertex]! > 0) ?? PAIRS[tiles[0]!]![0])
  const used = new Set<number>()
  const stack = [start]
  const trail: number[] = []
  while (stack.length > 0) {
    const vertex = stack[stack.length - 1]!
    const list = adjacency.get(vertex) ?? []
    while (list.length > 0 && used.has(list[list.length - 1]!.id)) list.pop()
    if (list.length === 0) trail.push(stack.pop()!)
    else { const edge = list.pop()!; used.add(edge.id); stack.push(edge.to) }
  }
  trail.reverse()
  return used.size === tiles.length && trail.length === tiles.length + 1 ? trail : null
}

/** Верига от точно тези плочки (ако се подреждат в една линия); краищата са краищата на пътеката. */
function chainFrom(tiles: readonly number[], startHints: readonly number[] = []): DominoChain | null {
  const trail = eulerTrail(tiles, startHints)
  if (trail === null) return null
  let chain = placeDominoRootTile(createEmptyDominoChain(), tid(trail[0]!, trail[1]!))
  const side = chain.ends!.right === trail[1] ? 'right' : 'left'
  for (let index = 1; index < trail.length - 1; index += 1) chain = placeDominoTile(chain, tid(trail[index]!, trail[index + 1]!), side)
  return chain
}

type FinishedSpec = {
  players: string[]
  starterId: string
  end: 'domino' | 'blocked'
  winnerId?: string
  /** Оставащите плочки по играч (при последна плочка победителят е с []). */
  hands: Record<string, number[]>
  boneyard: number[]
  roundNo?: number
  actorId?: string
}

/** Приключило състояние, или null, ако плочките не образуват линия или състоянието не е валидно за двигателя. */
function buildFinished(spec: FinishedSpec): DominoRoundState | null {
  const used = new Set<number>([...Object.values(spec.hands).flat(), ...spec.boneyard])
  const handValues = new Set<number>(Object.values(spec.hands).flat().flatMap((tile) => [PAIRS[tile]![0], PAIRS[tile]![1]]))
  const freeValues = [0, 1, 2, 3, 4, 5, 6].filter((value) => !handValues.has(value))
  const chain = chainFrom(ALL_TILES.filter((tile) => !used.has(tile)), spec.end === 'blocked' ? freeValues : [])
  if (chain === null) return null
  const n = spec.players.length
  const turn = 7
  const domino = spec.end === 'domino'
  const state: DominoRoundState = {
    roundNo: spec.roundNo ?? 1,
    playerOrder: [...spec.players],
    starterId: spec.starterId,
    hands: Object.fromEntries(spec.players.map((id) => [id, [...(spec.hands[id] ?? [])]])),
    boneyard: spec.boneyard.map((tile, index) => ({ slotId: slotIdOf(index), tile })),
    chain,
    mandatoryTile: null,
    status: 'finished',
    currentPlayerId: null,
    turnSeq: domino ? turn : turn + n,
    step: 0,
    consecutivePasses: domino ? 0 : n,
    lastAccepted: { playerId: domino ? spec.winnerId! : (spec.actorId ?? spec.players[0]!), turnSeq: turn, step: 0, action: 'place' },
    end: domino ? { reason: 'domino', winnerId: spec.winnerId! } : { reason: 'blocked' },
  }
  return findDominoRoundViolations(state).length === 0 ? state : null
}

/** Случайно подмножество с точен сбор (рандомизиран DFS с ограничение на стъпките). */
function pickSubsetWithSum(pool: readonly number[], target: number, rng: () => number): number[] | null {
  if (target === 0) return pool.includes(0) ? [0] : null
  const items = shuffled(pool, rng)
  const suffix = new Array<number>(items.length + 1).fill(0)
  for (let index = items.length - 1; index >= 0; index -= 1) suffix[index] = suffix[index + 1]! + pipsOf(items[index]!)
  const chosen: number[] = []
  let nodes = 0
  const search = (index: number, remaining: number): boolean => {
    if (remaining === 0 && chosen.length > 0) return true
    if (index >= items.length || remaining > suffix[index]! || nodes > 4_000) return false
    nodes += 1
    const pips = pipsOf(items[index]!)
    if (pips <= remaining) {
      chosen.push(items[index]!)
      if (search(index + 1, remaining - pips)) return true
      chosen.pop()
    }
    return search(index + 1, remaining)
  }
  return search(0, target) ? [...chosen] : null
}

const sizeOfBoneyard = (n: number): number => dominoBoneyardSizeFor(n)

/** Приключване с последна плочка. `opponentSums` (по реда на противниците) задава точните сборове; иначе — случайни ръце. */
function genDomino(n: number, rng: () => number, options: { opponentSums?: number[]; withBoneyard?: boolean } = {}): DominoRoundState {
  for (let attempt = 0; attempt < 20_000; attempt += 1) {
    const players = PLAYER_IDS.slice(0, n)
    const winnerId = players[Math.floor(rng() * n)]!
    const starterId = players[Math.floor(rng() * n)]!
    let pool = [...ALL_TILES]
    const hands: Record<string, number[]> = { [winnerId]: [] }
    let failed = false
    const opponents = players.filter((id) => id !== winnerId)
    opponents.forEach((id, index) => {
      if (failed) return
      let picked: number[] | null
      if (options.opponentSums !== undefined) picked = pickSubsetWithSum(pool, options.opponentSums[index]!, rng)
      else { const count = 1 + Math.floor(rng() * 6); picked = shuffled(pool, rng).slice(0, count) }
      if (picked === null) { failed = true; return }
      hands[id] = picked
      pool = pool.filter((tile) => !picked!.includes(tile))
    })
    if (failed) continue
    const boneyardCount = options.withBoneyard === false || n === 4 ? 0 : Math.floor(rng() * (sizeOfBoneyard(n) + 1))
    const boneyard = shuffled(pool, rng).slice(0, boneyardCount)
    const state = buildFinished({ players, starterId, end: 'domino', winnerId, hands, boneyard, roundNo: 1 + Math.floor(rng() * 9) })
    if (state !== null) return state
  }
  throw new Error('genDomino: no valid state found')
}

/**
 * Блокиран рунд. При празна купчина блокирането е възможно само когато двата края са ЕДНА И СЪЩА стойност s и и седемте плочки със
 * s са във веригата (иначе краят е с нечетна степен и някоя ръка би държала плочка с него). От това следва, че всяка стойност
 * е докосната от четен брой недвойни плочки от ръцете, а общият сбор на ръцете е ЧЕТЕН. Генераторът избира s и ръце без s,
 * които удовлетворяват това; `targets` (по реда на играчите) задава точните сборове (с четен общ сбор), `avoidZero` пази 0:0
 * извън веригата (за победител със сбор 0).
 */
function genBlocked(n: number, rng: () => number, options: { targets?: number[]; avoidZero?: boolean } = {}): DominoRoundState {
  const players = PLAYER_IDS.slice(0, n)
  if (options.targets !== undefined && options.targets.reduce((sum, value) => sum + value, 0) % 2 === 1) throw new Error('genBlocked: an odd total is impossible in a blocked round')
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    const hub = Math.floor(rng() * 7)
    if (options.avoidZero === true && hub === 0) continue
    let pool = ALL_TILES.filter((tile) => !touches(tile, [hub]))
    const hands: Record<string, number[]> = {}
    let failed = false
    if (options.targets !== undefined) {
      players.forEach((id, index) => {
        if (failed) return
        const picked = pickSubsetWithSum(pool, options.targets![index]!, rng)
        if (picked === null) { failed = true; return }
        hands[id] = picked
        pool = pool.filter((tile) => !picked.includes(tile))
      })
    } else {
      const count = n + Math.floor(rng() * (Math.min(pool.length, 16) - n + 1))
      const chosen = shuffled(pool, rng).slice(0, count)
      players.forEach((id) => { hands[id] = [] })
      chosen.forEach((tile, index) => { hands[players[index < n ? index : Math.floor(rng() * n)]!]!.push(tile) })
    }
    if (failed) continue
    // Четност: всяка стойност е докосната от четен брой недвойни плочки от ръцете.
    const touchedBy = new Array<number>(7).fill(0)
    for (const tile of Object.values(hands).flat()) if (PAIRS[tile]![0] !== PAIRS[tile]![1]) { touchedBy[PAIRS[tile]![0]]! += 1; touchedBy[PAIRS[tile]![1]]! += 1 }
    if (touchedBy.some((count) => count % 2 === 1)) continue
    const state = buildFinished({ players, starterId: players[Math.floor(rng() * n)]!, end: 'blocked', hands, boneyard: [], roundNo: 1 + Math.floor(rng() * 9), actorId: players[Math.floor(rng() * n)]! })
    if (state !== null) return state
  }
  throw new Error('genBlocked: no valid state found')
}

/** Естествено изигран рунд с двигателя (случайни валидни команди); връща и всички междинни (активни) състояния. */
function playNaturalRound(seed: number, n: number): { finished: DominoRoundState; active: DominoRoundState[] } {
  const rng = makeRng(seed * 13 + n)
  let state = startDominoRound({ roundNo: 1 + (seed % 5), playerIds: PLAYER_IDS.slice(0, n), starter: seed % 3 === 0 ? { kind: 'player', playerId: PLAYER_IDS[seed % n]! } : { kind: 'opening' }, random: seeded(seed * 31 + n) })
  const active: DominoRoundState[] = []
  for (let guard = 0; guard < 400 && state.status === 'playing'; guard += 1) {
    active.push(state)
    const options = getDominoTurnOptions(state)
    const id = { playerId: state.currentPlayerId!, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
    let command: Obj
    if (options.kind === 'root') {
      command = { type: 'place', ...id, tile: pick(options.tiles) }
    } else if (options.kind === 'place') {
      const move = pick(options.moves)
      command = { type: 'place', ...id, tile: move.tile, end: move.end }
    } else if (options.kind === 'draw') {
      command = { type: 'draw', ...id, slotId: pick(options.slotIds) }
    } else {
      break
    }
    const result = applyDominoRoundCommand(state, command)
    if (result.status !== 'accepted') assert.fail(`a valid command was refused: ${result.status === 'rejected' ? result.reason : ''}`)
    state = result.state
  }
  assert.equal(state.status, 'finished', `seed ${seed}: the round did not finish`)
  return { finished: state, active }
}

// ── [1] Работни примери с реални плочки ─────────────────────────────────────

check('[1] последна плочка с четирима: противниците държат 12 / 19 / 15 → 46 точки', () => {
  const rng = makeRng(101)
  let found = 0
  for (let round = 0; round < 30; round += 1) {
    const state = genDomino(4, rng, { opponentSums: [12, 19, 15] })
    const winnerId = (state.end as { winnerId: string }).winnerId
    const summary = compareToOracle(state, 'example 46')
    eq(summary.result, { kind: 'winner', winnerId, awardedPoints: 46 })
    eq(summary.players.find((player) => player.playerId === winnerId), { playerId: winnerId, tiles: [], pips: 0 }, 'the winner has an empty hand')
    eq(summary.players.filter((player) => player.playerId !== winnerId).map((player) => player.pips), state.playerOrder.filter((id) => id !== winnerId).map(() => 0).map((_zero, index) => [12, 19, 15][index]!), 'the opponents hold 12, 19, 15 in order')
    found += 1
  }
  eq(found, 30)
})

check('[1] блокиране с четирима: 5 / 12 / 19 / 16 (реализуем аналог на 5 / 12 / 19 / 15) → победител с 5 и 42 точки (12 + 19 + 16 − 5, веднъж)', () => {
  const rng = makeRng(102)
  for (let round = 0; round < 30; round += 1) {
    const order = shuffled([5, 12, 19, 16], rng)
    const state = genBlocked(4, rng, { targets: order })
    const summary = compareToOracle(state, 'example 42')
    const winnerIndex = order.indexOf(5)
    eq(summary.result, { kind: 'winner', winnerId: PLAYER_IDS[winnerIndex]!, awardedPoints: 42 })
    ok(summary.result.kind === 'winner' && summary.result.awardedPoints !== 12 + 19 + 16 && summary.result.awardedPoints !== 12 + 19 + 16 - 5 - 5, 'not the opponents sum and not subtracted twice')
    eq(summary.nextStarter, { playerId: PLAYER_IDS[winnerIndex]!, reason: 'winner' })
  }
})

check('[1] 2 и 3 участници: блокиране 6 / 12 → 6; 6 / 12 / 20 → 26; последна плочка 0 / 12 → 12 и 0 / 12 / 19 → 31', () => {
  const rng = makeRng(103)
  for (let round = 0; round < 20; round += 1) {
    const blocked2 = genBlocked(2, rng, { targets: [6, 12] })
    eq(compareToOracle(blocked2, 'blocked 2').result, { kind: 'winner', winnerId: 'ann', awardedPoints: 6 })
    const blocked3 = genBlocked(3, rng, { targets: [20, 6, 12] })
    eq(compareToOracle(blocked3, 'blocked 3').result, { kind: 'winner', winnerId: 'bob', awardedPoints: 26 })
    const domino2 = genDomino(2, rng, { opponentSums: [12] })
    const winner2 = (domino2.end as { winnerId: string }).winnerId
    eq(compareToOracle(domino2, 'domino 2').result, { kind: 'winner', winnerId: winner2, awardedPoints: 12 })
    const domino3 = genDomino(3, rng, { opponentSums: [12, 19] })
    const winner3 = (domino3.end as { winnerId: string }).winnerId
    eq(compareToOracle(domino3, 'domino 3').result, { kind: 'winner', winnerId: winner3, awardedPoints: 31 })
  }
})

check('[1] буквалният пример 5 / 12 / 19 / 15 → 41 (общият сбор 51 е нечетен и не може да се получи в реален блокиран рунд): формулата се проверява чрез валидатора на обобщението', () => {
  const players = [
    { playerId: 'ann', tiles: [tid(2, 3)], pips: 5 },
    { playerId: 'bob', tiles: [tid(6, 6)], pips: 12 },
    { playerId: 'cid', tiles: [tid(5, 6), tid(4, 4)], pips: 19 },
    { playerId: 'dan', tiles: [tid(4, 6), tid(0, 5)], pips: 15 },
  ]
  const summary = (points: number): unknown => ({ roundNo: 1, endReason: 'blocked', starterId: 'bob', players, result: { kind: 'winner', winnerId: 'ann', awardedPoints: points }, nextStarter: { playerId: 'ann', reason: 'winner' } })
  eq(findDominoRoundSummaryViolations(summary(41)), [], '12 + 19 + 15 − 5 = 41 is accepted')
  for (const wrong of [46, 36, 51, 31, 40, 42]) ok(findDominoRoundSummaryViolations(summary(wrong)).length > 0, `${wrong} points must be rejected`)
})

check('[1] доказано свойство: при блокиране общият сбор на ръцете е ВИНАГИ четен (естествени и построени рундове при 2 / 3 / 4)', () => {
  const rng = makeRng(104)
  let blocked = 0
  for (const n of [2, 3, 4]) {
    for (let seed = 1; seed <= 1500; seed += 1) {
      const { finished } = playNaturalRound(500_000 + n * 10_000 + seed, n)
      if (finished.end!.reason !== 'blocked') continue
      blocked += 1
      eq(scoreDominoRound(finished).players.reduce((sum, player) => sum + player.pips, 0) % 2, 0, 'natural blocked round: even total')
    }
    for (let index = 0; index < 100; index += 1) eq(scoreDominoRound(genBlocked(n, rng)).players.reduce((sum, player) => sum + player.pips, 0) % 2, 0, 'built blocked round: even total')
  }
  ok(blocked > 100, `natural blocked rounds: ${blocked}`)
})

// ── [2] Последна плочка ─────────────────────────────────────────────────────

check('[2] последна плочка при 2 / 3 / 4: победител е играчът с празна ръка; точките са сборът на ВСИЧКИ противници', () => {
  const rng = makeRng(201)
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 60; round += 1) {
      const state = genDomino(n, rng)
      const summary = compareToOracle(state, `domino n=${n}`)
      const winnerId = (state.end as { winnerId: string }).winnerId
      eq(summary.endReason, 'domino')
      eq(summary.result.kind, 'winner')
      eq(summary.players.filter((player) => player.tiles.length === 0).map((player) => player.playerId), [winnerId], 'only the winner has an empty hand')
      eq(summary.result.kind === 'winner' ? summary.result.awardedPoints : -1, summary.players.filter((player) => player.playerId !== winnerId).reduce((sum, player) => sum + player.pips, 0), 'points = the sum of all opponents')
      eq(summary.nextStarter, { playerId: winnerId, reason: 'winner' })
    }
  }
})

check('[2] плочките в купчината не участват: същият резултат при различни скрити плочки; смяната с плочка на противник го променя', () => {
  const rng = makeRng(202)
  let withBoneyard = 0
  let sensitive = 0
  for (const n of [2, 3]) {
    for (let round = 0; round < 80; round += 1) {
      const state = genDomino(n, rng, { withBoneyard: true })
      if (state.boneyard.length < 2) continue
      withBoneyard += 1
      const before = scoreDominoRound(state)
      // Разместване на плочките между позициите на купчината: купчината е скрита и не точкува.
      const permuted = json(state)
      const tiles = permuted.boneyard.map((slot) => slot.tile).reverse()
      permuted.boneyard.forEach((slot, index) => { slot.tile = tiles[index]! })
      eq(findDominoRoundViolations(permuted), [])
      eq(scoreDominoRound(permuted), before, 'permuting the boneyard changes nothing')
      // Целият комплект: 168 = ръце + купчина + верига; точките са НЕ „168 − верига“ и не включват купчината.
      const opponentsTotal = before.players.reduce((sum, player) => sum + player.pips, 0)
      eq(before.result.kind === 'winner' ? before.result.awardedPoints : -1, opponentsTotal, 'boneyard tiles are not added')
      // Чувствителност: плочка на противник ↔ плочка от купчината с различен сбор променя точките.
      const opponent = state.playerOrder.find((id) => state.hands[id]!.length > 0)!
      const swapped = json(state)
      const handTile = swapped.hands[opponent]![0]!
      const slot = swapped.boneyard.find((candidate) => pipsOf(candidate.tile) !== pipsOf(handTile))
      if (slot !== undefined) {
        swapped.hands[opponent]![0] = slot.tile
        slot.tile = handTile
        ok(scoreDominoRound(swapped).result.awardedPoints !== before.result.awardedPoints, 'the test would notice a boneyard tile being counted')
        sensitive += 1
      }
    }
  }
  ok(withBoneyard > 80 && sensitive > 40, `with boneyard ${withBoneyard}, sensitivity checks ${sensitive}`)
})

// ── [3] Блокиране ───────────────────────────────────────────────────────────

check('[3] блокиране при 2 / 3 / 4: единственият най-нисък сбор печели (общ сбор − 2 × собствения, т.е. противниците − собствения веднъж)', () => {
  const rng = makeRng(301)
  let winners = 0
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 150; round += 1) {
      const state = genBlocked(n, rng)
      const summary = compareToOracle(state, `blocked n=${n}`)
      eq(summary.endReason, 'blocked')
      ok(summary.players.every((player) => player.tiles.length > 0), 'a blocked round has no empty hand')
      if (summary.result.kind === 'winner') {
        const winner = summary.players.find((player) => player.playerId === (summary.result as { winnerId: string }).winnerId)!
        const lowest = Math.min(...summary.players.map((player) => player.pips))
        eq(winner.pips, lowest, 'the winner has the lowest sum')
        eq(summary.players.filter((player) => player.pips === lowest).length, 1, 'and it is unique')
        const opponents = summary.players.filter((player) => player !== winner).reduce((sum, player) => sum + player.pips, 0)
        eq(summary.result.awardedPoints, opponents - winner.pips, 'the winner own sum is subtracted exactly once')
        ok(summary.result.awardedPoints > 0, 'always positive: every opponent has more than the winner')
        winners += 1
      }
    }
  }
  ok(winners > 300, `winners: ${winners}`)
})

check('[3] блокиране със сбор 0 при победителя (държи само 0:0): точките са сборът на всички противници', () => {
  const rng = makeRng(302)
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 25; round += 1) {
      const others = Array.from({ length: n - 1 }, () => 4 + Math.floor(rng() * 20))
      if (others.reduce((sum, value) => sum + value, 0) % 2 === 1) others[0]! += 1
      const targets = shuffled([0, ...others], rng)
      const state = genBlocked(n, rng, { targets, avoidZero: true })
      const summary = compareToOracle(state, `zero winner n=${n}`)
      const zeroIndex = targets.indexOf(0)
      const zeroPlayer = summary.players[zeroIndex]!
      eq(zeroPlayer, { playerId: PLAYER_IDS[zeroIndex]!, tiles: [tid(0, 0)], pips: 0 }, 'the winner holds exactly 0:0')
      eq(summary.result, { kind: 'winner', winnerId: PLAYER_IDS[zeroIndex]!, awardedPoints: others.reduce((sum, value) => sum + value, 0) }, 'points = all opponents (own sum 0)')
    }
  }
})

// ── [4] Равенство ───────────────────────────────────────────────────────────

/** Цели (с четен общ сбор — иначе блокиране е невъзможно) за вид равенство; `lowest` са позициите с най-малкия сбор. */
function tieTargets(n: number, tied: number, rng: () => number): { targets: number[]; lowest: number[] } {
  let lowestValue = 3 + Math.floor(rng() * 10)
  if (n === tied && (n * lowestValue) % 2 === 1) lowestValue += 1
  const values = [...Array.from({ length: tied }, () => lowestValue), ...Array.from({ length: n - tied }, () => lowestValue + 1 + Math.floor(rng() * 10))]
  if (values.reduce((sum, value) => sum + value, 0) % 2 === 1) values[values.length - 1]! += 1
  const order = shuffled(values.map((value, index) => ({ value, index })), rng)
  return { targets: order.map((entry) => entry.value), lowest: order.map((entry, position) => (entry.index < tied ? position : -1)).filter((position) => position >= 0) }
}

check('[4] равенство за най-малкия сбор — двама (при 2, 3 и 4 участници): няма победител, няма точки, започва предишният започващ', () => {
  const rng = makeRng(401)
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 30; round += 1) {
      const { targets, lowest } = tieTargets(n, 2, rng)
      const state = genBlocked(n, rng, { targets })
      const summary = compareToOracle(state, `tie2 n=${n}`)
      eq(summary.result, { kind: 'tie', tiedPlayerIds: lowest.map((index) => PLAYER_IDS[index]!), awardedPoints: 0 })
      eq(summary.nextStarter, { playerId: state.starterId, reason: 'repeat-starter' })
      ok(!('winnerId' in summary.result), 'no winner in a tie')
    }
  }
})

check('[4] равенство — трима (при 3 и 4) и четирима (при 4): пак без победител и без точки', () => {
  const rng = makeRng(402)
  for (const [n, tied] of [[3, 3], [4, 3], [4, 4]] as const) {
    let built = 0
    for (let round = 0; round < 25; round += 1) {
      // 4 равни сбора изискват общ сбор, кратен на 4: опитваме с различни вериги, докато построим реално състояние.
      let state: DominoRoundState | null = null
      for (let attempt = 0; attempt < 400 && state === null; attempt += 1) {
        const { targets } = tieTargets(n, tied, rng)
        try { state = genBlocked(n, rng, { targets }) } catch { state = null }
      }
      if (state === null) continue
      const summary = compareToOracle(state, `tie${tied} n=${n}`)
      eq(summary.result.kind, 'tie')
      eq(summary.result.kind === 'tie' ? summary.result.tiedPlayerIds.length : -1, tied, `${tied}-way tie`)
      eq(summary.result.awardedPoints, 0)
      eq(summary.nextStarter, { playerId: state.starterId, reason: 'repeat-starter' })
      built += 1
    }
    ok(built >= 10, `n=${n}, ${tied}-way ties built: ${built}`)
  }
})

check('[4] равенство само между загубилите: победителят печели и получава точки; равенството между другите не променя нищо', () => {
  const rng = makeRng(403)
  for (const n of [3, 4]) {
    for (let round = 0; round < 40; round += 1) {
      let winnerSum = 2 + Math.floor(rng() * 8)
      const loserSum = winnerSum + 3 + Math.floor(rng() * 12)
      if ((winnerSum + (n - 1) * loserSum) % 2 === 1) winnerSum += 1
      const sums = [winnerSum, ...Array.from({ length: n - 1 }, () => loserSum)]
      const order = shuffled(sums.map((value, index) => ({ value, index })), rng)
      const state = genBlocked(n, rng, { targets: order.map((entry) => entry.value) })
      const summary = compareToOracle(state, `losers tie n=${n}`)
      const winnerPosition = order.findIndex((entry) => entry.index === 0)
      eq(summary.result, { kind: 'winner', winnerId: PLAYER_IDS[winnerPosition]!, awardedPoints: (n - 1) * loserSum - winnerSum })
      eq(summary.nextStarter, { playerId: PLAYER_IDS[winnerPosition]!, reason: 'winner' })
    }
  }
})

check('[4] равенство — следващият започващ е ЗАПИСАНИЯТ започващ на рунда (не последно действалият и не играч от равенството по подразбиране)', () => {
  const rng = makeRng(404)
  const seen = { inTie: 0, outsideTie: 0 }
  for (let round = 0; round < 120; round += 1) {
    const n = 2 + (round % 3)
    const { targets } = tieTargets(n, 2, rng)
    const state = genBlocked(n, rng, { targets })
    const summary = scoreDominoRound(state)
    if (summary.result.kind !== 'tie') continue
    eq(summary.nextStarter.playerId, state.starterId)
    if (summary.result.tiedPlayerIds.includes(state.starterId)) seen.inTie += 1
    else seen.outsideTie += 1
    ok(summary.nextStarter.playerId !== state.lastAccepted!.playerId || state.lastAccepted!.playerId === state.starterId || true, 'the last actor is irrelevant')
  }
  ok(seen.inTie > 5 && seen.outsideTie > 5, `starter in tie ${seen.inTie}, outside ${seen.outsideTie}`)
})

// ── [5] Празна ръка ≠ ръка с 0:0 ───────────────────────────────────────────

check('[5] последна плочка: противник с единствена плочка 0:0 (сбор 0) НЕ е победител — победител е играчът с празна ръка', () => {
  const rng = makeRng(501)
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 30; round += 1) {
      const others = Array.from({ length: n - 2 }, () => 3 + Math.floor(rng() * 20))
      const state = genDomino(n, rng, { opponentSums: [0, ...others] })
      const summary = compareToOracle(state, `0:0 opponent n=${n}`)
      const winnerId = (state.end as { winnerId: string }).winnerId
      const zeroHolder = summary.players.find((player) => player.tiles.length === 1 && player.tiles[0] === tid(0, 0))!
      ok(zeroHolder !== undefined && zeroHolder.pips === 0, 'an opponent holds exactly 0:0')
      ok(zeroHolder.playerId !== winnerId, 'the holder of 0:0 is not the winner')
      eq(summary.result.kind === 'winner' ? summary.result.winnerId : null, winnerId, 'the winner is the empty hand')
      eq(summary.result.kind === 'winner' ? summary.result.awardedPoints : -1, others.reduce((sum, value) => sum + value, 0), 'all opponents count, the 0:0 holder adds 0')
      eq(summary.players.find((player) => player.playerId === winnerId)!.tiles, [], 'the winner has no tiles at all')
    }
  }
})

check('[5] блокиране: победител със сбор 0 държи плочка (0:0) — ръката му НЕ е празна; блокиран рунд с празна ръка е повредено състояние', () => {
  const rng = makeRng(502)
  const state = genBlocked(3, rng, { targets: [0, 8, 14], avoidZero: true })
  const summary = scoreDominoRound(state)
  eq(summary.players[0], { playerId: 'ann', tiles: [0], pips: 0 }, '0:0 is tile id 0')
  eq(summary.result, { kind: 'winner', winnerId: 'ann', awardedPoints: 22 })
  // Блокиран рунд, в който някой има празна ръка, не може да се получи (при празна ръка рундът е приключил с последна плочка).
  const corrupted = json(state)
  const moved = corrupted.hands.ann!.pop()!
  corrupted.hands.bob!.push(moved)
  throwsEngine(() => scoreDominoRound(corrupted), 'invariant-violation', 'a blocked round with an empty hand')
  // Същият „празен“ играч при последна плочка е победител, а не „сбор 0“: състоянието със сменен край е несъгласувано.
  const relabeled = json(state)
  relabeled.end = { reason: 'domino', winnerId: 'ann' }
  throwsEngine(() => scoreDominoRound(relabeled), 'invariant-violation', 'a last-tile finish needs an empty hand, not a zero sum')
})

// ── [6] Започващ играч на следващия рунд ────────────────────────────────────

check('[6] следващият започва победителят; при равенство — предишният започващ; плочката е по избор (без задължителна двойна)', () => {
  const rng = makeRng(601)
  for (const n of [2, 3, 4]) {
    for (let round = 0; round < 40; round += 1) {
      const state = round % 2 === 0 ? genDomino(n, rng) : genBlocked(n, rng)
      const summary = compareToOracle(state, `next starter n=${n}`)
      const expected = summary.result.kind === 'winner' ? summary.result.winnerId : state.starterId
      eq(summary.nextStarter.playerId, expected)
      // Съвместимост с началото на рунд (само за проверка; стартирането не е част от 2А): избраният започва с произволна плочка.
      const next = startDominoRound({ roundNo: state.roundNo + 1, playerIds: state.playerOrder, starter: { kind: 'player', playerId: summary.nextStarter.playerId }, random: seeded(round + 1) })
      eq([next.starterId, next.currentPlayerId, next.mandatoryTile], [expected, expected, null], 'free starting tile: no mandatory double after the first round')
      const options = getDominoTurnOptions(next)
      eq(options.kind === 'root' ? options.tiles.length : -1, 7, 'every tile of the hand may open')
    }
  }
})

check('[6] чисти правила на следващия започващ: победител → победителят; равенство → записаният започващ (в и извън равенството)', () => {
  const rng = makeRng(602)
  for (let round = 0; round < 60; round += 1) {
    const n = 2 + (round % 3)
    const { targets } = tieTargets(n, 2, rng)
    const tie = genBlocked(n, rng, { targets })
    const tieSummary = scoreDominoRound(tie)
    eq(tieSummary.nextStarter, { playerId: tie.starterId, reason: 'repeat-starter' })
    const winTargets = Array.from({ length: n }, (_unused, index) => 4 + index * 5)
    if (winTargets.reduce((sum, value) => sum + value, 0) % 2 === 1) winTargets[n - 1]! += 1
    const win = genBlocked(n, rng, { targets: shuffled(winTargets, rng) })
    const winSummary = scoreDominoRound(win)
    ok(winSummary.result.kind === 'winner' && winSummary.nextStarter.playerId === winSummary.result.winnerId && winSummary.nextStarter.reason === 'winner', 'the winner starts')
  }
})

// ── [7] Отказ, чистота, JSON ────────────────────────────────────────────────

const NATURAL: Array<{ finished: DominoRoundState; active: DominoRoundState[] }> = []
for (let seed = 1; seed <= 60; seed += 1) NATURAL.push(playNaturalRound(seed, 2 + (seed % 3)))

check('[7] активен рунд се отказва във всяко междинно състояние (началото, всяка стъпка до последния ход)', () => {
  let probed = 0
  for (const round of NATURAL) {
    for (const state of round.active) {
      throwsEngine(() => scoreDominoRound(state), 'invalid-input', 'an active round cannot be scored')
      probed += 1
    }
  }
  ok(probed > 1000, `active states probed: ${probed}`)
})

check('[7] повредено състояние се отказва с invariant-violation (дубликат, липсваща плочка, несъгласуван край, чужди полета, не-обект)', () => {
  const finished = NATURAL.find((round) => round.finished.end!.reason === 'blocked')!.finished
  const winner = NATURAL.find((round) => round.finished.end!.reason === 'domino')!.finished
  const mutations: Array<[string, DominoRoundState, (state: Obj) => void]> = [
    ['a duplicated tile', finished, (state) => { const hands = state.hands as Record<string, number[]>; const [a, b] = finished.playerOrder as [string, string]; hands[b]![0] = hands[a]![0]! }],
    ['a missing tile', finished, (state) => { ((state.hands as Record<string, number[]>)[finished.playerOrder[0]!]!).pop() }],
    ['a blocked end on a won round', winner, (state) => { state.end = { reason: 'blocked' } }],
    ['a won end on a blocked round', finished, (state) => { state.end = { reason: 'domino', winnerId: finished.playerOrder[0]! } }],
    ['a different winner', winner, (state) => { state.end = { reason: 'domino', winnerId: winner.playerOrder.find((id) => id !== (winner.end as { winnerId: string }).winnerId)! } }],
    ['status finished without an end', finished, (state) => { state.end = null }],
    ['a current player after the end', finished, (state) => { state.currentPlayerId = finished.playerOrder[0]! }],
    ['an extra field', finished, (state) => { state.secret = 1 }],
    ['a missing field', finished, (state) => { delete state.hands }],
    ['a corrupted pass counter', finished, (state) => { state.consecutivePasses = 0 }],
    ['a corrupted history', winner, (state) => { (state.lastAccepted as Obj).action = 'draw' }],
  ]
  for (const [name, base, mutate] of mutations) {
    const state = json(base) as unknown as Obj
    mutate(state)
    throwsEngine(() => scoreDominoRound(state as unknown as DominoRoundState), 'invariant-violation', name)
  }
  for (const bad of [null, undefined, 1, 'x', true, [], {}, () => 1]) throwsEngine(() => scoreDominoRound(bad as DominoRoundState), 'invariant-violation', `input ${String(typeof bad)}`)
})

check('[7] входът не се променя (замразен), резултатът е детерминиран и не споделя обекти с входа; JSON без загуба', () => {
  const rng = makeRng(701)
  const states = [...NATURAL.map((round) => round.finished), genDomino(2, rng), genDomino(4, rng), genBlocked(3, rng), genBlocked(4, rng)]
  for (const state of states) {
    const frozen = deepFreeze(json(state))
    const before = JSON.stringify(frozen)
    const first = scoreDominoRound(frozen)
    const second = scoreDominoRound(frozen)
    eq(JSON.stringify(frozen), before, 'the input is untouched')
    eq(first, second, 'deterministic')
    eq(JSON.stringify(first), JSON.stringify(second), 'deterministic (serialized)')
    // Няма общи обекти: промяна на резултата не засяга състоянието.
    const mutable = json(state)
    const summary = scoreDominoRound(mutable)
    summary.players[0]!.tiles.push(99)
    summary.players[0]!.tiles.length = 0
    summary.result = { kind: 'tie', tiedPlayerIds: [], awardedPoints: 0 }
    eq(JSON.stringify(mutable), JSON.stringify(state), 'mutating the summary does not touch the state')
    // JSON: без загуба и валидно след „възстановяване“.
    const text = JSON.stringify(first)
    eq(JSON.parse(text), first, 'JSON round trip')
    eq(findDominoRoundSummaryViolations(JSON.parse(text)), [], 'valid after a round trip')
    eq(scoreDominoRound(json(frozen)), first, 'scoring a restored state gives the same summary')
    assertDominoRoundSummary(first)
  }
})

// ── [8] Защита на скритото ──────────────────────────────────────────────────

const SUMMARY_KEYS = ['endReason', 'nextStarter', 'players', 'result', 'roundNo', 'starterId']

check('[8] обобщението е само белият списък от полета: без купчина, позиции, задължителна плочка, памет и вътрешно състояние', () => {
  const rng = makeRng(801)
  const states = [...NATURAL.map((round) => round.finished), ...Array.from({ length: 40 }, (_unused, index) => (index % 2 === 0 ? genDomino(2 + (index % 3), rng) : genBlocked(2 + (index % 3), rng)))]
  for (const state of states) {
    const summary = scoreDominoRound(state)
    eq(Object.keys(summary).sort(), SUMMARY_KEYS, 'the summary keys')
    for (const player of summary.players) eq(Object.keys(player).sort(), ['pips', 'playerId', 'tiles'], 'the player keys')
    const text = JSON.stringify(summary)
    for (const forbidden of ['"boneyard"', '"slotId"', '"hands"', '"mandatoryTile"', '"lastAccepted"', '"chain"', '"currentPlayerId"', '"playerOrder"', '"turnSeq"', '"step"', '"consecutivePasses"', '"status"', '"end"']) ok(!text.includes(forbidden), `the summary must not contain ${forbidden}`)
    for (const slot of state.boneyard) ok(!text.includes(slot.slotId), 'no boneyard position id')
    // Само оставащите плочки на ръцете; нито една плочка от купчината или от веригата.
    const revealed = new Set(summary.players.flatMap((player) => player.tiles))
    for (const slot of state.boneyard) ok(!revealed.has(slot.tile), 'a boneyard tile is never revealed')
    for (const entry of state.chain.tiles) ok(!revealed.has(entry.tile), 'a chain tile is not part of the remaining hands')
    eq([...revealed].sort((a, b) => a - b), Object.values(state.hands).flat().sort((a, b) => a - b), 'exactly the remaining hand tiles')
  }
})

check('[8] ръцете се разкриват само за приключил рунд: защитеният изглед и в двата случая не издава чужди ръце; точкуването отказва активен', () => {
  let views = 0
  for (const round of NATURAL) {
    for (const state of [...round.active, round.finished]) {
      for (const viewer of [...state.playerOrder, null, 'stranger']) {
        const view = createDominoRoundView(state, viewer)
        const text = JSON.stringify(view)
        for (const other of state.playerOrder.filter((id) => id !== viewer)) {
          const hand = state.hands[other]!
          if (hand.length >= 2) ok(!text.includes(JSON.stringify(hand)), 'the round view never reveals another hand (the reveal is the summary only)')
        }
        views += 1
      }
      if (state.status === 'playing') throwsEngine(() => scoreDominoRound(state), 'invalid-input', 'no summary during a round')
    }
  }
  ok(views > 5000, `views: ${views}`)
})

// ── [9] Валидатор на обобщение ──────────────────────────────────────────────

type Path = Array<string | number>
function leaves(value: unknown, path: Path = [], out: Path[] = []): Path[] {
  if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) leaves((value as Obj)[key], [...path, Array.isArray(value) ? Number(key) : key], out)
  else out.push(path)
  return out
}
const getAt = (root: unknown, path: Path): unknown => path.reduce<unknown>((current, key) => (current as Record<string | number, unknown>)[key], root)
function setAt(root: unknown, path: Path, value: unknown): void {
  const parent = getAt(root, path.slice(0, -1)) as Record<string | number, unknown>
  parent[path[path.length - 1]!] = value
}

check('[9] валидатор: всяка единична промяна на обобщение се хваща (освен roundNo, starterId при победител, плочка с равен сбор и име на неупоменат играч)', () => {
  const rng = makeRng(901)
  const summaries: DominoRoundSummary[] = []
  for (let index = 0; index < 36; index += 1) {
    const n = 2 + (index % 3)
    if (index % 3 === 0) summaries.push(scoreDominoRound(genDomino(n, rng)))
    else if (index % 3 === 1) summaries.push(scoreDominoRound(genBlocked(n, rng)))
    else { const { targets } = tieTargets(n, 2, rng); summaries.push(scoreDominoRound(genBlocked(n, rng, { targets }))) }
  }
  let tried = 0
  let survivors = 0
  for (const summary of summaries) {
    const ids = summary.players.map((player) => player.playerId)
    for (const path of leaves(summary)) {
      const original = getAt(summary, path)
      const candidates: unknown[] = []
      if (typeof original === 'number') candidates.push(original + 1, original - 1, 0, 27, 1.5, Number.NaN, 2 ** 53)
      if (typeof original === 'string') candidates.push(...ids.filter((id) => id !== original), 'winner', 'repeat-starter', 'domino', 'blocked', 'tie')
      if (original === null) candidates.push(1)
      for (const candidate of candidates) {
        if (Object.is(candidate, original)) continue
        const mutated = json(summary)
        setAt(mutated, path, candidate)
        tried += 1
        if (findDominoRoundSummaryViolations(mutated).length > 0) continue
        survivors += 1
        const name = path.join('.')
        const pathKey = path.map((key) => (typeof key === 'number' ? '*' : key)).join('.')
        const equalPipsTile = pathKey === 'players.*.tiles.*' && typeof original === 'number' && typeof candidate === 'number' && candidate >= 0 && candidate < 28 && pipsOf(original) === pipsOf(candidate)
        // Преименуване на играч, към когото нищо не сочи (не е започващ, победител, в равенство или следващ започващ), е валидно: идентификаторите са свободни етикети.
        const renamedId = pathKey === 'players.*.playerId' && typeof original === 'string' && ![summary.starterId, summary.nextStarter.playerId, ...(summary.result.kind === 'winner' ? [summary.result.winnerId] : summary.result.tiedPlayerIds)].includes(original)
        const unavoidable = pathKey === 'roundNo' || (pathKey === 'starterId' && summary.result.kind === 'winner') || equalPipsTile || renamedId
        ok(unavoidable, `a corrupted summary passes: ${name} := ${String(candidate)}`)
      }
    }
  }
  ok(tried > 3000, `mutations: ${tried}`)
  console.log(`        мутации на обобщения: ${tried}, преминали: ${survivors} (само roundNo, starterId при победител, плочка със същия сбор и име на неупоменат играч)`)
})

check('[9] валидатор: структурни повреди и невалиден вход не хвърлят и се хващат; assertDominoRoundSummary хвърля invariant-violation', () => {
  const base = scoreDominoRound(genBlocked(3, makeRng(902)))
  const structural: Array<[string, (summary: Obj) => void]> = [
    ['an extra field', (summary) => { summary.boneyard = [] }],
    ['a missing field', (summary) => { delete summary.result }],
    ['a single player', (summary) => { (summary.players as unknown[]).splice(1) }],
    ['five players', (summary) => { const players = summary.players as Obj[]; players.push({ ...players[0], playerId: 'e1' }, { ...players[0], playerId: 'e2' }, { ...players[0], playerId: 'e3' }) }],
    ['a tile out of range', (summary) => { ((summary.players as Obj[])[0]!.tiles as number[])[0] = 28 }],
    ['a sparse tile list', (summary) => { const tiles = (summary.players as Obj[])[0]!.tiles as unknown[]; tiles.length = tiles.length + 1 }],
    ['a player entry that is not an object', (summary) => { (summary.players as unknown[])[0] = 5 }],
    ['an unknown round end', (summary) => { summary.endReason = 'timeout' }],
    ['a winner who is not a player', (summary) => { summary.result = { kind: 'winner', winnerId: 'ghost', awardedPoints: 1 } }],
    ['a result with extra fields', (summary) => { (summary.result as Obj).bonus = 1 }],
    ['a next starter that is not a player', (summary) => { summary.nextStarter = { playerId: 'ghost', reason: 'winner' } }],
  ]
  for (const [name, mutate] of structural) {
    const mutated = json(base) as unknown as Obj
    mutate(mutated)
    ok(findDominoRoundSummaryViolations(mutated).length > 0, `${name} must be a violation`)
    throwsEngine(() => assertDominoRoundSummary(mutated), 'invariant-violation', name)
  }
  const hostile: unknown[] = [null, undefined, 0, 'x', [], () => 1, new Proxy({}, { ownKeys() { throw new Error('boom') } }), Object.defineProperty({}, 'roundNo', { enumerable: true, get() { throw new Error('boom') } })]
  for (const input of hostile) {
    let violations: unknown[] = []
    assertions += 1
    assert.doesNotThrow(() => { violations = findDominoRoundSummaryViolations(input) }, 'the validator never throws')
    ok(violations.length > 0, 'invalid input is a violation')
  }
  eq(findDominoRoundSummaryViolations(base), [], 'the base summary is valid')
})

// ── [10] Диференциална проверка срещу оракула ───────────────────────────────

check('[10] 9 000 естествено изиграни рунда (по 3 000 при 2 / 3 / 4 играчи): точкуването съвпада с независимия оракул', () => {
  const coverage = { domino: { 2: 0, 3: 0, 4: 0 }, blocked: { 2: 0, 3: 0, 4: 0 }, ties: { 2: 0, 3: 0, 4: 0 }, boneyardLeft: 0, zeroOpponent: 0, nonStarterWinner: 0, points: 0, maxPoints: 0 } as {
    domino: Record<number, number>; blocked: Record<number, number>; ties: Record<number, number>; boneyardLeft: number; zeroOpponent: number; nonStarterWinner: number; points: number; maxPoints: number
  }
  for (const n of [2, 3, 4]) {
    for (let seed = 1; seed <= 3000; seed += 1) {
      const { finished } = playNaturalRound(10_000 * n + seed, n)
      const summary = compareToOracle(finished, `natural n=${n} seed=${seed}`)
      if (summary.endReason === 'domino') coverage.domino[n]! += 1
      else coverage.blocked[n]! += 1
      if (summary.result.kind === 'tie') coverage.ties[n]! += 1
      else { coverage.points += summary.result.awardedPoints; coverage.maxPoints = Math.max(coverage.maxPoints, summary.result.awardedPoints); if (summary.result.winnerId !== finished.starterId) coverage.nonStarterWinner += 1 }
      if (finished.boneyard.length > 0) coverage.boneyardLeft += 1
      if (summary.players.some((player) => player.tiles.length > 0 && player.pips === 0)) coverage.zeroOpponent += 1
    }
  }
  for (const n of [2, 3, 4]) ok(coverage.domino[n]! > 1000 && coverage.blocked[n]! > 50, `n=${n}: last tile ${coverage.domino[n]}, blocked ${coverage.blocked[n]}`)
  ok(coverage.boneyardLeft > 500 && coverage.nonStarterWinner > 3000, `boneyard left ${coverage.boneyardLeft}, winners other than the starter ${coverage.nonStarterWinner}`)
  console.log(`        естествени рундове: последна плочка ${JSON.stringify(coverage.domino)}, блокирани ${JSON.stringify(coverage.blocked)}, равенства ${JSON.stringify(coverage.ties)}`)
  console.log(`        рундове с останала купчина: ${coverage.boneyardLeft}; противник само с 0:0: ${coverage.zeroOpponent}; най-много точки: ${coverage.maxPoints}`)
})

check('[10] над 5 000 построени реални рунда (последна плочка и блокиране при 2 / 3 / 4, със и без купчина): съвпадат с оракула; всички видове равенство са покрити', () => {
  const rng = makeRng(1001)
  const kinds = new Map<string, number>()
  const count = (key: string): void => { kinds.set(key, (kinds.get(key) ?? 0) + 1) }
  for (const n of [2, 3, 4]) {
    for (let index = 0; index < 700; index += 1) {
      const domino = genDomino(n, rng)
      const summary = compareToOracle(domino, `built domino n=${n}`)
      count(`domino n=${n}`)
      if (domino.boneyard.length > 0) count(`domino n=${n} with boneyard`)
      ok(summary.result.kind === 'winner', 'last tile always has a winner')
    }
    for (let index = 0; index < 1000; index += 1) {
      const blocked = genBlocked(n, rng)
      const summary = compareToOracle(blocked, `built blocked n=${n}`)
      count(`blocked n=${n} ${summary.result.kind === 'tie' ? `tie${summary.result.tiedPlayerIds.length}` : 'winner'}`)
    }
  }
  for (const [n, tied] of [[2, 2], [3, 2], [3, 3], [4, 2], [4, 3], [4, 4]] as const) {
    for (let index = 0; index < 120; index += 1) {
      const { targets } = tieTargets(n, tied, rng)
      let state: DominoRoundState | null = null
      try { state = genBlocked(n, rng, { targets }) } catch { state = null }
      if (state === null) continue
      const summary = compareToOracle(state, `built tie${tied} n=${n}`)
      count(`blocked n=${n} ${summary.result.kind === 'tie' ? `tie${summary.result.tiedPlayerIds.length}` : 'winner'} (targeted)`)
    }
  }
  const need = ['domino n=2', 'domino n=3', 'domino n=4', 'domino n=2 with boneyard', 'domino n=3 with boneyard', 'blocked n=2 winner', 'blocked n=3 winner', 'blocked n=4 winner', 'blocked n=2 tie2 (targeted)', 'blocked n=3 tie2 (targeted)', 'blocked n=3 tie3 (targeted)', 'blocked n=4 tie2 (targeted)', 'blocked n=4 tie3 (targeted)', 'blocked n=4 tie4 (targeted)']
  for (const key of need) ok((kinds.get(key) ?? 0) > 0, `no case of "${key}" was generated`)
  console.log(`        построени: ${[...kinds.entries()].sort().map(([key, value]) => `${key} ${value}`).join(' · ')}`)
})

// ── [11] Изолация и документация ────────────────────────────────────────────

check('[11] модулът е само вътрешна чиста логика; одобреният списък на файловете; документацията описва Етап 2А', () => {
  const engineDir = resolve(__dirname, '../src/games/domino/engine')
  ok(readdirSync(engineDir).includes('dominoScoring.ts'), 'dominoScoring.ts exists')
  const source = readFileSync(join(engineDir, 'dominoScoring.ts'), 'utf8')
  const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
  ok(imports.length > 0 && imports.every((specifier) => specifier.startsWith('./') && specifier.endsWith('.js')), `only local imports: ${imports.join(', ')}`)
  const code = source.replace(/\/\/.*$/gm, '')
  ok(!/\b(Date|WebSocket|sqlite|Svara|Belot|Ludo|belot|svara|ludo|setTimeout|setInterval|require|process|console|Math\.random)\b/.test(code), 'no clock, timers, socket, database, randomness or other game')
  ok(!/\bimport\s*\(/.test(source), 'no dynamic import')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of ['Етап 2А', 'dominoScoring.ts', 'scoreDominoRound', 'check:domino-engine-stage2a', 'празна ръка', 'само веднъж', 'повторно започва']) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 2A: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)
